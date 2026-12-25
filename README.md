# camx-backend

## Transactional checkout and cancellation

Checkout requires MongoDB replica-set/sharded transaction support. Stock changes, availability flags, and order persistence commit together; failures abort together. There is no standalone-server fallback that performs partial writes.

Both checkout routes require an `Idempotency-Key` header (8–128 letters/digits/underscores/hyphens). Guest requests additionally require a random `X-Checkout-Session` header (16–128 characters), kept across retries. Logged-in requests are scoped to the user and checkout channel. Reusing a key with different order details returns 409; identical retries return the original order. Guest-supplied emails do not establish order ownership. The frontend persists attempt metadata in sessionStorage and its guest session in localStorage.

A unique partial index on `(idempotencyScope, idempotencyKey)` enforces concurrent uniqueness. Existing unscoped records remain unchanged; the old nonunique single-key index need not be dropped. Environments with autoIndex disabled must create the compound unique index before using checkout.

Admin `PUT /api/orders/:orderId` with status `cancelled` cancels unpaid/unfulfilled orders and restores inventory once in a transaction. Missing products abort the entire cancellation for reconciliation. Paid or fulfilled orders require a refund/return workflow and are rejected. Cancelled orders cannot be reopened by ordinary status updates. Cancellation records the actor and time. Bank rejection marks payment Failed; admins may then cancel the order to release its stock.

Run unit tests with `npm test`. To run real transaction/concurrency tests, set `CAMX_INTEGRATION=1` and run `node --test tests/transactions.integration.test.js` from the backend directory. This uses MONGO_URI to create a uniquely named disposable `camx_tx_test_*` database, verifies concurrent checkout/cancellation and failure recovery, then deletes only that generated database. The DB account requires privileges for that test database. No production orders/products are used.

## Bank Transfer verification

Copy variable names from `.env.example`. Bank Transfer checkout stays unavailable until `BANK_NAME`, `BANK_ACCOUNT_NAME`, `BANK_ACCOUNT_NUMBER` and `BANK_BRANCH` are configured with the real receiving account. Do not use placeholder numbers. Restart the backend after changing configuration.

- `GET /api/orders/bank-transfer/config` returns availability and public receiving account details.
- `POST /api/orders/checkout` accepts `BANK_TRANSFER` with `paymentDetails.transferReference`, `transferDate` (YYYY-MM-DD), and `transferredAmount` (positive numeric LKR amount, at most two decimals). Amount must match the server order total. Optional `proofName` is metadata only; no file is uploaded.
- `PATCH /api/orders/:orderId/bank-transfer/verify` is admin-only. Send `decision` (Approved or Rejected) and a verification `reason`. Approval additionally requires `verifiedAmount` independently checked on the bank statement. The conditional update stores the decision and audit entry together; repeats, mismatched amounts and cancelled orders return 409.
- A unique partial index on `bankTransfer.transferReference` protects duplicate submissions. Ensure this index exists before enabling transfers in an environment with automatic index creation disabled. No existing orders are migrated by this change; legacy transfers without details require separate reconciliation.
- Rejected transfers remain unpaid. Stock release/cancellation is addressed separately in the inventory stage.

This backend runs on port `5000` by default and serves the CAMX product, order, and authentication APIs.

## Local setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create a `.env` file with:
   ```env
   MONGO_URI=<your-mongodb-connection-string>
   SECRET_KEY=<your-jwt-secret>
   PORT=5000
   ```
3. Start the server:
   ```bash
   npm start
   ```

## API base URL

`http://localhost:5000`


A Node.js/MongoDB backend for the CAMX e-commerce application. It provides product management, user auth, order checkout, admin analytics, and order exports.

## Run

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create a `.env` file with:
   ```env
   MONGO_URI=<your-mongodb-connection-string>
   SECRET_KEY=<your-jwt-secret>
   ```
3. Start the server:
   ```bash
   npm start
   ```

## Core routes

- `POST /api/users` — create user
- `POST /api/users/login` — login and receive JWT
- `GET /api/products` — list available products
- `POST /api/products` — create product (admin only)
- `GET /api/products/:productId` — get product details
- `PUT /api/products/:productId` — update product (admin only)
- `DELETE /api/products/:productId` — delete product (admin only)
- `POST /api/orders/checkout` — place an order
- `GET /api/orders` — list orders (admin sees all, customers see own orders)
- `GET /api/orders/:orderId` — get order details
- `GET /api/orders/analytics/sales` — sales analytics (admin only)
- `GET /api/orders/download` — download orders CSV (admin only)


### Order totals and collected revenue
Prices, POS discounts (0–100%, up to two decimal places) and delivery are computed on the server in integer cents. POS receipts use saved order totals. POST `/api/orders/quote` previews current stock, prices and configured delivery; checkout `expectedTotal` rejects a changed quote without deducting inventory. Client shipping and absolute discount claims have no effect. Configure delivery via `SHIPPING_FLAT_RATE`, optional `SHIPPING_DISTRICT_RATES` JSON and `SHIPPING_FREE_THRESHOLD`. Unset rates preserve free delivery; baskets consisting entirely of free-delivery products remain free.

COD stays pending until an admin records the full collected amount and a note through PATCH `/api/orders/:orderId/payment/collect`. Collection records actor/time and cannot repeat. Setting paid/completed status requires a paid payment. Analytics revenue and best sellers include only paid, non-cancelled orders, with product revenue allocated after discounts. Monthly and daily revenue use settlement time in Asia/Colombo; legacy paid orders without `paidAt` fall back to creation time. Existing historical totals are not rewritten.

### Catalogue, list pages and reviews
Products, orders and admin users support `paginated=true&page=1&limit=100`, returning the relevant array plus `page`, `limit`, `total`, and `totalPages`. Existing array responses remain compatible when this flag is omitted. Product/order/user sort includes `_id` for stable equal-time ordering. Order counts and results are scoped to the authenticated customer; admin-only users remain protected.

Current frontend search/filter screens fetch every API page through a shared collection helper. This fixes missing records beyond the first 24 products / 20 orders/users and keeps existing filters consistent. These screens still filter in memory: very large catalogues should move to server-filtered views rather than loading every page. A later-page request failure rejects the complete fetch instead of displaying an incomplete subset as complete.

Specification `featureData` supports safe HTML tables and structured JSON features. Both product creation and update use the same sanitizer; executable tags, event handlers and unsafe URLs are removed. HTML stripped from historical records cannot be reconstructed and must be re-imported. Review requests include optional authentication, verified purchase requires a paid non-cancelled order, and votes update from successful server responses.

Stage 5 validation: 43 backend tests passed (integration skipped in the default run), 12 isolated MongoDB integration tests passed, 8 frontend tests passed, lint clean and production build passed. Local paginated products/orders/users APIs and products/orders pages returned HTTP 200.

## Authentication and deployment
`npm start` runs Node; `npm run dev` runs nodemon. Startup validates MONGO_URI/SECRET_KEY/PORT and connects MongoDB before listening. Production requires a strong SECRET_KEY (32+ characters) and explicit CORS_ALLOWED_ORIGINS. `TRUST_PROXY_HOPS` defaults to 0; set it to the verified reverse proxy hop count, never an arbitrary trust-all value. `/health/live` checks the process; `/health/ready` performs a database ping and returns 503 when unavailable.

Authenticated requests require an active database account and use its current role/block status. Database failure returns 503. Password resets generate cryptographic six-digit OTPs, store keyed hashes, enforce ten-minute expiry independently of TTL cleanup, and cap attempts at five per issuance. OTP consumption and password/token-version update commit in one transaction. Existing sessions expire after reset; older plaintext reset codes must be reissued. Email sending requires EMAIL/GMAIL_APP_PASSWORD. Actual email delivery and production proxy/deployment have not been tested.

GitHub workflows run tests; frontend additionally runs lint/build. Integration tests remain opt-in and use a disposable database. Before enabling bank transfer, supply real bank settings. Configure delivery prices separately; paid refunds/returns and large-catalogue server-side filtering remain follow-up work.

### Security audit checkpoint (11 October 2026)
Updated Next.js to locked 16.4.0, Axios and affected transitive packages, and Nodemailer to 10.x; nodemon now belongs to development dependencies. `npm audit --omit=dev`: backend 0 findings; frontend 5 moderate findings in typography/selector-parser and Mammoth/argparse/sprintf-js chains, with 0 high/critical. Full development audits additionally report braces-related tooling findings (backend nodemon, frontend ESLint). Automatic force fixes propose incompatible downgrades and were not applied. Production release should evaluate removal/replacement or compatible upstream patches for remaining import/parser tooling.
