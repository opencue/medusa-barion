import {
  AbstractPaymentProvider,
  MathBN,
  PaymentActions,
  PaymentSessionStatus,
} from "@medusajs/framework/utils"
import {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  PaymentProviderContext,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface BarionOptions {
  /** Barion POSKey (secret — never log). */
  posKey: string
  /** Registered Barion wallet e-mail that receives the payment. */
  payee: string
  /** "prod" uses api.barion.com; "test" uses api.test.barion.com. */
  environment: "prod" | "test"
  /** Storefront URL the payer is redirected to after payment. */
  redirectUrl: string
  /**
   * Backend URL that Barion calls on payment state changes.
   * Barion appends ?paymentId=<guid> to this URL.
   * Example: https://admin.example.com/hooks/payment/barion_barion
   */
  callbackUrl: string
  /** ISO 4217 currency code. Defaults to "HUF". */
  currency?: string
  /** Barion locale string. Defaults to "hu-HU". */
  locale?: string
  /**
   * Display name of the item in the Barion payment form.
   * Defaults to "Order".
   */
  orderName?: string
}

// ---------------------------------------------------------------------------
// Barion-specific types
// ---------------------------------------------------------------------------

/** All documented Barion payment status values. */
export type BarionPaymentStatus =
  | "Prepared"
  | "Started"
  | "InProgress"
  | "Waiting"
  | "Reserved"
  | "Authorized"
  | "Canceled"
  | "Succeeded"
  | "Failed"
  | "Rejected"
  | "PartiallySucceeded"
  | "Expired"
  | (string & {})

interface BarionError {
  Title: string
  Description: string
}

interface BarionStartResponse {
  PaymentId: string
  PaymentRequestId: string
  Status: BarionPaymentStatus
  GatewayUrl: string
  Errors?: BarionError[]
}

interface BarionStateResponse {
  PaymentId: string
  PaymentRequestId: string
  Status: BarionPaymentStatus
  Total: number
  Currency: string
  Transactions?: Array<{
    TransactionId?: string
    POSTransactionId?: string
    TransactionType?: string
    Status?: string
    Total?: number
  }>
  Errors?: BarionError[]
}

const REFUND_TRANSACTION_TYPES = new Set([
  "Refund",
  "RefundToBankCard",
  "RefundToBankAccount",
  "CardPaymentRefund",
])

export function barionHasRefund(state: BarionStateResponse): boolean {
  if (!Array.isArray(state.Transactions)) return false
  const amounts = state.Transactions.filter(
    (t) =>
      t?.Status === "Succeeded" &&
      REFUND_TRANSACTION_TYPES.has(t.TransactionType ?? "") &&
      Number.isFinite(t.Total)
  ).map((t) => t.Total!)
  return MathBN.gt(MathBN.sum(...amounts), 0)
}

export class BarionRefundedPaymentError extends Error {
  constructor(paymentId: string) {
    super(`Barion payment ${paymentId} has a refund`)
  }
}

export const BARION_PROVIDER_ID = "pp_barion_barion"
/** Lock timeout (seconds) covering gateway requests, webhook retries and cart lock. */
export const BARION_CART_LOCK_TIMEOUT = 120

export const barionAdoptionContext: PaymentProviderContext & {
  barionOrphanRecovery: true
} = {
  barionOrphanRecovery: true,
}

export function barionCartLockKey(cartId: string) {
  return `barion-start:${cartId}`
}

export function barionStateOptions():
  | Pick<BarionOptions, "posKey" | "environment">
  | undefined {
  const posKey = process.env.BARION_POS_KEY?.trim()
  if (posKey)
    return {
      posKey,
      environment:
        process.env.BARION_ENV === "test" ? "test" : "prod",
    }
}

export function encodeBarionTransactionId(
  sessionId: string,
  cartId?: string
): string {
  const id = cartId ? `${sessionId}:${cartId}` : `${sessionId}-1`
  if (
    id.length > 100 ||
    sessionId.includes(":") ||
    cartId?.includes(":")
  ) {
    throw new Error("Invalid Barion transaction reference")
  }
  return id
}

export function parseBarionTransactionId(
  id: string
): { sessionId: string; cartId?: string } | undefined {
  const combined = /^([^:]+):([^:]+)$/.exec(id)
  if (combined) return { sessionId: combined[1], cartId: combined[2] }
  if (id.length > 2 && !id.includes(":") && id.endsWith("-1")) {
    return { sessionId: id.slice(0, -2) }
  }
}

export function barionPaymentReference(state: BarionStateResponse) {
  const sessionId =
    typeof state.PaymentRequestId === "string" ? state.PaymentRequestId : ""
  let legacySessionId: string | undefined
  for (const transaction of Array.isArray(state.Transactions)
    ? state.Transactions
    : []) {
    if (typeof transaction.POSTransactionId !== "string") continue
    const reference = parseBarionTransactionId(transaction.POSTransactionId)
    if (!reference || (sessionId && reference.sessionId !== sessionId))
      continue
    if (reference.cartId) return reference
    legacySessionId ??= reference.sessionId
  }
  return { sessionId: sessionId || legacySessionId, cartId: undefined }
}

export function barionWebhookPaymentId(
  payload: ProviderWebhookPayload["payload"]
): string | undefined {
  const id = payload.data?.paymentId ?? payload.data?.PaymentId
  if (typeof id === "string" && id) return id

  const raw = payload.rawData as
    | string
    | Buffer
    | { type: "Buffer"; data: number[] }
  const body =
    typeof raw === "string" || Buffer.isBuffer(raw)
      ? raw.toString()
      : raw?.type === "Buffer" && Array.isArray(raw.data)
        ? Buffer.from(raw.data).toString()
        : ""
  const params = new URLSearchParams(body)
  return params.get("paymentId") || params.get("PaymentId") || undefined
}

// ---------------------------------------------------------------------------
// Status mapping
// ---------------------------------------------------------------------------

/**
 * Map a Barion payment status string to a Medusa PaymentSessionStatus.
 *
 * Succeeded / Authorized → AUTHORIZED.
 * Prepared / Started / InProgress / Waiting / Reserved → PENDING.
 * Canceled → CANCELED.
 * Everything else (Failed, PartiallySucceeded, Expired, unknown) → ERROR.
 */
export function mapBarionStatus(
  status: BarionPaymentStatus
): PaymentSessionStatus {
  switch (status) {
    case "Succeeded":
    case "Authorized":
      return PaymentSessionStatus.AUTHORIZED
    case "Reserved":
      return PaymentSessionStatus.PENDING
    case "Canceled":
      return PaymentSessionStatus.CANCELED
    default:
      return classifyBarionState(status) === "payable"
        ? PaymentSessionStatus.PENDING
        : PaymentSessionStatus.ERROR
  }
}

function formatBarionErrors(errors: BarionError[]): string {
  return errors.map((e) => `${e.Title}: ${e.Description}`).join("; ")
}

function barionBaseUrl(environment: BarionOptions["environment"]): string {
  return environment === "test"
    ? "https://api.test.barion.com"
    : "https://api.barion.com"
}

export class BarionHttpError extends Error {
  constructor(public readonly status: number) {
    super(`Barion request failed: HTTP ${status}`)
  }
}

async function barionJson<T>(url: string, init: RequestInit): Promise<T> {
  const controller = new AbortController()
  const timeout = setTimeout(
    () =>
      controller.abort(
        new DOMException("Barion request timed out", "TimeoutError")
      ),
    15_000
  )
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    if (!response.ok) throw new BarionHttpError(response.status)
    return (await response.json()) as T
  } finally {
    clearTimeout(timeout)
  }
}

export async function fetchBarionPaymentState(
  options: Pick<BarionOptions, "posKey" | "environment">,
  paymentId: string
): Promise<BarionStateResponse> {
  const url = `${barionBaseUrl(options.environment)}/v4/payment/${encodeURIComponent(paymentId)}/paymentstate`
  const body = await barionJson<BarionStateResponse | null>(url, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "x-pos-key": options.posKey,
    },
  })
  if (Array.isArray(body?.Errors) && body.Errors.length > 0) {
    throw new Error(
      `Barion GetPaymentState failed: ${formatBarionErrors(body.Errors)}`
    )
  }
  if (typeof body?.Status !== "string" || !body.Status.trim()) {
    throw new Error("Barion GetPaymentState returned no payment status")
  }
  return body
}

export async function fetchBarionWebhookState(
  options: Pick<BarionOptions, "posKey" | "environment">,
  paymentId: string
): Promise<BarionStateResponse> {
  for (const delay of [250, 1000]) {
    try {
      return await fetchBarionPaymentState(options, paymentId)
    } catch (error) {
      if (error instanceof BarionHttpError && error.status < 500) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  return await fetchBarionPaymentState(options, paymentId)
}

type BarionAmount = InitiatePaymentInput["amount"]

function roundBarionAmount(amount: BarionAmount, currency: string) {
  return MathBN.convert(amount).decimalPlaces(
    currency.toUpperCase() === "HUF" ? 0 : 2
  )
}

export function barionAmountsEqual(
  left: BarionAmount,
  right: BarionAmount,
  currency: string
): boolean {
  return roundBarionAmount(left, currency).isEqualTo(
    roundBarionAmount(right, currency)
  )
}

export function barionAmountMatches(
  state: BarionStateResponse,
  amount: BarionAmount,
  currency: string
): boolean {
  return (
    Number.isFinite(state.Total) &&
    state.Total > 0 &&
    typeof state.Currency === "string" &&
    state.Currency.toUpperCase() === currency.toUpperCase() &&
    barionAmountsEqual(state.Total, amount, currency)
  )
}

export function classifyBarionState(
  status: BarionPaymentStatus
): "paid" | "payable" | "dead" | "unknown" {
  switch (status) {
    case "Succeeded":
      return "paid"
    case "Prepared":
    case "Started":
    case "InProgress":
    case "Waiting":
      return "payable"
    case "Canceled":
    case "Expired":
    case "Failed":
    case "Rejected":
      return "dead"
    default:
      return "unknown"
  }
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * Barion Smart Gateway payment provider for Medusa v2.
 *
 * Register in medusa-config.ts:
 * ```ts
 * import { Modules } from "@medusajs/framework/utils"
 * // ...
 * modules: [
 *   {
 *     resolve: "@medusajs/payment",
 *     options: {
 *       providers: [
 *         {
 *           resolve: "medusa-barion",
 *           id: "barion",
 *           options: {
 *             posKey: process.env.BARION_POS_KEY,
 *             payee: process.env.BARION_PAYEE_EMAIL,
 *             environment: process.env.BARION_ENV || "prod",
 *             redirectUrl: process.env.BARION_REDIRECT_URL,
 *             callbackUrl: process.env.BARION_CALLBACK_URL,
 *           }
 *         }
 *       ]
 *     }
 *   }
 * ]
 * ```
 *
 * Flow (Immediate type):
 *   1. initiatePayment  → POST /v2/Payment/Start → returns PaymentId + GatewayUrl
 *   2. Storefront redirects the payer to GatewayUrl (gatewayUrl in session data).
 *   3. Payer completes / cancels on Barion's hosted page.
 *   4. Barion POSTs to callbackUrl?paymentId=<guid>.
 *   5. getWebhookActionAndData: GET /v4/payment/<id>/paymentstate → maps to CAPTURED.
 *   6. authorizePayment / getPaymentStatus: same GET for on-demand checks.
 *
 * POSKey is NEVER logged or included in thrown error messages.
 */
class BarionPaymentProvider extends AbstractPaymentProvider {
  static identifier = "barion"

  private opts: BarionOptions

  constructor(
    container: Record<string, unknown>,
    options?: Record<string, unknown>
  ) {
    super(container, options)
    this.opts = (options ?? {}) as unknown as BarionOptions
  }

  private currency(): string {
    return (this.opts.currency ?? "HUF").toUpperCase()
  }

  private locale(): string {
    return this.opts.locale ?? "hu-HU"
  }

  private orderName(): string {
    return this.opts.orderName ?? "Order"
  }

  /**
   * Start a new Barion payment session.
   *
   * Calls POST /v2/Payment/Start. The returned `id` is Barion's PaymentId
   * (a GUID). The session `data` contains `{ paymentId, gatewayUrl, status,
   * paymentRequestId }`.
   *
   * If `data.adoptPaymentId` is provided (orphan-recovery path), the existing
   * Barion payment is validated and re-used instead of starting a new one.
   */
  async initiatePayment(
    input: InitiatePaymentInput
  ): Promise<InitiatePaymentOutput> {
    const { amount, currency_code, data = {} } = input
    const currency = (
      (currency_code as string | undefined) ?? this.currency()
    ).toUpperCase()

    const cartId =
      typeof data.cart_id === "string" ? data.cart_id : undefined

    // --- Orphan-recovery adoption path ---
    if (data.adoptPaymentId !== undefined) {
      const context =
        input.context as Partial<typeof barionAdoptionContext> | undefined
      if (
        !context?.barionOrphanRecovery ||
        typeof data.adoptPaymentId !== "string" ||
        !data.adoptPaymentId ||
        !cartId
      ) {
        throw new Error(
          "Barion payment adoption requires a trusted cart and payment reference"
        )
      }
      const paymentId = data.adoptPaymentId
      const state = await fetchBarionPaymentState(this.opts, paymentId)
      if (barionHasRefund(state)) throw new BarionRefundedPaymentError(paymentId)
      if (
        state.Status !== "Succeeded" ||
        !barionAmountMatches(state, amount, currency) ||
        typeof state.PaymentId !== "string" ||
        state.PaymentId.toLowerCase() !== paymentId.toLowerCase() ||
        barionPaymentReference(state).cartId !== cartId
      ) {
        throw new Error(
          "Barion payment is not a succeeded payment for this cart and amount"
        )
      }
      return {
        id: paymentId,
        data: { paymentId, currency, status: state.Status, adopted: true },
      }
    }

    // --- Normal path ---
    const paymentRequestId =
      (data.session_id as string | undefined) ?? `barion-${Date.now()}`

    const redirectUrl = cartId
      ? `${this.opts.redirectUrl}${this.opts.redirectUrl.includes("?") ? "&" : "?"}cart_id=${encodeURIComponent(cartId)}`
      : this.opts.redirectUrl

    const barionAmount = roundBarionAmount(amount, currency).toNumber()
    const name = this.orderName()

    const requestBody = {
      POSKey: this.opts.posKey,
      PaymentType: "Immediate",
      PaymentWindow: "00:15:00",
      GuestCheckOut: true,
      FundingSources: ["All"],
      PaymentRequestId: paymentRequestId,
      RedirectUrl: redirectUrl,
      CallbackUrl: this.opts.callbackUrl,
      Locale: this.locale(),
      Currency: currency,
      Transactions: [
        {
          POSTransactionId: encodeBarionTransactionId(
            paymentRequestId,
            cartId
          ),
          Payee: this.opts.payee,
          Total: barionAmount,
          Items: [
            {
              Name: name,
              Description: name,
              Quantity: 1,
              Unit: "pc",
              UnitPrice: barionAmount,
              ItemTotal: barionAmount,
              SKU: "ORDER",
            },
          ],
        },
      ],
    }

    const url = `${barionBaseUrl(this.opts.environment)}/v2/Payment/Start`
    const body = await barionJson<BarionStartResponse>(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    })

    if (body.Errors?.length) {
      throw new Error(
        `Barion Payment/Start failed: ${formatBarionErrors(body.Errors)}`
      )
    }

    return {
      id: body.PaymentId,
      data: {
        paymentId: body.PaymentId,
        currency,
        gatewayUrl: body.GatewayUrl,
        status: body.Status,
        paymentRequestId,
      },
    }
  }

  async authorizePayment(
    input: AuthorizePaymentInput
  ): Promise<AuthorizePaymentOutput> {
    const paymentId =
      (input.data?.paymentId as string | undefined) ??
      (input.data?.id as string | undefined)

    if (!paymentId) {
      return { data: input.data ?? {}, status: PaymentSessionStatus.ERROR }
    }

    const state = await fetchBarionPaymentState(this.opts, paymentId)
    if (barionHasRefund(state)) throw new BarionRefundedPaymentError(paymentId)
    return {
      data: {
        ...(input.data ?? {}),
        barionStatus: state.Status,
        transactions: state.Transactions,
      },
      status: mapBarionStatus(state.Status),
    }
  }

  async getPaymentStatus(
    input: GetPaymentStatusInput
  ): Promise<GetPaymentStatusOutput> {
    const paymentId =
      (input.data?.paymentId as string | undefined) ??
      (input.data?.id as string | undefined)

    if (!paymentId) {
      return { status: PaymentSessionStatus.PENDING }
    }

    const state = await fetchBarionPaymentState(this.opts, paymentId)
    return { status: mapBarionStatus(state.Status) }
  }

  /** No-op for Immediate payments — capture happens instantly at Barion's side. */
  async capturePayment(
    input: CapturePaymentInput
  ): Promise<CapturePaymentOutput> {
    return { data: input.data ?? {} }
  }

  /**
   * Refund via POST /v2/Payment/Refund.
   * Requires `paymentId` in session data. `transactionId` is looked up from
   * GetPaymentState if not stored.
   */
  async refundPayment(
    input: RefundPaymentInput
  ): Promise<RefundPaymentOutput> {
    const paymentId =
      (input.data?.paymentId as string | undefined) ??
      (input.data?.id as string | undefined)

    if (!paymentId) {
      throw new Error("Barion refundPayment: missing paymentId in session data")
    }

    let barionTransactionId = input.data?.transactionId as string | undefined
    let currency = input.data?.currency as string | undefined
    if (!barionTransactionId || !currency) {
      const state = await fetchBarionPaymentState(this.opts, paymentId)
      barionTransactionId ??= state.Transactions?.[0]?.TransactionId
      currency = state.Currency
    }
    if (!currency) throw new Error("Barion refundPayment: missing payment currency")
    const amount = roundBarionAmount(input.amount, currency).toNumber()

    const url = `${barionBaseUrl(this.opts.environment)}/v2/Payment/Refund`
    const refundBody = {
      POSKey: this.opts.posKey,
      PaymentId: paymentId,
      TransactionsToRefund: [
        {
          POSTransactionId: `refund-${Date.now()}`,
          TransactionId: barionTransactionId,
          AmountToRefund: amount,
          Comment: "Refund",
        },
      ],
    }

    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(refundBody),
    })
    if (!response.ok) throw new BarionHttpError(response.status)
    const body = (await response.json()) as {
      Errors?: BarionError[]
      RefundedTransactions?: unknown[]
    }

    if (body.Errors?.length) {
      throw new Error(
        `Barion Payment/Refund failed: ${formatBarionErrors(body.Errors)}`
      )
    }

    return {
      data: {
        ...(input.data ?? {}),
        refundedTransactions: body.RefundedTransactions,
      },
    }
  }

  /**
   * Barion Immediate payments cannot be cancelled programmatically once the
   * payer has started. Cancellation is reflected via authorizePayment /
   * getPaymentStatus when Barion marks the payment as Canceled.
   */
  async cancelPayment(
    input: CancelPaymentInput
  ): Promise<CancelPaymentOutput> {
    return { data: input.data ?? {} }
  }

  async deletePayment(
    input: DeletePaymentInput
  ): Promise<DeletePaymentOutput> {
    return { data: input.data ?? {} }
  }

  async retrievePayment(
    _input: RetrievePaymentInput
  ): Promise<RetrievePaymentOutput> {
    return {}
  }

  async updatePayment(
    input: UpdatePaymentInput
  ): Promise<UpdatePaymentOutput> {
    return { data: input.data ?? {} }
  }

  /**
   * Handle the Barion callback (called by Medusa's payment webhook flow).
   *
   * Barion POSTs to callbackUrl?paymentId=<guid> when the payment state
   * changes. This method extracts the PaymentId, calls GetPaymentState,
   * and maps the result to a WebhookActionResult.
   *
   * Succeeded → SUCCESSFUL (captured, completes the order).
   * Canceled  → CANCELED.
   * Failed / Expired → FAILED.
   * Any in-progress status → NOT_SUPPORTED.
   */
  async getWebhookActionAndData(
    payload: ProviderWebhookPayload["payload"]
  ): Promise<WebhookActionResult> {
    const paymentId = barionWebhookPaymentId(payload)

    if (!paymentId) {
      return { action: PaymentActions.NOT_SUPPORTED }
    }

    let state: BarionStateResponse
    try {
      state = await fetchBarionWebhookState(this.opts, paymentId)
    } catch {
      return { action: PaymentActions.FAILED }
    }

    const { sessionId } = barionPaymentReference(state)
    if (!sessionId) return { action: PaymentActions.NOT_SUPPORTED }
    const amount = state.Total ?? 0

    switch (state.Status as BarionPaymentStatus) {
      case "Succeeded":
        if (barionHasRefund(state)) return { action: PaymentActions.NOT_SUPPORTED }
        return {
          action: PaymentActions.SUCCESSFUL,
          data: { session_id: sessionId, amount },
        }
      case "Canceled":
        return {
          action: PaymentActions.CANCELED,
          data: { session_id: sessionId, amount },
        }
      case "Failed":
      case "Expired":
        return {
          action: PaymentActions.FAILED,
          data: { session_id: sessionId, amount },
        }
      default:
        return { action: PaymentActions.NOT_SUPPORTED }
    }
  }
}

export default BarionPaymentProvider
