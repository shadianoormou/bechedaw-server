# Bechedaw API

Latest verification (22 December 2026): the suite now passes 16 integration tests, including private conversation isolation, read markers, recipient bans and order-reference checks. Hosted Stripe Checkout, the real Stripe-originated webhook, receipt, delivery, review and an actual Stripe test refund all passed. This completes the hosted-payment check described as pending in the earlier notes below.

Private conversations use `messages` with participant-only reads and indexed queries. `emailDeliveries` records pending configuration, provider acceptance and failures; acceptance does not prove inbox delivery. Resend's Free plan is provisioned and connected to the server's production environment. A live marketplace message triggered an email, and Resend's email lookup reported `last_event: delivered`.

Current sending uses `Bechedaw <onboarding@resend.dev>` and is restricted by Resend to the account owner's email. `mail.shadianoor.dev` is provisioned as the intended sending domain, but its parent domain currently returns NXDOMAIN. The owner is restoring registration/DNS. Once restored, add Resend's DKIM/SPF DNS records, verify the domain, change `EMAIL_FROM` to `Bechedaw <notifications@mail.shadianoor.dev>`, and redeploy. Arbitrary-recipient email delivery remains pending that domain verification.

Express 5 and TypeScript API for the Bechedaw community marketplace. MongoDB stores marketplace and Better Auth records.

| Project           | Link                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------- |
| Client repository | [github.com/shadianoormou/bechedaw-client](https://github.com/shadianoormou/bechedaw-client) |
| API repository    | [github.com/shadianoormou/bechedaw-server](https://github.com/shadianoormou/bechedaw-server) |
| Live site         | [bechedaw-client-eight.vercel.app](https://bechedaw-client-eight.vercel.app)                 |
| Live API          | [bechedaw-server-two.vercel.app](https://bechedaw-server-two.vercel.app/health)              |

## Features

- Role checks for buyer, approved seller, and admin actions
- Public listing search, filters, sorting, and pagination
- Seller listing CRUD with admin approval and feature controls
- Seller application review, account suspension, and category management
- SSLCommerz sandbox checkout with server validation, plus a configurable Stripe Checkout adapter with raw signature verification; both use atomic, idempotent fulfillment
- Order status transitions, reviews, and notifications
- Grok/xAI or Gemini shopping-intent extraction followed by database-only listing retrieval; deterministic fallback when no provider is configured
- Aggregation based admin and seller dashboards
- Request validation, rate limits, CORS, helmet headers, and MongoDB indexes

## Local setup

Requirements: Node.js 20 or newer, pnpm 11, and MongoDB.

```bash
cp .env.example .env
pnpm install
pnpm seed:categories
pnpm dev
```

The API runs at `http://localhost:4000`. `GET /health` returns service status. Start the client from `../client`.

## Environment

| Variable                              | Purpose                                                          |
| ------------------------------------- | ---------------------------------------------------------------- |
| `PORT`                                | API port, default `4000`                                         |
| `FRONTEND_ORIGIN`                     | Exact client origin allowed by CORS                              |
| `PUBLIC_API_URL`                      | Public API URL                                                   |
| `AUTH_JWKS_URL`                       | Better Auth JWKS endpoint, normally `<client-url>/api/auth/jwks` |
| `MONGODB_URI`                         | MongoDB connection string                                        |
| `MONGODB_DB`                          | Shared database name                                             |
| `PAYMENT_PROVIDER`                    | `stripe` for the deployed demo, or `sslcommerz-sandbox`          |
| `SSL_STORE_ID` / `SSL_STORE_PASSWORD` | SSLCommerz sandbox merchant credentials                          |
| `STRIPE_SECRET_KEY`                   | Stripe secret key used for Checkout and refunds                  |
| `STRIPE_WEBHOOK_SECRET`               | Signing secret for `/api/payments/webhook`                       |
| `GEMINI_API_KEY`                      | Google AI Studio API key for shopping intent extraction          |
| `GEMINI_MODEL`                        | Gemini model, defaults to `gemini-2.5-flash`                     |
| `XAI_API_KEY`                         | xAI API key for shopping intent extraction                       |
| `XAI_MODEL`                           | xAI model, defaults to `grok-4.20-0309-non-reasoning`            |

The client also needs `BETTER_AUTH_SECRET`, `MONGODB_URI`, and `MONGODB_DB`. Both services share the database. Only the client auth service needs the Better Auth secret; Express verifies its JWTs through the client’s public JWKS endpoint. Copy `.env.example`; never commit actual credentials.

## First administrator

Register the intended admin account through the client. Then promote that exact email in a trusted MongoDB shell session:

```javascript
db.users.updateOne(
  { email: "admin@example.com" },
  { $set: { role: "admin", sellerStatus: "none", isBanned: false } },
);
```

Use a real admin email in your private deployment setup. The optional demonstration seed creates reviewer accounts only when explicitly invoked.

## Stripe webhook

Configure Stripe to send `checkout.session.completed`, `checkout.session.async_payment_succeeded`, and `checkout.session.async_payment_failed`, and `checkout.session.expired` to `/api/payments/webhook`. The route consumes the raw request body before JSON parsing and checks the Stripe signature, order amount, currency, and payment state before marking an order paid.

## MongoDB collections

The API uses `users`, `categories`, `listings`, `orders`, `payments`, `reviews`, `sellerApplications`, and `notifications`. Support messages use `contactMessages`.

## Checks

```bash
pnpm exec tsc --noEmit
pnpm build
```

For a quick local check after both services are running, request `GET /health`. Checkout, webhook delivery, and model-backed assistant behavior require provider credentials and a reachable MongoDB instance.

## Deployment

The API is deployed at [bechedaw-server-two.vercel.app](https://bechedaw-server-two.vercel.app), with the client at [bechedaw-client-eight.vercel.app](https://bechedaw-client-eight.vercel.app). Both use a shared free MongoDB Atlas database. Pushes to `main` deploy through the connected Vercel projects.

`vercel.json` selects Stripe sandbox and enables AI Gateway. The Stripe sandbox was provisioned through the Vercel Marketplace and connected to the API project; its test secret is injected by the integration. A webhook endpoint points to `/api/payments/webhook`, with its signing secret stored as a private production variable. Its `testbox` / `qwerty` values are the **public demonstration credentials** published in [SSLCommerz's official integration documentation](https://developer.sslcommerz.com/doc/v4/); they are not private merchant secrets. The SSLCommerz adapter remains available for a separately configured sandbox store, but this deployment uses Stripe because requests from Vercel to the SSLCommerz sandbox timed out. The configured Stripe sandbox created a BDT Checkout Session through the deployed API. A real test PaymentIntent and a signed QA Checkout event exercised order fulfillment, replay protection, delivery, review, and a real Stripe test refund on the deployed API. Hosted Checkout page completion and Stripe-originated Checkout webhook delivery remain separate checks. To use a private sandbox store, override the configuration with private deployment variables. Real payments require a separate live merchant integration.

SSLCommerz posts success/IPN events to `/api/payments/ssl/success` or `/api/payments/ssl/ipn`. Random per-order callback state, remote gateway validation, matching merchant, amount, currency, order ID, and an atomic listing reservation are required before fulfillment. A browser redirect alone cannot mark an order paid. Refund requests remain pending until the gateway explicitly reports `refunded`; repeating the admin action checks the existing refund reference.

## Automated integration coverage

The 15-test suite (`pnpm test`) compiles the server and starts a disposable MongoDB replica set. It verifies public search and pagination, JWT role checks, record ownership, listing approval, wishlist and profile updates, checkout reservations and retry, amount and signature verification, webhook replay, payment fulfillment, delivery and reviews, seller approval, bans, category CRUD, refunds, and single-use administrator initialization. Gateway session/settlement/refund responses are stubbed in this suite; Stripe signatures use the real SDK. SSLCommerz callback state, gateway rejection, amount mismatch, replay, and pending/confirmed refund behavior, and network failure reservation cleanup are covered. A hosted sandbox checkout still needs a separate end-to-end payment check.

For an actual Better Auth session check, start both apps against an isolated test database and run `pnpm test:auth` with `QA_MONGODB_URI`, `QA_DATABASE` (must end in `_qa`), `QA_SITE_URL`, and `QA_API_URL`. This creates isolated QA users and checks signup validation, all three roles, login, session recovery, JWT interoperability, duplicate email rejection, wrong passwords, and anonymous route protection.

## Single-use administrator initialization

For a new cloud database, optionally configure `BOOTSTRAP_ADMIN_EMAIL` and a random `BOOTSTRAP_TOKEN` of at least 32 characters. Register that exact account, then POST `/api/setup/bootstrap` with the token in `x-setup-token`. The operation runs in a MongoDB transaction, promotes only the configured account, and records a permanent setup lock. Later attempts return 409. Remove these variables after setup. Without them the endpoint is disabled.

## AI options

`XAI_API_KEY` uses xAI's OpenAI-compatible API and takes precedence when configured. `GEMINI_API_KEY` remains supported through the Google Gemini SDK; `AI_GATEWAY_ENABLED=true` is the final optional route through Vercel AI Gateway. Provider failures fall back to deterministic marketplace search. The assistant response includes an `engine` field so deployment checks can distinguish a real model call from fallback search. Recommendations always come from approved MongoDB listings. Production uses the free Grok/xAI Vercel Marketplace integration. Administrator-only `/api/admin/assistant-status` reports the most recent provider error with credentials redacted.

## Demonstration seed

Set `DEMO_ACCOUNT_PASSWORD`, `MONGODB_URI`, `MONGODB_DB`, and `SEED_SITE_URL`, then run `pnpm seed:demo`. This creates three demo accounts, six categories, and 24 clearly labeled sample listings. Existing demo accounts must authenticate with the configured password; their passwords are not overwritten. Share credentials privately with assignment reviewers.

## npm packages

Express, TypeScript, MongoDB driver, Jose, Stripe, Google GenAI, AI SDK, Zod, Cors, Helmet, Express Rate Limit, Dotenv, and Tsx. The disposable integration database uses `mongodb-memory-server` as a development dependency.
