# CAMX Backend

Express 5 + MongoDB API for CAMX e-commerce, including customers, products, orders, reviews, analytics, categories, contact enquiries and payment integration.

## Tech stack

Node.js, Express 5, Mongoose, cookie sessions, Helmet, rate limiting, Nodemailer and MongoDB (replica set).

## Setup

```bash
npm install
cp .env.example .env      # development needs no database address
npm run db:local          # local MongoDB replica set (or: docker compose up -d)
npm run db:seed           # invented sample data
npm run dev
```

`npm run dev` and `npm test` refuse every remote database. Production runs `npm start` with `NODE_ENV=production`. See [docs/DATABASE.md](docs/DATABASE.md) for environments, migrations, backup and restore.

The API base URL for local development is typically `http://localhost:5000/api`.

## Main route groups

| Route prefix | Description |
| --- | --- |
| `/api/users` | Register, login, profile, password reset and admin accounts |
| `/api/products` | Product catalogue and administration |
| `/api/orders` | Cart/checkout and order management |
| `/api/reviews` | Product reviews |
| `/api/analytics` | Analytics |
| `/api/contacts` | Contact enquiries |
| `/api/categories` | Categories |
| `/api/payments` | PayHere, payment ledger and refunds |
| `/api/content` | Page content, drafts and previews |
| `/api/quotes` | Quotations |
| `/api/support` | Tickets, warranty claims and returns |
| `/api/inventory`, `/api/purchasing`, `/api/pos` | Stock, purchase orders and tills |
| `/api/emails` | Email queue and templates |
| `/api/settings` | Shop and business settings |
| `/api/builder` | PC builder and its compatibility checks (`utils/pcRules.js`) |

See the route files under `routes/` for exact methods, permission guards and request shapes.

## Environment configuration

`.env.example` explains every variable. `npm run check:env` lists what a server still needs, without printing any value. `npm run check:mail` signs in to the mail server and sends nothing. Never commit real credentials. Only enable payment providers and gateways after verifying current business requirements and provider credentials.

## Transactional checkout and cancellation

Checkout requires MongoDB replica-set/sharded transaction support. Stock changes, availability flags, and order persistence commit together; failures abort together. There is no standalone-server fallback that performs partial writes.

Both checkout routes require an `Idempotency-Key` header (8–128 letters/digits/underscores/hyphens). Guest requests additionally require a random `X-Checkout-Session` header (16–128 characters), kept across retries. Logged-in requests are scoped to the user and checkout channel. Reusing a key with different order details returns 409; identical retries return the original order. Guest-supplied emails do not establish order ownership. The frontend persists attempt metadata in sessionStorage and its guest session in localStorage.

A unique partial index on `(idempotencyScope, idempotencyKey)` enforces concurrent uniqueness. Existing unscoped records remain unchanged; the old nonunique single-key index need not be dropped. Environments with autoIndex disabled must create the compound unique index before using checkout.

Admin `PUT /api/orders/:orderId` with status `cancelled` cancels unpaid/unfulfilled orders and restores inventory once in a transaction. Missing products abort the entire cancellation for reconciliation. Paid orders are refunded instead. Cancelled orders cannot be reopened by ordinary status updates. Cancellation records the actor and time. Bank rejection marks payment Failed; admins may then cancel the order to release its stock.

## Tests

The tests need a local MongoDB replica set and stop immediately when `TEST_MONGO_URI` is missing, remote or not a test database. Each test file uses its own database.

```bash
npm run db:local          # in another terminal
npm test                  # or: npm test auth
```

Feature status, deployment and rollback are described in the frontend repository under `docs/`.

## Bank Transfer verification

Copy variable names from `.env.example`. Bank Transfer checkout stays unavailable until `BANK_NAME`, `BANK_ACCOUNT_NAME`, `BANK_ACCOUNT_NUMBER` and `BANK_BRANCH` are configured with the real receiving account. Do not use placeholder numbers. Restart the backend after changing configuration.

- `GET /api/orders/bank-transfer/config` returns availability and public receiving account details.
- `POST /api/orders/checkout` accepts `BANK_TRANSFER` with `paymentDetails.transferReference`, `transferDate` (YYYY-MM-DD), and `transferredAmount` (positive numeric LKR amount, at most two decimals). Amount must match the server order total. Optional `proofName` is metadata only; no file is uploaded.
- `PATCH /api/orders/:orderId/bank-transfer/verify` is admin-only. Send `decision` (Approved or Rejected) and a verification `reason`. Approval additionally requires `verifiedAmount` independently checked on the bank statement. The conditional update stores the decision and audit entry together; repeats, mismatched amounts and cancelled orders return 409.
- A unique partial index on `bankTransfer.transferReference` protects duplicate submissions. Ensure this index exists before enabling transfers in an environment with automatic index creation disabled. No existing orders are migrated by this change; legacy transfers without details require separate reconciliation.
- Rejected transfers remain unpaid. Stock release/cancellation is addressed separately in the inventory stage.

### Order totals and collected revenue
Prices, POS discounts (0–100%, up to two decimal places) and delivery are computed on the server in integer cents. POS receipts use saved order totals. POST `/api/orders/quote` previews current stock, prices and configured delivery; checkout `expectedTotal` rejects a changed quote without deducting inventory. Client shipping and absolute discount claims have no effect. Configure delivery via `SHIPPING_FLAT_RATE`, optional `SHIPPING_DISTRICT_RATES` JSON and `SHIPPING_FREE_THRESHOLD`. Unset rates preserve free delivery; baskets consisting entirely of free-delivery products remain free.

COD stays pending until an admin records the full collected amount and a note through PATCH `/api/orders/:orderId/payment/collect`. Collection records actor/time and cannot repeat. Setting paid/completed status requires a paid payment. Analytics revenue and best sellers include only paid, non-cancelled orders, with product revenue allocated after discounts. Monthly and daily revenue use settlement time in Asia/Colombo; legacy paid orders without `paidAt` fall back to creation time. Existing historical totals are not rewritten.

### Catalogue, list pages and reviews
Products, orders and admin users support `paginated=true&page=1&limit=100`, returning the relevant array plus `page`, `limit`, `total`, and `totalPages`. Existing array responses remain compatible when this flag is omitted. Product/order/user sort includes `_id` for stable equal-time ordering. Order counts and results are scoped to the authenticated customer; admin-only users remain protected.

Current frontend search/filter screens fetch every API page through a shared collection helper. This fixes missing records beyond the first 24 products / 20 orders/users and keeps existing filters consistent. These screens still filter in memory: very large catalogues should move to server-filtered views rather than loading every page. A later-page request failure rejects the complete fetch instead of displaying an incomplete subset as complete.

Specification `featureData` supports safe HTML tables and structured JSON features. Both product creation and update use the same sanitizer; executable tags, event handlers and unsafe URLs are removed. HTML stripped from historical records cannot be reconstructed and must be re-imported. Review requests include optional authentication, verified purchase requires a paid non-cancelled order, and votes update from successful server responses.

## Authentication and deployment
`npm start` runs Node; `npm run dev` restarts on changes (node --watch). Startup validates MONGO_URI/SECRET_KEY/PORT and connects MongoDB before listening. Production requires a strong SECRET_KEY (32+ characters) and explicit CORS_ALLOWED_ORIGINS. `TRUST_PROXY_HOPS` defaults to 0; set it to the verified reverse proxy hop count, never an arbitrary trust-all value. `/health/live` checks the process; `/health/ready` performs a database ping and returns 503 when unavailable.

**Sessions.** Signing in sets an `HttpOnly` cookie with a random secret; the database keeps only its hash. Every change also needs the `X-XSRF-TOKEN` header with the value of the readable `XSRF-TOKEN` cookie. Secrets rotate, and reuse of an old one ends the session. Roles and blocks are read from the database on every request. Password changes, resets and blocks end other sessions at once.

**Staff.** Roles are listed in `config/permissions.js`. In production staff must use two-step sign-in, and sensitive changes ask for the password again after 15 minutes. Google sign-in only ever creates or opens customer accounts.

**Branches.** `Product.stock` is the total of all locations. Only what is away from the main store is recorded in `stockElsewhere`, so older data needs no change. Use `utils/stock.js` for every stock change; it keeps both figures and the movement history together.

**Email.** Messages are stored in the database first and sent by a worker, so a restart loses nothing. Failed messages are retried and can be sent again from the admin pages. In development they are written to `.mail/` instead of being sent.

**Logs.** In production every log line is one JSON object, with secrets removed. `ERROR_WEBHOOK_URL` can receive error alerts.

GitHub workflows run the tests against a temporary MongoDB; the frontend also runs lint and build.

## Related repositories

- [CAMX frontend](https://github.com/Kelumsameera/camxfrontend)
- [CAMX earlier frontend](https://github.com/Kelumsameera/camx_frontend)
- [CAMX web experience](https://github.com/Kelumsameera/camx-lk)

The frontend repositories overlap in purpose but are not identical. Verify which deployment uses which repository before archiving or consolidating them.
