/**
 * Unit tests for the Barion payment provider.
 *
 * Covers:
 *  1. mapBarionStatus — the core status-mapping function
 *  2. initiatePayment — request body building (fetch mocked)
 *  3. getWebhookActionAndData — webhook status mapping
 *  4. getPaymentStatus / authorizePayment — state polling
 *  5. refundPayment — refund body building
 *  6. barionHasRefund / classifyBarionState helpers
 *  7. Transaction reference encode/parse
 *
 * fetch is replaced with a jest mock; no real HTTP calls are made.
 */

import { PaymentActions, PaymentSessionStatus } from "@medusajs/framework/utils"

import BarionPaymentProvider, {
  barionAdoptionContext,
  classifyBarionState,
  encodeBarionTransactionId,
  mapBarionStatus,
  parseBarionTransactionId,
  type BarionOptions,
  type BarionPaymentStatus,
} from "../src/providers/barion/service"

// ---------------------------------------------------------------------------
// fetch mock helpers
// ---------------------------------------------------------------------------

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    json: () => Promise.resolve(payload),
  } as unknown as Response
}

const mockFetch = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()

beforeEach(() => {
  mockFetch.mockReset()
  global.fetch = mockFetch as typeof global.fetch
})

afterEach(() => {
  delete (global as Record<string, unknown>).fetch
})

// ---------------------------------------------------------------------------
// Test factory
// ---------------------------------------------------------------------------

const DEFAULT_OPTS: BarionOptions = {
  posKey: "test-pos-key-00000000-0000-0000-0000-000000000000",
  payee: "shop@example.com",
  environment: "test",
  redirectUrl: "https://example.com/checkout/return",
  callbackUrl: "https://admin.example.com/hooks/payment/barion_barion",
  currency: "HUF",
  locale: "hu-HU",
}

function makeProvider(opts: Partial<BarionOptions> = {}): BarionPaymentProvider {
  return new BarionPaymentProvider(
    {},
    { ...DEFAULT_OPTS, ...opts } as unknown as Record<string, unknown>
  )
}

function webhookPayload(data: Record<string, unknown>) {
  return { data, rawData: "", headers: {} as Record<string, unknown> }
}

// ---------------------------------------------------------------------------
// 1. Transaction reference helpers
// ---------------------------------------------------------------------------

describe("Barion transaction references", () => {
  const sessionId = "payses_01JC0000000000000000000000"
  const cartId = "cart_01JC0000000000000000000000"

  it("round-trips both Medusa IDs", () => {
    expect(
      parseBarionTransactionId(encodeBarionTransactionId(sessionId, cartId))
    ).toEqual({ sessionId, cartId })
  })

  it("parses the legacy session-only reference", () => {
    expect(parseBarionTransactionId(`${sessionId}-1`)).toEqual({ sessionId })
  })

  it("rejects overlong references without truncating either ID", () => {
    expect(() =>
      encodeBarionTransactionId(sessionId, "x".repeat(100))
    ).toThrow("Invalid Barion transaction reference")
  })
})

// ---------------------------------------------------------------------------
// 2. mapBarionStatus
// ---------------------------------------------------------------------------

describe("mapBarionStatus", () => {
  const cases: Array<[BarionPaymentStatus, PaymentSessionStatus]> = [
    ["Succeeded", PaymentSessionStatus.AUTHORIZED],
    ["Authorized", PaymentSessionStatus.AUTHORIZED],
    ["Prepared", PaymentSessionStatus.PENDING],
    ["Started", PaymentSessionStatus.PENDING],
    ["InProgress", PaymentSessionStatus.PENDING],
    ["Waiting", PaymentSessionStatus.PENDING],
    ["Reserved", PaymentSessionStatus.PENDING],
    ["Canceled", PaymentSessionStatus.CANCELED],
    ["Failed", PaymentSessionStatus.ERROR],
    ["PartiallySucceeded", PaymentSessionStatus.ERROR],
    ["Expired", PaymentSessionStatus.ERROR],
  ]

  test.each(cases)("%s → %s", (barionStatus, expected) => {
    expect(mapBarionStatus(barionStatus)).toBe(expected)
  })

  it("maps unknown status strings to ERROR", () => {
    expect(mapBarionStatus("SomeFutureStatus" as BarionPaymentStatus)).toBe(
      PaymentSessionStatus.ERROR
    )
  })
})

// ---------------------------------------------------------------------------
// 3. classifyBarionState
// ---------------------------------------------------------------------------

describe("classifyBarionState", () => {
  it("maps Succeeded → paid", () => {
    expect(classifyBarionState("Succeeded")).toBe("paid")
  })

  it("maps payable states → payable", () => {
    for (const s of ["Prepared", "Started", "InProgress", "Waiting"] as const) {
      expect(classifyBarionState(s)).toBe("payable")
    }
  })

  it("maps dead states → dead", () => {
    for (const s of ["Canceled", "Expired", "Failed", "Rejected"] as const) {
      expect(classifyBarionState(s)).toBe("dead")
    }
  })

  it("maps unknown string → unknown", () => {
    expect(classifyBarionState("SomeNewStatus")).toBe("unknown")
  })
})

// ---------------------------------------------------------------------------
// 4. initiatePayment
// ---------------------------------------------------------------------------

describe("initiatePayment", () => {
  const PAYMENT_ID = "barion-payment-guid-1234"
  const GATEWAY_URL = "https://secure.test.barion.com/pay?id=" + PAYMENT_ID

  beforeEach(() => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        PaymentId: PAYMENT_ID,
        PaymentRequestId: "sess-abc",
        Status: "Prepared",
        GatewayUrl: GATEWAY_URL,
      })
    )
  })

  it("calls the test-environment URL with POST", async () => {
    const provider = makeProvider()
    await provider.initiatePayment({
      amount: 5000,
      currency_code: "HUF",
      data: { session_id: "sess-abc" },
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe("https://api.test.barion.com/v2/Payment/Start")
    expect(init?.method).toBe("POST")
  })

  it("times out Payment/Start after 15 seconds", async () => {
    jest.useFakeTimers()
    try {
      mockFetch.mockImplementationOnce((_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason),
            { once: true }
          )
        })
      )
      const result = makeProvider().initiatePayment({
        amount: 5000,
        currency_code: "HUF",
      })
      const rejection = expect(result).rejects.toMatchObject({
        name: "TimeoutError",
      })
      await jest.advanceTimersByTimeAsync(15_000)
      await rejection
      expect(mockFetch).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it("includes POSKey in the request body", async () => {
    await makeProvider().initiatePayment({
      amount: 5000,
      currency_code: "HUF",
      data: { session_id: "sess-abc" },
    })
    const body = JSON.parse(
      (mockFetch.mock.calls[0][1]?.body as string) ?? "{}"
    )
    expect(body.POSKey).toBe(DEFAULT_OPTS.posKey)
  })

  it("sets PaymentRequestId to data.session_id", async () => {
    await makeProvider().initiatePayment({
      amount: 10000,
      currency_code: "HUF",
      data: { session_id: "my-session-id" },
    })
    const body = JSON.parse(
      (mockFetch.mock.calls[0][1]?.body as string) ?? "{}"
    )
    expect(body.PaymentRequestId).toBe("my-session-id")
  })

  it("rounds HUF amounts to integers", async () => {
    await makeProvider().initiatePayment({
      amount: 1999.9,
      currency_code: "HUF",
      data: { session_id: "s1" },
    })
    const body = JSON.parse(
      (mockFetch.mock.calls[0][1]?.body as string) ?? "{}"
    )
    const total = body.Transactions[0].Total
    expect(Number.isInteger(total)).toBe(true)
    expect(total).toBe(2000)
  })

  it.each(["EUR", "USD"])(
    "rounds to two decimals for %s",
    async (currency_code) => {
      await makeProvider().initiatePayment({
        amount: "10.495",
        currency_code,
      })
      const { Transactions: [transaction] } = JSON.parse(
        mockFetch.mock.calls[0][1]?.body as string
      )
      expect(transaction).toMatchObject({
        Total: 10.5,
        Items: [{ UnitPrice: 10.5, ItemTotal: 10.5 }],
      })
    }
  )

  it("appends cart_id to RedirectUrl when present in data", async () => {
    await makeProvider().initiatePayment({
      amount: 5000,
      currency_code: "HUF",
      data: { session_id: "sess-xyz", cart_id: "cart-99" },
    })
    const body = JSON.parse(
      (mockFetch.mock.calls[0][1]?.body as string) ?? "{}"
    )
    expect(body.RedirectUrl).toContain("cart_id=cart-99")
    expect(body.Transactions[0].POSTransactionId).toBe("sess-xyz:cart-99")
  })

  it("does NOT append cart_id when not provided", async () => {
    await makeProvider().initiatePayment({
      amount: 5000,
      currency_code: "HUF",
      data: { session_id: "sess-no-cart" },
    })
    const body = JSON.parse(
      (mockFetch.mock.calls[0][1]?.body as string) ?? "{}"
    )
    expect(body.RedirectUrl).toBe(DEFAULT_OPTS.redirectUrl)
    expect(body.Transactions[0].POSTransactionId).toBe("sess-no-cart-1")
  })

  it("sets PaymentType=Immediate, GuestCheckOut=true, FundingSources=['All']", async () => {
    await makeProvider().initiatePayment({
      amount: 5000,
      currency_code: "HUF",
      data: { session_id: "s2" },
    })
    const body = JSON.parse(
      (mockFetch.mock.calls[0][1]?.body as string) ?? "{}"
    )
    expect(body.PaymentType).toBe("Immediate")
    expect(body.PaymentWindow).toBe("00:15:00")
    expect(body.GuestCheckOut).toBe(true)
    expect(body.FundingSources).toEqual(["All"])
  })

  it("uses the custom orderName option as the item name", async () => {
    await makeProvider({ orderName: "Webshop Order" }).initiatePayment({
      amount: 5000,
      currency_code: "HUF",
      data: { session_id: "s-custom" },
    })
    const body = JSON.parse(
      (mockFetch.mock.calls[0][1]?.body as string) ?? "{}"
    )
    expect(body.Transactions[0].Items[0].Name).toBe("Webshop Order")
  })

  it("returns { id: PaymentId, data: { paymentId, gatewayUrl, status } }", async () => {
    const result = await makeProvider().initiatePayment({
      amount: 5000,
      currency_code: "HUF",
      data: { session_id: "sess-abc" },
    })
    expect(result.id).toBe(PAYMENT_ID)
    expect(result.data).toMatchObject({
      paymentId: PAYMENT_ID,
      gatewayUrl: GATEWAY_URL,
      status: "Prepared",
      paymentRequestId: "sess-abc",
    })
  })

  it("throws when Barion returns a non-empty Errors array", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        Errors: [
          { Title: "AuthenticationFailed", Description: "Invalid POSKey" },
        ],
      })
    )
    await expect(
      makeProvider().initiatePayment({
        amount: 5000,
        currency_code: "HUF",
        data: { session_id: "s3" },
      })
    ).rejects.toThrow("AuthenticationFailed")
  })

  it("uses prod base URL when environment=prod", async () => {
    await makeProvider({ environment: "prod" }).initiatePayment({
      amount: 5000,
      currency_code: "HUF",
      data: { session_id: "s4" },
    })
    const [url] = mockFetch.mock.calls[0]
    expect(url).toBe("https://api.barion.com/v2/Payment/Start")
  })

  describe("adopting an existing Barion payment (orphan recovery)", () => {
    const input = {
      amount: 5000,
      currency_code: "huf",
      data: { adoptPaymentId: PAYMENT_ID, cart_id: "cart_1" },
      context: barionAdoptionContext,
    }
    const paidState = {
      PaymentId: PAYMENT_ID,
      PaymentRequestId: "payses_original",
      Transactions: [{ POSTransactionId: "payses_original:cart_1" }],
      Status: "Succeeded",
      Total: 5000,
      Currency: "HUF",
    }

    it("validates via GetPaymentState without creating a new payment", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, paidState))
      await expect(makeProvider().initiatePayment(input)).resolves.toEqual({
        id: PAYMENT_ID,
        data: {
          paymentId: PAYMENT_ID,
          currency: "HUF",
          status: "Succeeded",
          adopted: true,
        },
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining(`/${PAYMENT_ID}/paymentstate`),
        expect.objectContaining({ method: "GET" })
      )
    })

    it("adopts a payment with the same EUR amount at two-decimal precision", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { ...paidState, Total: 10.5, Currency: "EUR" })
      )
      await expect(
        makeProvider().initiatePayment({
          ...input,
          amount: "10.502",
          currency_code: "eur",
        })
      ).resolves.toMatchObject({
        id: PAYMENT_ID,
        data: { adopted: true, currency: "EUR" },
      })
    })

    it("refuses adoption if the state contains a refund", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          ...paidState,
          Transactions: [
            { TransactionType: "Refund", Status: "Succeeded", Total: 1 },
          ],
        })
      )
      await expect(makeProvider().initiatePayment(input)).rejects.toThrow(
        /refund/i
      )
    })

    it.each([
      ["amount", { Total: 4999 }],
      ["currency", { Currency: "EUR" }],
      ["status", { Status: "Prepared" }],
      ["cart", { Transactions: [{ POSTransactionId: "payses_original:cart_other" }] }],
      ["payment ID", { PaymentId: "different-payment" }],
    ])("rejects a mismatched %s", async (_field, changes) => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { ...paidState, ...changes })
      )
      await expect(makeProvider().initiatePayment(input)).rejects.toThrow(
        "not a succeeded payment"
      )
    })

    it("rejects when the adoption context is missing", async () => {
      await expect(
        makeProvider().initiatePayment({ ...input, context: undefined })
      ).rejects.toThrow("trusted")
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})

// ---------------------------------------------------------------------------
// 5. getWebhookActionAndData
// ---------------------------------------------------------------------------

describe("getWebhookActionAndData", () => {
  const PAYMENT_ID = "webhook-payment-guid"
  const SESSION_ID = "medusa-session-id-99"

  function mockState(status: BarionPaymentStatus, fields = {}) {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        PaymentId: PAYMENT_ID,
        PaymentRequestId: SESSION_ID,
        Status: status,
        Total: 8000,
        Currency: "HUF",
        ...fields,
      })
    )
  }

  it("returns SUCCESSFUL ('captured') with session_id and amount for Succeeded", async () => {
    mockState("Succeeded")
    const result = await makeProvider().getWebhookActionAndData(
      webhookPayload({ paymentId: PAYMENT_ID })
    )
    expect(result.action).toBe(PaymentActions.SUCCESSFUL)
    expect(result.data).toMatchObject({ session_id: SESSION_ID, amount: 8000 })
  })

  it("returns CANCELED for Canceled", async () => {
    mockState("Canceled")
    const result = await makeProvider().getWebhookActionAndData(
      webhookPayload({ paymentId: PAYMENT_ID })
    )
    expect(result.action).toBe(PaymentActions.CANCELED)
    expect(result.data).toMatchObject({ session_id: SESSION_ID })
  })

  it("ignores a Succeeded callback that has a net refund", async () => {
    mockState("Succeeded", {
      Transactions: [
        {
          TransactionType: "RefundToBankCard",
          Status: "Succeeded",
          Total: 1,
        },
      ],
    })
    await expect(
      makeProvider().getWebhookActionAndData(
        webhookPayload({ paymentId: PAYMENT_ID })
      )
    ).resolves.toEqual({ action: PaymentActions.NOT_SUPPORTED })
  })

  it.each([
    ["Failed", PaymentActions.FAILED],
    ["Expired", PaymentActions.FAILED],
  ] as Array<[BarionPaymentStatus, typeof PaymentActions.FAILED]>)(
    "returns FAILED for %s",
    async (status, expected) => {
      mockState(status)
      const result = await makeProvider().getWebhookActionAndData(
        webhookPayload({ paymentId: PAYMENT_ID })
      )
      expect(result.action).toBe(expected)
    }
  )

  it("returns NOT_SUPPORTED for in-progress statuses", async () => {
    for (const status of [
      "Prepared",
      "Started",
      "InProgress",
      "Waiting",
    ] as BarionPaymentStatus[]) {
      mockState(status)
      const result = await makeProvider().getWebhookActionAndData(
        webhookPayload({ paymentId: PAYMENT_ID })
      )
      expect(result.action).toBe(PaymentActions.NOT_SUPPORTED)
    }
  })

  it("returns NOT_SUPPORTED when paymentId is missing from payload", async () => {
    const result = await makeProvider().getWebhookActionAndData(
      webhookPayload({})
    )
    expect(result.action).toBe(PaymentActions.NOT_SUPPORTED)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("accepts PascalCase PaymentId field in payload", async () => {
    mockState("Succeeded")
    const result = await makeProvider().getWebhookActionAndData(
      webhookPayload({ PaymentId: PAYMENT_ID })
    )
    expect(result.action).toBe(PaymentActions.SUCCESSFUL)
  })

  it("calls GetPaymentState v4 endpoint with x-pos-key header", async () => {
    mockState("Succeeded")
    await makeProvider().getWebhookActionAndData(
      webhookPayload({ paymentId: PAYMENT_ID })
    )
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toContain("/v4/payment/")
    expect(url).toContain("/paymentstate")
    const headers = init?.headers as Record<string, string>
    expect(headers["x-pos-key"]).toBe(DEFAULT_OPTS.posKey)
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it("returns FAILED after three failed GetPaymentState attempts", async () => {
    jest.useFakeTimers()
    mockFetch.mockRejectedValue(new Error("Network error"))
    try {
      const result = makeProvider().getWebhookActionAndData(
        webhookPayload({ paymentId: PAYMENT_ID })
      )
      await jest.advanceTimersByTimeAsync(1250)
      await expect(result).resolves.toMatchObject({
        action: PaymentActions.FAILED,
      })
      expect(mockFetch).toHaveBeenCalledTimes(3)
    } finally {
      jest.useRealTimers()
    }
  })

  it("recovers a legacy session reference when PaymentRequestId is missing", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        Status: "Succeeded",
        Total: 8000,
        Transactions: [{ POSTransactionId: `${SESSION_ID}-1` }],
      })
    )
    const result = await makeProvider().getWebhookActionAndData(
      webhookPayload({ paymentId: PAYMENT_ID })
    )
    expect(result).toEqual({
      action: PaymentActions.SUCCESSFUL,
      data: { session_id: SESSION_ID, amount: 8000 },
    })
  })
})

// ---------------------------------------------------------------------------
// 6. authorizePayment
// ---------------------------------------------------------------------------

describe("authorizePayment", () => {
  const PAYMENT_ID = "auth-guid"

  it("returns AUTHORIZED for Succeeded", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        PaymentId: PAYMENT_ID,
        Status: "Succeeded",
        Total: 3000,
        Currency: "HUF",
      })
    )
    const result = await makeProvider().authorizePayment({
      data: { paymentId: PAYMENT_ID },
    })
    expect(result.status).toBe(PaymentSessionStatus.AUTHORIZED)
  })

  it("returns PENDING for in-progress states", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        PaymentId: PAYMENT_ID,
        Status: "Started",
        Total: 3000,
        Currency: "HUF",
      })
    )
    const result = await makeProvider().authorizePayment({
      data: { paymentId: PAYMENT_ID },
    })
    expect(result.status).toBe(PaymentSessionStatus.PENDING)
  })

  it("throws when the state contains a refund", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        PaymentId: PAYMENT_ID,
        Status: "Succeeded",
        Transactions: [
          { TransactionType: "Refund", Status: "Succeeded", Total: 1 },
        ],
      })
    )
    await expect(
      makeProvider().authorizePayment({ data: { paymentId: PAYMENT_ID } })
    ).rejects.toThrow(/refund/i)
  })

  it("returns ERROR when paymentId is missing", async () => {
    const result = await makeProvider().authorizePayment({ data: {} })
    expect(result.status).toBe(PaymentSessionStatus.ERROR)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 7. refundPayment
// ---------------------------------------------------------------------------

describe("refundPayment", () => {
  const PAYMENT_ID = "refund-payment-guid"
  const TX_ID = "barion-tx-id-1"

  it("calls /v2/Payment/Refund with POSKey and PaymentId", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { PaymentId: PAYMENT_ID, RefundedTransactions: [] })
    )
    await makeProvider().refundPayment({
      data: { paymentId: PAYMENT_ID, transactionId: TX_ID, currency: "HUF" },
      amount: 2500,
    })
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe("https://api.test.barion.com/v2/Payment/Refund")
    const body = JSON.parse(init?.body as string)
    expect(body.POSKey).toBe(DEFAULT_OPTS.posKey)
    expect(body.PaymentId).toBe(PAYMENT_ID)
  })

  it("rounds the HUF refund amount to an integer", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { PaymentId: PAYMENT_ID, RefundedTransactions: [] })
    )
    await makeProvider().refundPayment({
      data: { paymentId: PAYMENT_ID, transactionId: TX_ID, currency: "HUF" },
      amount: 1250.6,
    })
    const body = JSON.parse(mockFetch.mock.calls[0][1]?.body as string)
    expect(Number.isInteger(body.TransactionsToRefund[0].AmountToRefund)).toBe(
      true
    )
    expect(body.TransactionsToRefund[0].AmountToRefund).toBe(1251)
  })

  it("fetches transaction id from GetPaymentState when not in data", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        PaymentId: PAYMENT_ID,
        Status: "Succeeded",
        Total: 5000,
        Currency: "HUF",
        Transactions: [{ TransactionId: "fetched-tx-id" }],
      })
    )
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { PaymentId: PAYMENT_ID, RefundedTransactions: [] })
    )
    await makeProvider().refundPayment({
      data: { paymentId: PAYMENT_ID },
      amount: 1000,
    })
    expect(mockFetch).toHaveBeenCalledTimes(2)
    const refundBody = JSON.parse(mockFetch.mock.calls[1][1]?.body as string)
    expect(refundBody.TransactionsToRefund[0].TransactionId).toBe(
      "fetched-tx-id"
    )
  })

  it("uses the gateway currency when not stored in session data (EUR)", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { Status: "Succeeded", Currency: "EUR" })
    )
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { RefundedTransactions: [] })
    )
    await makeProvider().refundPayment({
      data: { paymentId: PAYMENT_ID, transactionId: TX_ID },
      amount: "10.50",
    })
    const body = JSON.parse(mockFetch.mock.calls[1][1]?.body as string)
    expect(body.TransactionsToRefund[0].AmountToRefund).toBe(10.5)
  })

  it("throws when Barion returns refund errors", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        Errors: [
          { Title: "InvalidRefund", Description: "Refund not allowed" },
        ],
      })
    )
    await expect(
      makeProvider().refundPayment({
        data: { paymentId: PAYMENT_ID, transactionId: TX_ID, currency: "HUF" },
        amount: 500,
      })
    ).rejects.toThrow("InvalidRefund")
  })

  it("throws when paymentId is missing from session data", async () => {
    await expect(
      makeProvider().refundPayment({ data: {}, amount: 500 })
    ).rejects.toThrow("missing paymentId")
  })
})

// ---------------------------------------------------------------------------
// 8. Static identifier
// ---------------------------------------------------------------------------

describe("static identifier", () => {
  it('is "barion"', () => {
    expect(BarionPaymentProvider.identifier).toBe("barion")
  })
})
