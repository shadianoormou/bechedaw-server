# Bechedaw API

Express 5 and TypeScript API for the Bechedaw community marketplace. MongoDB stores marketplace and Better Auth records.

| Project | Link |
| --- | --- |
| Client repository | [github.com/shadianoormou/bechedaw-client](https://github.com/shadianoormou/bechedaw-client) |
| API repository | [github.com/shadianoormou/bechedaw-server](https://github.com/shadianoormou/bechedaw-server) |
| Live site | Not deployed yet |

## Features

- Role checks for buyer, approved seller, and admin actions
- Public listing search, filters, sorting, and pagination
- Seller listing CRUD with admin approval and feature controls
- Seller application review, account suspension, and category management
- Buyer checkout through Stripe Checkout, raw body signature verification, amount checks, and idempotent fulfillment
- Order status transitions, reviews, and notifications
- Gemini shopping intent extraction followed by database-only listing retrieval; deterministic fallback when no key is configured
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

| Variable | Purpose |
| --- | --- |
| `PORT` | API port, default `4000` |
| `FRONTEND_ORIGIN` | Exact client origin allowed by CORS |
| `PUBLIC_API_URL` | Public API URL |
| `AUTH_JWKS_URL` | Better Auth JWKS endpoint, normally `<client-url>/api/auth/jwks` |
| `MONGODB_URI` | MongoDB connection string |
| `MONGODB_DB` | Shared database name |
| `STRIPE_SECRET_KEY` | Stripe secret key used for Checkout and refunds |
| `STRIPE_WEBHOOK_SECRET` | Signing secret for `/api/payments/webhook` |
| `GEMINI_API_KEY` | Google AI Studio API key for shopping intent extraction |
| `GEMINI_MODEL` | Gemini model, defaults to `gemini-2.5-flash` |

The client also needs `BETTER_AUTH_SECRET`, `MONGODB_URI`, and `MONGODB_DB`. Both services must share the same database and auth secret. Copy `.env.example`; never commit actual credentials.

## First administrator

Register the intended admin account through the client. Then promote that exact email in a trusted MongoDB shell session:

```javascript
db.users.updateOne(
  { email: "admin@example.com" },
  { $set: { role: "admin", sellerStatus: "none", isBanned: false } }
)
```

Use a real admin email in your private deployment setup. No password or admin account is seeded by this project.

## Stripe webhook

Configure Stripe to send `checkout.session.completed`, `checkout.session.async_payment_succeeded`, and `checkout.session.async_payment_failed` to `/api/payments/webhook`. The route consumes the raw request body before JSON parsing and checks the Stripe signature, order amount, currency, and payment state before marking an order paid.

## MongoDB collections

The API uses `users`, `categories`, `listings`, `orders`, `payments`, `reviews`, `sellerApplications`, and `notifications`. Support messages use `contactMessages`.

## Checks

```bash
pnpm exec tsc --noEmit
pnpm build
```

For a quick local check after both services are running, request `GET /health`. Checkout, webhook delivery, and Gemini behavior require provider credentials and a reachable MongoDB instance.

## Deployment

Live URL: not deployed yet. Deploy the client and API separately, provision MongoDB and Stripe, add the production environment values to both hosts, set CORS and Better Auth URLs to the deployed origins, and configure the Stripe webhook. Gemini requires `GEMINI_API_KEY`; the assistant remains available with rule-based intent parsing when it is omitted.
