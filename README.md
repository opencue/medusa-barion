# medusa-barion

Barion Smart Gateway payment provider for [Medusa v2](https://medusajs.com).

Implements the full `AbstractPaymentProvider` contract (initiate, authorize, capture, refund, cancel, webhook) and ships optional store API routes and an orphan-payment recovery subscriber.

---

## Table of contents

- [Features](#features)
- [Installation](#installation)
- [Configuration](#configuration)
- [Environment variables](#environment-variables)
- [Store API routes](#store-api-routes)
- [Orphan recovery subscriber](#orphan-recovery-subscriber)
- [Sandbox setup](#sandbox-setup)
- [Currency rounding](#currency-rounding)
- [Development](#development)
- [Magyar leírás (Hungarian)](#magyar-leírás)

---

## Features

- **Immediate payment type** — the customer pays on Barion's hosted page; capture is instant
- **Session reuse** — if a payable Barion session already exists for the cart, the original gateway URL is returned (no duplicate charge)
- **Orphan recovery** — if the Barion webhook arrives before Medusa's own processing, a scheduled re-check links the payment and completes the cart automatically
- **Refunds** — `POST /v2/Payment/Refund` with idempotent POSTransactionId
- **HUF/EUR rounding** — HUF rounds to integer, all other currencies to 2 decimal places
- **Timeout guard** — all Barion API calls abort after 15 seconds
- **No secrets in logs** — POSKey is never written to error messages or logs

---

## Installation

The `medusa-barion` package is not published to the public npm registry. Build it from this repository and install the generated tarball.
Use Node.js 22 and pnpm 10 for the build.

```bash
# Outside your Medusa project
git clone https://github.com/opencue/medusa-barion.git
cd medusa-barion
pnpm install --frozen-lockfile
pnpm run build
npm pack --ignore-scripts

# In your Medusa backend; copy the tarball to vendor/ first
pnpm add ./vendor/medusa-barion-0.1.0.tgz
```

If the version changes, use the filename printed by `npm pack`. Make the tarball available under `vendor/` before your CI installs dependencies, or publish the package to your own registry instead.

---

## Configuration

Add the provider to `medusa-config.ts`:

```ts
import { Modules } from "@medusajs/framework/utils"

export default defineConfig({
  modules: [
    {
      resolve: "@medusajs/payment",
      options: {
        providers: [
          {
            resolve: "medusa-barion",
            id: "barion",
            options: {
              posKey:      process.env.BARION_POS_KEY!,
              payee:       process.env.BARION_PAYEE_EMAIL!,
              environment: (process.env.BARION_ENV as "prod" | "test") || "prod",
              redirectUrl: process.env.BARION_REDIRECT_URL!,
              callbackUrl: process.env.BARION_CALLBACK_URL!,
              // optional:
              currency:    "HUF",
              locale:      "hu-HU",
              orderName:   "Order",
            },
          },
        ],
      },
    },
  ],
})
```

The full provider id registered in Medusa is `pp_barion_barion`.

### Options reference

| Option | Required | Description |
|--------|----------|-------------|
| `posKey` | Yes | Barion POSKey — keep this secret |
| `payee` | Yes | Barion wallet e-mail that receives the payment |
| `environment` | Yes | `"prod"` → `api.barion.com`; `"test"` → `api.test.barion.com` |
| `redirectUrl` | Yes | Storefront URL the customer is sent to after payment. `cart_id` is appended automatically as a query param |
| `callbackUrl` | Yes | Backend URL Barion calls on state changes. Must be publicly reachable. Barion appends `?paymentId=<guid>` |
| `currency` | No | ISO 4217 currency code, default `"HUF"` |
| `locale` | No | Barion locale string, default `"hu-HU"` |
| `orderName` | No | Item name shown in the Barion payment form, default `"Order"` |

---

## Environment variables

```dotenv
BARION_POS_KEY=your-pos-key-here
BARION_PAYEE_EMAIL=shop@example.com
BARION_ENV=test          # only use "prod" with live credentials
BARION_REDIRECT_URL=https://example.com/checkout/return
BARION_CALLBACK_URL=https://admin.example.com/hooks/payment/barion_barion

# Used by the orphan-recovery subscriber to send admin alerts:
CONTACT_NOTIFY_EMAIL=admin@example.com

# Used by barionStateOptions() helper (for custom route handlers):
# BARION_POS_KEY and BARION_ENV (same as above)
```

---

## Store API routes

The package exports two optional route handlers. Register them explicitly if your
checkout uses them, and apply your storefront's cart-access rules before exposing
them:

### `POST /store/barion/start`

Starts or resumes a Barion payment for a cart.

**Body:** `{ cart_id: string }`

**Responses:**

```jsonc
// Redirect the customer to the Barion hosted page:
{ "action": "redirect", "gatewayUrl": "https://secure.barion.com/...", "reused": false }

// Payment already succeeded — call /store/carts/:id/complete:
{ "action": "complete" }
```

This endpoint is idempotent: if a payable Barion session already exists for the cart (same amount, same currency), the existing `gatewayUrl` is returned with `reused: true`.

### `GET /store/barion/status?cart_id=<id>`

Read-only poll endpoint. Use this after the customer returns from the Barion page, or to show payment status.

**Response:**

```jsonc
{
  "status": "unknown" | "pending" | "succeeded" | "failed" | "cancelled",
  "order_id": "order_xxx",    // present when order is created
  "gateway_url": "https://..." // present when session is active
}
```

Poll with exponential back-off until `status` is `"succeeded"` or terminal.

**Route entry points in your project:**

```ts
// src/api/store/barion/start/route.ts
export { POST } from "medusa-barion/routes/start"

// src/api/store/barion/status/route.ts
export { GET } from "medusa-barion/routes/status"
```

---

## Orphan recovery subscriber

`src/subscribers/barion-webhook.ts` handles cases where the Barion payment succeeds but the Medusa cart is not completed (e.g. a timing race or a lost webhook).

**Register it in your project:**

```ts
// src/subscribers/barion-webhook.ts
export { default, config } from "medusa-barion/subscribers/barion-webhook"
```

It listens to `PaymentWebhookEvents.WebhookReceived` and schedules delayed re-checks (15 s / 30 s / 75 s). If the cart is still not completed after all re-checks, it sends an alert via the `barion-orphan-payment` notification template.

**Admin alert template** (`barion-orphan-payment`) receives:

```ts
{
  payment_id:       string   // Barion PaymentId
  cart_id:          string   // Medusa cart id
  amount:           string   // e.g. "2500 HUF"
  reason:           string   // human-readable reason
  idempotency_key:  string   // for deduplication
}
```

Wire this template up in your notification provider (Resend, SendGrid, etc.). Set `CONTACT_NOTIFY_EMAIL` to the recipient.

---

## Sandbox setup

1. Register at [secure.test.barion.com](https://secure.test.barion.com) (separate from the production portal)
2. Create a shop and copy the **POSKey**
3. Set `BARION_ENV=test` in your `.env`
4. Set `BARION_POS_KEY` to the sandbox POSKey
5. The sandbox gateway is at `https://secure.test.barion.com`

**Test cards (Barion sandbox):**

| Card number | Behaviour |
|-------------|-----------|
| `4444 8888 8888 4444` | Payment succeeds |
| `4444 8888 8888 5555` | Payment fails |
| `4444 8888 8888 6666` | Payment is cancelled |

Expiry: any future date. CVV: any 3 digits.

> The sandbox is completely isolated from production. No real money is moved.

---

## Currency rounding

Barion's API does not accept decimals for HUF amounts and rounds EUR/other amounts to 2 decimal places. This plugin applies the same rules:

| Currency | Rounding |
|----------|----------|
| `HUF` | `Math.round` (integer) |
| All others | 2 decimal places (half-up) |

This applies to both payment initiation and refunds.

---

## Development

```bash
# Install dependencies
pnpm install

# Type-check
pnpm typecheck

# Run unit tests (no live API calls — fetch is mocked)
pnpm test

# Build
pnpm build
```

Tests use Jest with `@swc/jest` for fast TypeScript compilation. No real Barion API calls are made — `global.fetch` is replaced with a Jest mock in every test suite.

---

## Magyar leírás

### Telepítés és konfiguráció

Kövesse a [forrásból telepítés lépéseit](#installation), majd a létrehozott `.tgz` fájlt telepítse a Medusa backendbe.

A `medusa-config.ts` fájlban a fizetési szolgáltató regisztrálása:

```ts
import { Modules } from "@medusajs/framework/utils"

export default defineConfig({
  modules: [
    {
      resolve: "@medusajs/payment",
      options: {
        providers: [
          {
            resolve: "medusa-barion",
            id: "barion",
            options: {
              posKey:      process.env.BARION_POS_KEY!,
              payee:       process.env.BARION_PAYEE_EMAIL!,
              environment: (process.env.BARION_ENV as "prod" | "test") || "prod",
              redirectUrl: process.env.BARION_REDIRECT_URL!,
              callbackUrl: process.env.BARION_CALLBACK_URL!,
              currency:    "HUF",
              locale:      "hu-HU",
              orderName:   "Rendelés",
            },
          },
        ],
      },
    },
  ],
})
```

### Szükséges környezeti változók

```dotenv
BARION_POS_KEY=ide-a-barion-poskey
BARION_PAYEE_EMAIL=shop@pelda.hu
BARION_ENV=test              # prod csak éles hitelesítő adatokkal
BARION_REDIRECT_URL=https://pelda.hu/checkout/visszateres
BARION_CALLBACK_URL=https://admin.pelda.hu/hooks/payment/barion_barion
CONTACT_NOTIFY_EMAIL=admin@pelda.hu
```

### Store API végpontok

**`POST /store/barion/start`** — Barion fizetés indítása vagy folytatása.  
Törzs: `{ cart_id: string }`  
Válasz: `{ action: "redirect", gatewayUrl: "...", reused: false }` vagy `{ action: "complete" }`

**`GET /store/barion/status?cart_id=<id>`** — Fizetés állapotának lekérdezése.  
Válasz: `{ status: "pending"|"succeeded"|"failed"|"cancelled"|"unknown", order_id?, gateway_url? }`

### Sandbox teszt

1. Regisztrálj a [secure.test.barion.com](https://secure.test.barion.com) oldalon
2. Hozz létre egy bolt-ot, és másold ki a **POSKey**-t
3. `BARION_ENV=test` és a sandbox POSKey beállítása a `.env`-ben
4. Teszt kártyaszámok: `4444 8888 8888 4444` (siker), `4444 8888 8888 5555` (hiba), `4444 8888 8888 6666` (megszakítás)

### Törvényi kerekítés (HUF)

A Barion API nem fogad el tizedes értékeket HUF esetén. A plugin automatikusan egész számra kerekít HUF-nál, és 2 tizedesre minden más devizánál.

### Árva fizetés-visszaállítás

Ha a Barion webhook a Medusa saját feldolgozása előtt érkezik, a `src/subscribers/barion-webhook.ts` feliratkozó 15 s / 30 s / 75 s késleltetéssel újraellenőrzi a kosarat, és szükség esetén lezárja azt. Sikertelen visszaállítás esetén e-mail értesítést küld a `CONTACT_NOTIFY_EMAIL` címre a `barion-orphan-payment` értesítési sablon segítségével.

---

## License

MIT © opencue

## Star History

<a href="https://www.star-history.com/?repos=opencue%2Fmedusa-barion&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=opencue/medusa-barion&amp;type=Date&amp;theme=dark">
    <img alt="GitHub Star History for opencue/medusa-barion" src="https://api.star-history.com/svg?repos=opencue/medusa-barion&amp;type=Date">
  </picture>
</a>
