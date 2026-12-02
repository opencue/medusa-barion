/**
 * GET /store/barion/status?cart_id=<cart_id>
 *
 * Read-only poll endpoint the storefront uses after returning from the Barion
 * hosted payment page or at any time it needs the current payment state.
 *
 * Returns:
 *   200 { status: "unknown"|"pending"|"succeeded"|"failed"|"cancelled",
 *          order_id?: string, gateway_url?: string }
 *
 * "succeeded" means the Barion payment settled AND Medusa completed the cart.
 * "pending" means the payment started but has not yet settled — poll with backoff.
 * No writes are performed here. Polling is safe.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  BARION_PROVIDER_ID,
  barionStateOptions,
  classifyBarionState,
  fetchBarionPaymentState,
} from "../../../../providers/barion/service"

type StorefrontStatus =
  | "unknown"
  | "pending"
  | "succeeded"
  | "failed"
  | "cancelled"

type GraphSession = {
  id: string
  provider_id: string
  data: Record<string, unknown>
}

type GraphPayment = {
  id: string
  provider_id: string
  captured_at: unknown
  canceled_at: unknown
}

type GraphCart = {
  id: string
  completed_at: unknown
  order?: { id: string } | null
  payment_collection?: {
    id: string
    payment_sessions?: GraphSession[]
    payments?: GraphPayment[]
    order?: { id: string } | null
  } | null
}

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const cartId =
    typeof req.query.cart_id === "string" ? req.query.cart_id.trim() : ""
  if (!cartId) {
    res
      .status(400)
      .json({
        message: "cart_id query param is required.",
        code: "missing_cart_id",
      })
    return
  }

  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [graphCart] } = await query.graph({
    entity: "cart",
    fields: [
      "id",
      "completed_at",
      "order.id",
      "payment_collection.id",
      "payment_collection.order.id",
      "payment_collection.payment_sessions.id",
      "payment_collection.payment_sessions.provider_id",
      "payment_collection.payment_sessions.data",
      "payment_collection.payments.id",
      "payment_collection.payments.provider_id",
      "payment_collection.payments.captured_at",
      "payment_collection.payments.canceled_at",
    ],
    filters: { id: cartId },
  })

  const cart = graphCart as unknown as GraphCart | undefined
  if (!cart) {
    res
      .status(404)
      .json({ message: "Cart not found.", code: "cart_not_found" })
    return
  }

  const orderId: string | undefined = (
    cart.order?.id ?? cart.payment_collection?.order?.id
  ) as string | undefined

  if (cart.completed_at && orderId) {
    res.json({ status: "succeeded" as StorefrontStatus, order_id: orderId })
    return
  }

  const collection = cart.payment_collection
  if (!collection) {
    res.json({ status: "unknown" as StorefrontStatus })
    return
  }

  const capturedBarion = collection.payments?.find(
    (p) =>
      p.provider_id === BARION_PROVIDER_ID &&
      p.captured_at != null &&
      p.canceled_at == null
  )
  if (capturedBarion) {
    res.json({ status: "succeeded" as StorefrontStatus, order_id: orderId })
    return
  }

  const cancelledBarion = collection.payments?.find(
    (p) =>
      p.provider_id === BARION_PROVIDER_ID && p.canceled_at != null
  )
  if (cancelledBarion) {
    res.json({ status: "cancelled" as StorefrontStatus })
    return
  }

  const session = collection.payment_sessions?.find(
    (s) =>
      s.provider_id === BARION_PROVIDER_ID &&
      typeof s.data?.paymentId === "string" &&
      s.data.paymentId.length > 0
  )
  if (!session) {
    res.json({ status: "unknown" as StorefrontStatus })
    return
  }

  const paymentId = session.data.paymentId as string
  const gatewayUrl =
    typeof session.data.gatewayUrl === "string"
      ? session.data.gatewayUrl
      : undefined

  const options = barionStateOptions()
  if (options) {
    try {
      const state = await fetchBarionPaymentState(options, paymentId)
      const classification = classifyBarionState(state.Status)
      let status: StorefrontStatus
      switch (classification) {
        case "paid":
          status = "succeeded"
          break
        case "payable":
          status = "pending"
          break
        case "dead":
          status = state.Status === "Canceled" ? "cancelled" : "failed"
          break
        default:
          status = "unknown"
      }
      res.json({ status, order_id: orderId, gateway_url: gatewayUrl })
      return
    } catch {
      // Barion unreachable — fall through to session-data fallback
    }
  }

  const storedStatus =
    typeof session.data.barionStatus === "string"
      ? session.data.barionStatus
      : typeof session.data.status === "string"
        ? session.data.status
        : ""
  const classification = storedStatus
    ? classifyBarionState(storedStatus)
    : "unknown"
  const status: StorefrontStatus =
    classification === "paid"
      ? "succeeded"
      : classification === "payable"
        ? "pending"
        : classification === "dead"
          ? storedStatus === "Canceled"
            ? "cancelled"
            : "failed"
          : "unknown"

  res.json({ status, order_id: orderId, gateway_url: gatewayUrl })
}
