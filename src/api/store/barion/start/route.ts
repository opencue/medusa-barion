/**
 * POST /store/barion/start
 *
 * Initiates or resumes a Barion payment for a cart.
 *
 * Body: { cart_id: string }
 *
 * Returns:
 *   - { action: "redirect", gatewayUrl: string, reused: boolean } — redirect the customer
 *   - { action: "complete" } — payment already succeeded; call /store/carts/:id/complete
 *
 * Mount in your shop's medusa-config.ts or drop this file into your
 * src/api/store/barion/start/ directory.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import type { ILockingModule } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { z } from "@medusajs/framework/zod"
import {
  createPaymentCollectionForCartWorkflow,
  createPaymentSessionsWorkflow,
} from "@medusajs/medusa/core-flows"
import {
  BARION_CART_LOCK_TIMEOUT,
  BARION_PROVIDER_ID,
  barionAmountMatches,
  barionAmountsEqual,
  barionCartLockKey,
  barionHasRefund,
  barionStateOptions,
  classifyBarionState,
  fetchBarionPaymentState,
} from "../../../../providers/barion/service"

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

const bodySchema = z.object({ cart_id: z.string().trim().min(1) })

function barionUnavailable(res: MedusaResponse) {
  res
    .status(502)
    .json({
      message: "Barion payment is unavailable. Please try again.",
      code: "barion_unavailable",
    })
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const parsed = bodySchema.safeParse(req.body)
  if (!parsed.success) {
    res
      .status(400)
      .json({ message: "A cart_id is required.", code: "missing_cart_id" })
    return
  }

  const { cart_id } = parsed.data
  const locking = req.scope.resolve<ILockingModule>(Modules.LOCKING)

  await locking.execute(
    barionCartLockKey(cart_id),
    async () => {
      const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
      const { data: [graphCart] } = await query.graph({
        entity: "cart",
        fields: [
          "id",
          "total",
          "currency_code",
          "completed_at",
          "payment_collection.id",
          "payment_collection.amount",
          "payment_collection.payment_sessions.provider_id",
          "payment_collection.payment_sessions.amount",
          "payment_collection.payment_sessions.currency_code",
          "payment_collection.payment_sessions.data",
        ],
        filters: { id: cart_id },
      })
      const cart = graphCart as unknown as BarionGraphCart | undefined
      if (!cart) {
        res
          .status(404)
          .json({ message: "Cart not found.", code: "cart_not_found" })
        return
      }

      const options = barionStateOptions()
      if (!options) return barionUnavailable(res)

      const collection = cart.payment_collection
      const session = collection?.payment_sessions?.find(
        (candidate) =>
          candidate.provider_id === BARION_PROVIDER_ID &&
          typeof candidate.data?.paymentId === "string" &&
          candidate.data.paymentId.length > 0
      )

      if (session && collection) {
        let state
        try {
          state = await fetchBarionPaymentState(
            options,
            session.data.paymentId as string
          )
        } catch {
          return barionUnavailable(res)
        }
        const classification = classifyBarionState(state.Status)
        if (classification === "unknown") return barionUnavailable(res)
        if (classification === "paid" && !barionHasRefund(state)) {
          res.json({ action: "complete" })
          return
        }
        if (classification === "payable" && !cart.completed_at) {
          if (
            !Number.isFinite(state.Total) ||
            state.Total <= 0 ||
            !/^[A-Z]{3}$/i.test(state.Currency ?? "")
          ) {
            return barionUnavailable(res)
          }
          if (
            session.currency_code === cart.currency_code &&
            barionAmountsEqual(
              session.amount as number,
              collection.amount as number,
              cart.currency_code
            ) &&
            barionAmountsEqual(
              collection.amount as number,
              cart.total as number,
              cart.currency_code
            ) &&
            barionAmountMatches(state, cart.total as number, cart.currency_code)
          ) {
            const { gatewayUrl } = session.data
            if (typeof gatewayUrl !== "string" || !gatewayUrl)
              return barionUnavailable(res)
            res.json({ action: "redirect", gatewayUrl, reused: true })
            return
          }
        }
      }

      if (cart.completed_at) {
        res
          .status(404)
          .json({
            message: "Cart has already been completed.",
            code: "cart_not_found",
          })
        return
      }

      const paymentCollectionId =
        collection?.id ??
        (
          await createPaymentCollectionForCartWorkflow(req.scope).run({
            input: { cart_id },
          })
        ).result.id

      let gatewayUrl
      try {
        const { result: newSession } =
          await createPaymentSessionsWorkflow(req.scope).run({
            input: {
              payment_collection_id: paymentCollectionId,
              provider_id: BARION_PROVIDER_ID,
              data: { cart_id },
            },
          })
        gatewayUrl = newSession.data?.gatewayUrl
      } catch {
        return barionUnavailable(res)
      }
      if (typeof gatewayUrl !== "string" || !gatewayUrl) {
        return barionUnavailable(res)
      }
      res.json({ action: "redirect", gatewayUrl, reused: false })
    },
    { timeout: BARION_CART_LOCK_TIMEOUT }
  )
}
