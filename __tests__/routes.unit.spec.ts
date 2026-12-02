/**
 * Unit tests for the Barion store API routes:
 *   POST /store/barion/start
 *   GET  /store/barion/status
 *
 * Both route handlers are tested without a real Medusa container —
 * the DI calls (query.graph, locking.execute, etc.) are mocked.
 */

import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import {
  createPaymentCollectionForCartWorkflow,
  createPaymentSessionsWorkflow,
} from "@medusajs/medusa/core-flows"
import { POST } from "../src/api/store/barion/start/route"
import { GET } from "../src/api/store/barion/status/route"

jest.mock("@medusajs/medusa/core-flows", () => ({
  createPaymentCollectionForCartWorkflow: jest.fn(),
  createPaymentSessionsWorkflow: jest.fn(),
}))

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const PROVIDER_ID = "pp_barion_barion"
const GATEWAY_URL_OLD = "https://secure.test.barion.com/pay?id=old-payment"
const GATEWAY_URL_NEW = "https://secure.test.barion.com/pay?id=new-payment"

const session = {
  id: "payses_1",
  provider_id: PROVIDER_ID,
  amount: 2500,
  currency_code: "huf",
  data: { paymentId: "old-payment-id", gatewayUrl: GATEWAY_URL_OLD },
}
const collection = {
  id: "paycol_1",
  amount: 2500,
  currency_code: "huf",
  payment_sessions: [session],
}
const cart = {
  id: "cart_1",
  total: 2500,
  currency_code: "huf",
  payment_collection: collection,
}

const graph = jest.fn()
const execute = jest.fn<Promise<unknown>, [string, () => Promise<unknown>]>()

function resolve(key: string) {
  if (key === ContainerRegistrationKeys.QUERY) return { graph }
  if (key === Modules.LOCKING) return { execute }
  throw new Error(`Unexpected DI key: ${key}`)
}

const createCollection = jest.fn()
const createSession = jest.fn()

let fetchMock: jest.SpyInstance

beforeEach(() => {
  jest.resetAllMocks()
  jest.replaceProperty(process, "env", {
    ...process.env,
    BARION_POS_KEY: "test-pos-key",
    BARION_ENV: "test",
  })
  fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected fetch"))
  graph.mockResolvedValue({ data: [cart] })
  execute.mockImplementation((_key, job) => job())
  createCollection.mockResolvedValue({ result: { id: collection.id } })
  createSession.mockResolvedValue({
    result: { data: { gatewayUrl: GATEWAY_URL_NEW } },
  })
  jest
    .mocked(createPaymentCollectionForCartWorkflow)
    .mockReturnValue({ run: createCollection } as never)
  jest
    .mocked(createPaymentSessionsWorkflow)
    .mockReturnValue({ run: createSession } as never)
})

afterEach(() => jest.restoreAllMocks())

// ---------------------------------------------------------------------------
// POST /store/barion/start helpers
// ---------------------------------------------------------------------------

function makeStartReq(body: unknown = { cart_id: cart.id }) {
  return { body, scope: { resolve } } as unknown as MedusaRequest
}

function makeStartRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() }
}

// ---------------------------------------------------------------------------
// POST /store/barion/start
// ---------------------------------------------------------------------------

describe("POST /store/barion/start", () => {
  it("returns 400 when cart_id is missing", async () => {
    const req = makeStartReq({})
    const res = makeStartRes()
    await POST(req, res as unknown as MedusaResponse)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "missing_cart_id" })
    )
  })

  it("returns 404 when cart is not found", async () => {
    graph.mockResolvedValueOnce({ data: [] })
    const req = makeStartReq()
    const res = makeStartRes()
    await POST(req, res as unknown as MedusaResponse)
    expect(res.status).toHaveBeenCalledWith(404)
  })

  it("returns 502 when BARION_POS_KEY is missing", async () => {
    jest.replaceProperty(process, "env", { ...process.env, BARION_POS_KEY: "" })
    const req = makeStartReq()
    const res = makeStartRes()
    await POST(req, res as unknown as MedusaResponse)
    expect(res.status).toHaveBeenCalledWith(502)
  })

  it("reuses a payable existing session when amounts match", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          PaymentId: "old-payment-id",
          Status: "Started",
          Total: 2500,
          Currency: "HUF",
        }),
    })
    const req = makeStartReq()
    const res = makeStartRes()
    await POST(req, res as unknown as MedusaResponse)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ action: "redirect", reused: true })
    )
    expect(createSession).not.toHaveBeenCalled()
  })

  it("returns { action: complete } when existing payment is Succeeded", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          PaymentId: "old-payment-id",
          Status: "Succeeded",
          Total: 2500,
          Currency: "HUF",
        }),
    })
    const req = makeStartReq()
    const res = makeStartRes()
    await POST(req, res as unknown as MedusaResponse)
    expect(res.json).toHaveBeenCalledWith({ action: "complete" })
  })

  it("creates a new session when no existing session is found", async () => {
    graph.mockResolvedValueOnce({
      data: [{ ...cart, payment_collection: null }],
    })
    const req = makeStartReq()
    const res = makeStartRes()
    await POST(req, res as unknown as MedusaResponse)
    expect(createCollection).toHaveBeenCalled()
    expect(createSession).toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ action: "redirect", reused: false })
    )
  })

  it("returns 404 when cart is already completed (no active session)", async () => {
    graph.mockResolvedValueOnce({
      data: [
        {
          ...cart,
          completed_at: new Date().toISOString(),
          payment_collection: { ...collection, payment_sessions: [] },
        },
      ],
    })
    const req = makeStartReq()
    const res = makeStartRes()
    await POST(req, res as unknown as MedusaResponse)
    expect(res.status).toHaveBeenCalledWith(404)
  })
})

// ---------------------------------------------------------------------------
// GET /store/barion/status helpers
// ---------------------------------------------------------------------------

type CartOverride = {
  completed_at?: string | null
  order?: { id: string } | null
  payment_collection?: {
    id?: string
    payment_sessions?: Array<{
      id: string
      provider_id: string
      data: Record<string, unknown>
    }>
    payments?: Array<{
      id: string
      provider_id: string
      captured_at: unknown
      canceled_at: unknown
    }>
    order?: { id: string } | null
  } | null
}

function makeStatusReq(cartId = "cart_1") {
  const q = { graph: jest.fn() }
  q.graph.mockResolvedValue({ data: [statusCart({})] })
  return {
    req: {
      query: { cart_id: cartId },
      scope: { resolve: (k: string) => (k === ContainerRegistrationKeys.QUERY ? q : null) },
    } as unknown as MedusaRequest,
    q,
  }
}

function statusCart(overrides: CartOverride) {
  return {
    id: "cart_1",
    completed_at: null,
    order: null,
    payment_collection: {
      id: "paycol_1",
      payment_sessions: [
        {
          id: "payses_1",
          provider_id: PROVIDER_ID,
          data: { paymentId: "pid-1", gatewayUrl: GATEWAY_URL_OLD },
        },
      ],
      payments: [],
      order: null,
    },
    ...overrides,
  }
}

function makeStatusRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() }
}

// ---------------------------------------------------------------------------
// GET /store/barion/status
// ---------------------------------------------------------------------------

describe("GET /store/barion/status", () => {
  it("returns 400 when cart_id query param is missing", async () => {
    const q = { graph: jest.fn() }
    const req = {
      query: {},
      scope: { resolve: () => q },
    } as unknown as MedusaRequest
    const res = makeStatusRes()
    await GET(req, res as unknown as MedusaResponse)
    expect(res.status).toHaveBeenCalledWith(400)
  })

  it("returns 404 when cart is not found", async () => {
    const { req, q } = makeStatusReq()
    q.graph.mockResolvedValueOnce({ data: [] })
    const res = makeStatusRes()
    await GET(req, res as unknown as MedusaResponse)
    expect(res.status).toHaveBeenCalledWith(404)
  })

  it("returns succeeded with order_id when cart is complete with order", async () => {
    const { req, q } = makeStatusReq()
    q.graph.mockResolvedValueOnce({
      data: [
        statusCart({
          completed_at: new Date().toISOString(),
          order: { id: "order_1" },
        }),
      ],
    })
    const res = makeStatusRes()
    await GET(req, res as unknown as MedusaResponse)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "succeeded", order_id: "order_1" })
    )
  })

  it("returns unknown when no payment collection", async () => {
    const { req, q } = makeStatusReq()
    q.graph.mockResolvedValueOnce({
      data: [statusCart({ payment_collection: null })],
    })
    const res = makeStatusRes()
    await GET(req, res as unknown as MedusaResponse)
    expect(res.json).toHaveBeenCalledWith({ status: "unknown" })
  })

  it("returns succeeded when a captured Barion payment exists", async () => {
    const { req, q } = makeStatusReq()
    q.graph.mockResolvedValueOnce({
      data: [
        statusCart({
          payment_collection: {
            id: "paycol_1",
            payments: [
              {
                id: "pay_1",
                provider_id: PROVIDER_ID,
                captured_at: new Date().toISOString(),
                canceled_at: null,
              },
            ],
          },
        }),
      ],
    })
    const res = makeStatusRes()
    await GET(req, res as unknown as MedusaResponse)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "succeeded" })
    )
  })

  it("returns cancelled when a cancelled Barion payment exists", async () => {
    const { req, q } = makeStatusReq()
    q.graph.mockResolvedValueOnce({
      data: [
        statusCart({
          payment_collection: {
            id: "paycol_1",
            payments: [
              {
                id: "pay_1",
                provider_id: PROVIDER_ID,
                captured_at: null,
                canceled_at: new Date().toISOString(),
              },
            ],
          },
        }),
      ],
    })
    const res = makeStatusRes()
    await GET(req, res as unknown as MedusaResponse)
    expect(res.json).toHaveBeenCalledWith({ status: "cancelled" })
  })

  it("polls Barion and returns pending for a Started session", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({ Status: "Started", Total: 2500, Currency: "HUF" }),
    })
    const { req } = makeStatusReq()
    const res = makeStatusRes()
    await GET(req, res as unknown as MedusaResponse)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "pending" })
    )
  })

  it("polls Barion and returns succeeded for a Succeeded session", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({ Status: "Succeeded", Total: 2500, Currency: "HUF" }),
    })
    const { req } = makeStatusReq()
    const res = makeStatusRes()
    await GET(req, res as unknown as MedusaResponse)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "succeeded" })
    )
  })

  it("falls back to session data status when Barion is unreachable", async () => {
    fetchMock.mockRejectedValueOnce(new Error("unreachable"))
    const { req } = makeStatusReq()
    const res = makeStatusRes()
    await GET(req, res as unknown as MedusaResponse)
    // Session data has no barionStatus stored; should return unknown
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "unknown" })
    )
  })
})
