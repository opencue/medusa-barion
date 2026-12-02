/**
 * Barion payment webhook subscriber + orphan-payment recovery.
 *
 * This subscriber handles two concerns:
 *
 * 1. Webhook relay: Medusa's core payment-webhook flow fires
 *    PaymentWebhookEvents.WebhookReceived. This subscriber schedules a
 *    delayed re-check so the core flow's processPaymentWorkflow has time
 *    to complete first.
 *
 * 2. Orphan recovery: If processPaymentWorkflow did not complete the cart
 *    (e.g. a timing race, a session mismatch, or a lost webhook), the
 *    PAYMENT_RECHECK event handler fetches GetPaymentState, re-links the
 *    Barion payment to the correct cart session, and calls
 *    completeCartWorkflow + capturePaymentWorkflow to finalise the order.
 *
 * 3. Admin alert: If recovery fails, ORPHAN_ALERT fires and sends an email
 *    via the notification module (channel "email", template
 *    "barion-orphan-payment"). Wire up a template in your notification
 *    provider (Resend, Sendgrid, etc.) that accepts
 *    { payment_id, idempotency_key, amount, reason } in its data object.
 *    The CONTACT_NOTIFY_EMAIL env var sets the recipient. If the env var
 *    is missing or the notification fails, the event is retried up to six
 *    times with increasing back-off; undeliverable alerts are written to
 *    the error log.
 *
 * Drop this file into src/subscribers/ of your Medusa project to activate it.
 */
import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import type {
  IEventBusModuleService,
  ILockingModule,
  INotificationModuleService,
  IPaymentModuleService,
  ProviderWebhookPayload,
} from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  Modules,
  PaymentWebhookEvents,
} from "@medusajs/framework/utils"
import {
  capturePaymentWorkflow,
  completeCartWorkflow,
} from "@medusajs/medusa/core-flows"
import {
  BARION_CART_LOCK_TIMEOUT,
  BARION_PROVIDER_ID,
  BarionHttpError,
  BarionRefundedPaymentError,
  barionAdoptionContext,
  barionAmountMatches,
  barionCartLockKey,
  barionHasRefund,
  barionPaymentReference,
  barionStateOptions,
  barionWebhookPaymentId,
  fetchBarionPaymentState,
} from "../providers/barion/service"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Container = SubscriberArgs<ProviderWebhookPayload>["container"]

const PAYMENT_RECHECK = "barion.payment.recheck"
const ORPHAN_ALERT = "barion.orphan.alert"

const RECHECK_DELAYS = [15_000, 30_000, 75_000]
const STATE_RETRY_DELAYS = [250, 1000]
const ALERT_RETRY_MINUTES = [1, 5, 15, 60, 180, 360]

type PaymentRecheck = {
  payload: ProviderWebhookPayload["payload"]
  attempt: number
  stateAttempt?: number
}

type OrphanAlert = {
  paymentId: string
  cartId?: string
  amount: string
  reason: string
  attempt: number
}

type RecoveryEvent =
  | { name: typeof PaymentWebhookEvents.WebhookReceived; data: ProviderWebhookPayload }
  | { name: typeof PAYMENT_RECHECK; data: PaymentRecheck }
  | { name: typeof ORPHAN_ALERT; data: OrphanAlert }

class RecoveryError extends Error {}

// Shape of query.graph results used here.
type BarionGraphSession = {
  id: string
  provider_id: string
  amount?: unknown
  currency_code?: string
  data: Record<string, unknown>
}
type BarionGraphPayment = {
  id: string
  provider_id: string
  data?: Record<string, unknown>
  canceled_at?: unknown
  captured_at?: unknown
}
type BarionGraphCart = {
  id: string
  total: unknown
  currency_code: string
  completed_at?: unknown
  order?: { id: string } | null
  payment_collection?: {
    id: string
    amount: unknown
    currency_code: string
    order?: { id: string } | null
    payment_sessions?: BarionGraphSession[]
    payments?: BarionGraphPayment[]
  } | null
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hasPaymentId(
  data: Record<string, unknown> | undefined,
  id: string
) {
  return (
    typeof data?.paymentId === "string" &&
    data.paymentId.toLowerCase() === id
  )
}

function logError(container: Container, message: string) {
  try {
    container.resolve(ContainerRegistrationKeys.LOGGER).error(message)
  } catch {
    console.error(message)
  }
}

async function alertAdmin(container: Container, alert: OrphanAlert) {
  const { paymentId, cartId, amount, reason, attempt } = alert
  const text = [
    `PaymentId: ${paymentId}`,
    `Cart id: ${cartId ?? "unknown"}`,
    `Paid amount: ${amount}`,
    `Reason: ${reason}`,
    "Barion payment needs manual review, refund may be needed.",
  ].join("\n")

  if (attempt === 0) logError(container, `[barion-recovery] ${text}`)

  const recipient = process.env.CONTACT_NOTIFY_EMAIL?.trim()
  let deliveryError = "CONTACT_NOTIFY_EMAIL is missing"
  if (recipient) {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const subject = "Barion payment — manual review required"
      const send = container
        .resolve<INotificationModuleService>(Modules.NOTIFICATION)
        .createNotifications({
          to: recipient,
          channel: "email",
          template: "barion-orphan-payment",
          data: {
            payment_id: paymentId,
            cart_id: cartId ?? "unknown",
            amount,
            reason,
            idempotency_key: `barion-recovery/${paymentId}/${reason}`,
          },
          content: { subject, text },
        })
      await Promise.race([
        send,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Admin alert timed out")),
            10_000
          )
        }),
      ])
      return
    } catch (error) {
      deliveryError =
        error instanceof Error ? error.message : String(error)
    } finally {
      clearTimeout(timeout)
    }
    const minutes = ALERT_RETRY_MINUTES[attempt]
    if (minutes !== undefined) {
      await container
        .resolve<IEventBusModuleService>(Modules.EVENT_BUS)
        .emit(
          { name: ORPHAN_ALERT, data: { ...alert, attempt: attempt + 1 } },
          { delay: minutes * 60_000 }
        )
      return
    }
  }
  logError(
    container,
    `[barion-orphan-alert-undelivered] ${JSON.stringify({
      paymentId,
      cartId: cartId ?? "unknown",
      amount,
      reason,
      recipient: recipient || null,
      deliveryError,
    })}`
  )
}

async function recoverPayment(
  container: Container,
  { payload, attempt, stateAttempt = 0 }: PaymentRecheck
) {
  let paymentId: string | undefined
  let cartId: string | undefined
  let amount = "unknown"
  let failure = "Could not verify Barion payment state"

  try {
    paymentId = barionWebhookPaymentId(payload)?.toLowerCase()
    if (!paymentId) return
    const id = paymentId
    const options = barionStateOptions()
    if (!options) throw new RecoveryError("Barion credentials are missing")

    const locking = container.resolve<ILockingModule>(Modules.LOCKING)
    await locking.execute(
      `barion-payment:${id}`,
      async () => {
        let state
        try {
          state = await fetchBarionPaymentState(options, id)
        } catch (error) {
          if (
            error instanceof BarionHttpError &&
            error.status === 404
          ) {
            container
              .resolve(ContainerRegistrationKeys.LOGGER)
              .warn(
                `[barion-recovery] Payment ${id} was not found at Barion (HTTP 404)`
              )
            return
          }
          const delay = STATE_RETRY_DELAYS[stateAttempt]
          if (
            delay === undefined ||
            (error instanceof BarionHttpError &&
              error.status < 500 &&
              error.status !== 429)
          )
            throw error
          await container
            .resolve<IEventBusModuleService>(Modules.EVENT_BUS)
            .emit(
              {
                name: PAYMENT_RECHECK,
                data: { payload, attempt, stateAttempt: stateAttempt + 1 },
              },
              { delay }
            )
          return
        }
        if (barionHasRefund(state))
          throw new BarionRefundedPaymentError(id)
        if (state.Status !== "Succeeded") return
        const reference = barionPaymentReference(state)
        cartId = reference.cartId
        amount = `${state.Total ?? "unknown"} ${state.Currency ?? ""}`.trim()
        if (
          typeof state.PaymentId !== "string" ||
          state.PaymentId.toLowerCase() !== id
        ) {
          throw new RecoveryError(
            "Barion returned a different payment reference"
          )
        }

        const query = container.resolve(ContainerRegistrationKeys.QUERY)
        let originalSessionIsLive = false
        if (reference.sessionId) {
          const { data: [session] } = await query.graph({
            entity: "payment_session",
            fields: ["id", "provider_id", "data", "payment_collection_id"],
            filters: { id: reference.sessionId },
          })
          originalSessionIsLive =
            session?.provider_id === BARION_PROVIDER_ID &&
            hasPaymentId(session.data, id)
          if (
            !cartId &&
            originalSessionIsLive &&
            session.payment_collection_id
          ) {
            const { data: [link] } = await query.graph({
              entity: "cart_payment_collection",
              fields: ["cart_id"],
              filters: { payment_collection_id: session.payment_collection_id },
            })
            cartId = link?.cart_id
          }
        }

        const cart = cartId
        if (!cart)
          throw new RecoveryError(
            "The original payment has no recoverable cart reference"
          )

        const loadCart = async () => {
          const { data: [currentCart] } = await query.graph({
            entity: "cart",
            fields: [
              "id",
              "total",
              "currency_code",
              "completed_at",
              "order.id",
              "payment_collection.id",
              "payment_collection.amount",
              "payment_collection.currency_code",
              "payment_collection.order.id",
              "payment_collection.payment_sessions.id",
              "payment_collection.payment_sessions.provider_id",
              "payment_collection.payment_sessions.data",
              "payment_collection.payments.id",
              "payment_collection.payments.provider_id",
              "payment_collection.payments.data",
              "payment_collection.payments.canceled_at",
              "payment_collection.payments.captured_at",
            ],
            filters: { id: cart },
          })
          return currentCart as unknown as BarionGraphCart | undefined
        }
        const matchesPayment = (entry: {
          provider_id: string
          data?: Record<string, unknown>
        }) =>
          entry.provider_id === BARION_PROVIDER_ID &&
          hasPaymentId(entry.data, id)

        const delay = RECHECK_DELAYS[attempt]
        if (
          originalSessionIsLive &&
          delay !== undefined &&
          !(await loadCart())?.order?.id
        ) {
          await container
            .resolve<IEventBusModuleService>(Modules.EVENT_BUS)
            .emit(
              {
                name: PAYMENT_RECHECK,
                data: { payload, attempt: attempt + 1 },
              },
              { delay }
            )
          return
        }

        const recordCapture = async (
          currentCart: Awaited<ReturnType<typeof loadCart>>
        ) => {
          const orderId = currentCart?.order?.id
          const collection = currentCart?.payment_collection
          const barionPayments =
            collection?.payments?.filter(
              (entry) =>
                !entry.canceled_at &&
                entry.provider_id === BARION_PROVIDER_ID
            ) ?? []
          const orderPayment =
            orderId && collection?.order?.id === orderId
              ? barionPayments.find(matchesPayment)
              : undefined
          if (
            barionPayments.length > 1 ||
            (orderId && barionPayments.length === 1 && !orderPayment)
          ) {
            throw new RecoveryError(
              "multiple Barion charges on one cart, refund likely needed"
            )
          }
          if (!orderId)
            throw new RecoveryError("Cart has no linked order after completion")
          if (!orderPayment)
            throw new RecoveryError(
              "Cart was completed with a different payment"
            )
          if (!orderPayment.captured_at) {
            if (!Number.isFinite(state.Total) || state.Total <= 0) {
              throw new RecoveryError("Barion returned an invalid paid amount")
            }
            failure =
              "Order completed, but recording the Barion capture in Medusa failed"
            await capturePaymentWorkflow(container).run({
              input: {
                payment_id: orderPayment.id,
                amount: state.Total,
              },
            })
          }
        }

        failure = "Could not adopt the payment or complete its cart"
        await locking.execute(
          barionCartLockKey(cart),
          async () => {
            const payment =
              container.resolve<IPaymentModuleService>(Modules.PAYMENT)
            const barionRecovery = await locking.execute(
              cart,
              async () => {
                const currentCart = await loadCart()
                if (!currentCart)
                  throw new RecoveryError("Cart no longer exists")
                if (currentCart.completed_at || currentCart.order?.id) {
                  await recordCapture(currentCart)
                  return
                }

                const collection = currentCart.payment_collection
                const activePayments =
                  collection?.payments?.filter(
                    (entry) => !entry.canceled_at
                  ) ?? []
                if (
                  !barionAmountMatches(
                    state,
                    currentCart.total as number,
                    currentCart.currency_code
                  )
                ) {
                  throw new RecoveryError(
                    "Paid amount or currency does not match the current cart"
                  )
                }
                if (
                  !collection ||
                  !barionAmountMatches(
                    state,
                    collection.amount as number,
                    collection.currency_code
                  )
                ) {
                  throw new RecoveryError(
                    "Cart payment collection is missing or its amount or currency differs"
                  )
                }
                if (activePayments.some((entry) => !matchesPayment(entry))) {
                  throw new RecoveryError(
                    "Cart already has another authorized payment"
                  )
                }

                const sessions = collection.payment_sessions ?? []
                const existing =
                  sessions.find(
                    (session) =>
                      session.id === reference.sessionId &&
                      matchesPayment(session)
                  ) ??
                  sessions.find(
                    (session) =>
                      matchesPayment(session) &&
                      session.data?.adopted === true
                  )
                const selected =
                  existing ??
                  (await payment.createPaymentSession(collection.id, {
                    provider_id: BARION_PROVIDER_ID,
                    amount: collection.amount as number,
                    currency_code: collection.currency_code,
                    data: { adoptPaymentId: id, cart_id: cart },
                    context: barionAdoptionContext,
                  }))
                for (const session of sessions) {
                  if (session.id !== selected.id)
                    await payment.deletePaymentSession(session.id)
                }
                return { sessionId: selected.id, paymentId: id }
              },
              { timeout: 30 }
            )
            if (!barionRecovery) return

            const input = { id: cart, barionRecovery }
            await completeCartWorkflow(container).run({ input })
            await locking.execute(
              cart,
              async () => recordCapture(await loadCart()),
              { timeout: 30 }
            )
          },
          { timeout: BARION_CART_LOCK_TIMEOUT }
        )
      },
      { timeout: 300 }
    )
  } catch (error) {
    if (!paymentId) return
    if (error instanceof BarionRefundedPaymentError) {
      container
        .resolve(ContainerRegistrationKeys.LOGGER)
        .warn(`[barion-recovery] ${error.message}`)
      return
    }
    const reason =
      error instanceof RecoveryError ||
      (error &&
        typeof error === "object" &&
        "message" in error)
        ? (error as Error).message
        : failure
    await alertAdmin(container, {
      paymentId,
      cartId,
      amount,
      reason,
      attempt: 0,
    })
  }
}

// ---------------------------------------------------------------------------
// Subscriber
// ---------------------------------------------------------------------------

export default async function barionPaymentWebhook({
  event,
  container,
}: Omit<SubscriberArgs, "event"> & { event: RecoveryEvent }) {
  if (event.name === ORPHAN_ALERT) return alertAdmin(container, event.data)
  if (event.name === PAYMENT_RECHECK)
    return recoverPayment(container, event.data)
  if (
    event.data?.provider === "barion_barion" &&
    event.data.payload
  ) {
    await container
      .resolve<IEventBusModuleService>(Modules.EVENT_BUS)
      .emit(
        {
          name: PAYMENT_RECHECK,
          data: { payload: event.data.payload, attempt: 0 },
        },
        { delay: 20_000 }
      )
  }
}

export const config: SubscriberConfig = {
  event: [
    PaymentWebhookEvents.WebhookReceived,
    PAYMENT_RECHECK,
    ORPHAN_ALERT,
  ],
  context: { subscriberId: "barion-orphan-payment-recovery" },
}
