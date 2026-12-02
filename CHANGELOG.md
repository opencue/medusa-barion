# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2024-12-02

### Added
- `BarionPaymentProvider` — Medusa v2 `AbstractPaymentProvider` implementation
  - `initiatePayment` — POST /v2/Payment/Start (Immediate type, 15-minute window)
  - `authorizePayment` — GET /v4/payment/:id/paymentstate
  - `getPaymentStatus` — same state poll, used by admin
  - `capturePayment` — no-op (Immediate: captured instantly by Barion)
  - `refundPayment` — POST /v2/Payment/Refund
  - `cancelPayment` — no-op (cancellation reflected via state polling)
  - `getWebhookActionAndData` — maps Barion callback to Medusa `WebhookActionResult`
  - Orphan-recovery path: adopts an already-paid Barion payment onto a Medusa session
- HUF/EUR rounding rules: HUF rounds to integer, all other currencies to 2 decimal places
- Idempotency: existing payable sessions are reused on retry (no duplicate charges)
- 15-second timeout on all Barion API calls via `AbortController`
- Webhook retry with 250 ms / 1 s back-off on transient 5xx errors
- `GET /store/barion/status` — read-only storefront poll endpoint
- `POST /store/barion/start` — idempotent session-start / redirect endpoint
- Orphan-payment recovery subscriber (`src/subscribers/barion-webhook.ts`)
  - Scheduled re-checks (15 s / 30 s / 75 s) after each webhook
  - Admin alert via notification module (`barion-orphan-payment` template) with exponential back-off
- Comprehensive unit tests (mocked `fetch`, no live API calls)
- README with English and Hungarian sections, sandbox setup, medusa-config snippet

[Unreleased]: https://github.com/opencue/medusa-barion/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/opencue/medusa-barion/releases/tag/v0.1.0
