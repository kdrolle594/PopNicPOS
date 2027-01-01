# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Install dependencies
npm install

# Run frontend only (Vite dev server on port 5173)
npm run dev

# Run backend only (Express on port 3000)
npm run server

# Run both frontend and backend concurrently
npm start

# Seed the database
npm run seed

# Add option groups, specialty pizzas and attachments without resetting data
npm run seed:options

# Apply database/schema.sql and one-time data steps (idempotent)
node server/migrate.js

# Integration tests against a disposable Postgres that has schema + seed
TEST_DATABASE_URL=postgres://... npm test

# Run tests (vitest, tests/)
npm test

# Build for production
npm run build

# Deploy the built frontend to GitHub Pages
npm run deploy
```

## Architecture

**Split deployment**: frontend (GitHub Pages) + backend (Vercel serverless functions).

- Frontend: Vue 3 + Vite + Tailwind CSS — `src/`
- Backend: Express 5 + node-postgres — `server/` (Vercel entry point re-exports the app from `api/index.js`; `vercel.json` rewrites `/api/*` to it. It also builds the Vite app into `dist/` and serves it with an SPA fallback, which gives preview deployments a working frontend)
- Realtime: Ably (server publishes via `server/realtime.js`; browser clients get scoped tokens from `GET /api/realtime/token`)
- Database: Supabase Postgres (connection via `DATABASE_URL`). `server/db.js` keeps a mysql2-style API on top of `pg`: `query(sql, params)` with `?` placeholders (rewritten to `$n` by `server/lib/sql.js`, which also expands `IN (?)` arrays and bulk `VALUES ?`, adds `RETURNING *` to inserts for `insertId`, and maps unique/foreign-key errors to `ER_DUP_ENTRY` / `ER_NO_REFERENCED_ROW_2`), and `getConnection()` with `beginTransaction/commit/rollback/release`. Write new SQL in Postgres syntax (`ON CONFLICT`, `TRUE`/`FALSE`, `string_agg`). An error inside a transaction aborts it, so never catch and continue inside one
- Auth: Auth0 (SPA SDK on the frontend, JWT validation on the backend)

### Frontend

There is no Vue Router. `src/App.vue` chooses one of two shells:
- **`StorefrontShell`** (`src/components/shell/`) is shown to guests, customers, and staff who pick the `customer` nav entry. It switches between `MenuBrowser`, `CheckoutPanel` and `OrderTracker` (`src/components/storefront/`) using a `storefrontView` ref (`'browse' | 'checkout' | 'orders'`). `App.vue` owns that ref and passes it down with `provide('storefrontView')`. Guests can browse and fill a cart without logging in.
- **`ConsoleShell`** is shown to staff roles. It renders the component that `VIEW_MAP[currentView]` points to, and filters the nav to the current role with `useAuthStore.allowedViews()`.

Checkout needs a login. The cart is saved to `sessionStorage` together with a "pending checkout" flag, so it survives the Auth0 redirect. After login, the auth watcher in `App.vue` reads the flag and sends the user to `'checkout'`.

Staff screens use the console kit in `src/styles/console.css` (`c-page`, `c-title`, `c-card`, `c-input`, `c-btn`, `c-tabs`, `c-table`) and token Tailwind classes (`bg-primary`, `text-ink-muted`, `bg-danger/10`). Tailwind palette literals (`bg-blue-600`, `text-gray-500`) are not used. Reusable UI components live in `src/components/ui/` (`UiButton`, `UiModal`, `UiField`, `UiToast`, `UiIcon`, etc.). Design tokens live in `src/styles/tokens.css`.

Singleton stores under `src/store/` (all managed by hand, not Pinia):
- `usePosStore.js`: reactive POS state and async methods that call the backend REST API. Base URL comes from `VITE_API_URL` (empty = same-origin proxy in dev, full URL in prod). It no longer loads data when created. The storefront calls `loadPublic()` to fetch only the menu, and `App.vue` calls `loadAll()` after the role resolves.
- `useAuthStore.js`: wraps `@auth0/auth0-vue`. `fetchRole()` calls `/api/auth/me` with the Auth0 access token, which returns `{ id, userType, name, email, role }`. The `ROLE_DEFAULT_VIEW` and `ROLE_VIEWS` constants set the landing view and allowed views for each role (customer → `storefront`). `isGuest` is true when the user is not logged in.
- `useCartStore.js`: the storefront cart, saved to `sessionStorage`. `consumePendingCheckout()` reads and clears the checkout-after-login flag.
- `useUiStore.js`: the toast queue. Components use it through `useToast()` in `src/lib/useToast.js` (`success`/`info`/`error`; error toasts stay until dismissed).

Auth0 is initialized in `src/main.js` via `createAuth0({ domain, clientId, audience })`. After login, components fetch the backend-resolved role via `useAuthStore.fetchRole()` before gating navigation.

Key views and their roles:
- **POS Terminal** — order creation with three tabs: New order ("Send unpaid" or "Take payment"), Unpaid (any cashier takes payment via `PUT /api/orders/:id/payment`), and Today's log (who entered and who was paid for each order, from `created_by_user_id` / `paid_by_user_id`; type an order number to find any day's order). Managers and admins void unpaid orders and refund paid ones from the Log and Unpaid tabs (cashier, manager, admin)
- **Kitchen Display** (`KitchenDisplay.vue`) — real-time order queue, status progression (pending → preparing → ready → completed), a driver dropdown on ready delivery orders, and an "On the road" section listing `out_for_delivery` orders. Delivery orders are completed by the driver, or by staff from "On the road" (Mark delivered / Cancel) when a delivery gets stuck (kitchen, cashier, manager, admin)
- **Storefront** (`StorefrontShell.vue` + `src/components/storefront/`) — menu browsing, item customization, cart, checkout, order tracking with a lazy-loaded Leaflet map (`DeliveryMap.vue`), and a Rewards view (`RewardsPanel.vue`, opened from the avatar) showing tier, progress and points history (guests + customer)
- **Driver Portal** (`DriverView.vue`) — Available / My route tabs; drivers (and managers/admins) add several ready deliveries to one route; the portal posts GPS to `POST /api/driver/location` every 10 s while it has stops, and the server orders stops nearest-first (`server/lib/deliveryQueue.js`), gets road times/geometry from OpenRouteService (`server/lib/routing.js`), and stores `queue_position`/`eta_at` (driver, manager, admin)
- **User Management** (`UserManagement.vue`) — admin only

### Backend

`server/app.js` builds the Express app (CORS, routes, auth policy); `server/index.js` is the local dev entry that verifies the database connection (but continues on failure) and listens on `PORT`; `api/index.js` exports the same app for Vercel. A health check is exposed at `GET /api/health`.

Routes: `/api/auth`, `/api/realtime`, `/api/menu-items`, `/api/store-status`, `/api/option-groups`, `/api/option-choices`, `/api/inventory-items`, `/api/orders`, `/api/customers`, `/api/users`, `/api/driver`.

**Auth middleware** (`server/middleware/auth.js`) exposes three pieces:
- `jwtCheck` — `express-oauth2-jwt-bearer` verifying the Auth0 JWT (audience `AUTH0_AUDIENCE`, issuer `https://AUTH0_DOMAIN/`).
- `loadUser` — after JWT verify, resolves `req.user` from the DB. Matches first by `auth_uid` = Auth0 `sub`; falls back to email match against pre-registered employees (links `auth_uid`, but only when the token's `email_verified` claim is true — unverified matches get a 403); otherwise auto-creates an `app_user` + `customer_profile` row as a customer. Email/email_verified are read from either the namespaced claims (`${AUTH0_AUDIENCE}/email`, `${AUTH0_AUDIENCE}/email_verified`) or the standard claims.
- `requireRole(...roles)` — 403 if `req.user.role` is not in the allowed list.

Route-level auth policy is set in `server/app.js` — e.g. `GET /api/menu-items` is public, mutations require manager+; `/api/orders` POST allows customers, other verbs allow all operational roles; `/api/inventory-items` requires manager+; `/api/option-groups` and `/api/option-choices` are manager+; `/api/customers` allows cashier+ (POS loyalty flow) except DELETE which is manager+, with `/me` and `/me/link` open to any authenticated user (`/me/link` itself requires a customer). `/api/driver` (location posts) allows driver, manager and admin. `GET /api/orders/drivers` is cashier+kitchen+manager+admin.

`server/routes/orders.js` is the most complex route — order creation uses a database transaction that inserts the order header, inserts line items, and deducts inventory using `menu_item_inventory` recipe links. Each menu-item line sends `choiceIds`; `server/lib/orderOptions.js` validates them against the item's attached option groups (shared rules in `shared/menuOptions.js`), prices the line (base + choice deltas, stored in `unit_price`), snapshots the choices into `customizations`, and stock for recipes and linked choices is deducted with rows locked. Cancelling restocks both.

Realtime (`server/realtime.js` + `server/routes/realtime.js`, client in `src/lib/realtime.js`). Browsers never publish; only the server does.
- `orders` channel (staff and drivers): `newOrder`, `orderPaid`, `orderStatusUpdated`, `orderDriverAssigned`, `driverRouteUpdated`, `orderAdjusted`
- `customer:{userId}` channel (that customer only): `orderStatusUpdated`, `orderDriverAssigned`, `deliveryUpdate`. `deliveryUpdate` is built only by `buildPublishes` in `server/lib/driverRoute.js`; `orderStatusUpdated` and `orderDriverAssigned` come from the emit helpers in `server/realtime.js`. None of them ever contains another customer's data
- `menu` channel: the server publishes an empty `menuChanged` after menu/option/inventory edits and when an order or cancellation moves stock across an availability threshold; clients refetch `GET /api/menu-items`.
- `GET /api/realtime/token` works for guests (subscribe-only on `menu`); customers get `menu` + their own `customer:{id}`; cashiers, managers and admins get `menu` + `orders`; kitchen staff get `orders:kitchen` and drivers `orders:drivers` (channel names in `shared/realtimeChannels.js`). Kitchen and driver copies leave out customer details those roles don't need (`server/lib/orderVisibility.js`), and `GET /api/orders` filters the same way: kitchen sees open orders only, drivers see ready deliveries plus their own stops.
- `loadUser` refuses accounts with `app_user.is_active = false` (403).
- `/api/customers/:id` PUT and DELETE only touch `user_type = 'customer'` rows; staff accounts are managed through `/api/users` (admin only). Hand-set loyalty points are logged to `audit_log` (`loyalty_points_set`).
- Customer-placed orders: at most 30 units and 2 open unpaid orders per account (`server/lib/orderLimits.js`); text fields on every order are length-capped there too.

### Data model note

`app_user` is the core identity row. `employee_profile` (joined by `user_id`) holds the `role` enum for staff (cashier, kitchen, manager, admin, driver); customers have no employee_profile row and fall back to `user_type = 'customer'` as their role. When adding a new staff role, update the `role` CHECK constraint in `database/schema.sql` (plus an `ALTER TABLE` for existing databases) and the `ROLE_*` maps in `useAuthStore.js`. Emails, inventory names and option group/choice names are `citext` (case-insensitive, like the old MySQL collation). Order numbers come from `customer_order_number_seq`. Every table has row level security on with no policies and no grants for `anon`/`authenticated`, so Supabase's REST API can't reach them; only the server's direct login can.

Menu options: `option_group` / `option_choice` / `menu_item_option_group` hold item options. A choice is available when switched on and its linked stock covers `inventory_qty`; an item is `soldOut` when switched off, short on a recipe ingredient, or a required group has no available choice (`server/lib/availability.js`).

Loyalty: rules live in `shared/loyalty.js` (1 point per $10, tiers at 250/500/1000). Pizza toppings are paid add-ons (`TOPPING_PRICES` in `server/seedOptions.js`; migration 11 priced existing ones once, tracked in `app_data_migration`). Customer-placed orders store `points_earned` at creation and `server/lib/loyalty.js` credits them to `customer_profile` once, when the order moves to `completed` (`points_credited` guards against double credit). POS orders keep their own bookkeeping through `PUT /api/customers/:id`.

Counter and online accounts: a cashier's **Add Customer** (`POST /api/customers`) makes an `app_user` whose `auth_uid` is a placeholder starting `local_` (`server/lib/accountLink.js`). `GET /api/customers` returns `online: false` for these. They join an online login in one of two ways. **Email**: in `loadUser` step 2b, a sign-in whose *verified* email matches a counter row takes over that row (compare-and-set on the old placeholder, logged to `audit_log` as `loyalty_account_linked`); an unverified match gets 403 `VERIFY_EMAIL_TO_LINK`. **Link code**: for phone-only customers, `POST /api/customers/:id/link-code` (cashier+) makes an 8-character code (`ABCD-2345`, no 0/O/1/I/L), valid 7 days, single use, and a new one cancels the old; only its SHA-256 is stored in `customer_link_code`. The signed-in customer enters it on the Rewards screen (`POST /api/customers/me/link`): points, spend and order count add together (tier follows the new total), the counter account's orders move over, its phone/email fill blanks, and the counter row is deleted. Wrong codes are counted in `customer_link_attempt`: 5 per account or 20 per IP in an hour pause redeeming (429). Migration: `database/migrations/2027-01-01-loyalty-account-links.sql`.

Delivery fee: `shared/deliveryFee.js` charges $2.00 + $1.20 per km, at least $4.00. `server/lib/deliveryPricing.js` measures driving km from the restaurant with OpenRouteService (straight line if it fails). `POST /api/orders/delivery-quote` previews it at checkout, and order creation prices it again, stores `delivery_fee`/`delivery_km` and adds the fee to `total`. Points are earned on the food only.

Menu hours: `shared/menuHours.js` limits the Breakfast category to 6–11 AM restaurant time (Bahamas, `America/Nassau`). The server rejects out-of-hours items using `RESTAURANT_TZ`; the storefront and POS show them as unavailable.

Online ordering hours: `shared/storeHours.js` opens online ordering Monday to Saturday, 6 AM to midnight, and closes it all of Sunday. `POST /api/orders` rejects customer orders outside those hours with 409 `ONLINE_ORDERING_CLOSED`; staff (POS) orders are not limited. The storefront shows a closed notice and disables Place order.

Store switches: the one-row `store_setting` table holds `online_ordering_enabled` and `breakfast_enabled`, read by `server/lib/storeSettings.js` (a missing table reads as both on). `GET /api/store-status` is public; `PUT` is manager/admin and publishes `menuChanged`. Managers and admins flip them in the Store switches card on the Dashboard (`StoreControls.vue`). Online ordering off closes the storefront at any hour; breakfast off hides breakfast online and blocks it on the POS and server even inside 6–11 AM.

Voids and refunds: managers and admins use `POST /api/orders/:id/adjustments` (`{ kind, reason, all | lines: [{ orderItemId, quantity }], refundDeliveryFee, restock, refundMethod }`). Rules and amounts live in `shared/orderAdjustments.js` (`planAdjustment`), shared with the POS sheet (`OrderAdjustSheet.vue`). A **void** is for an unpaid order: it adds to `order_item.voided_quantity` and lowers `customer_order.total`; voiding everything left cancels the order (and drops the delivery fee). A **refund** is for a paid order: it adds to `order_item.refunded_quantity` and `customer_order.refunded_total` (total stays what was paid); refunding everything left (and the fee) cancels the order unless it was already completed. Paid orders can't be cancelled through `PUT /:id/status` (409); they are refunded instead. Every adjustment is stored in `order_adjustment` / `order_adjustment_item` with the reason and who did it, and copied to `audit_log`. Stock goes back only when `restock` is true (the sheet ticks it for pending orders). Online customer orders earn points only on the food left (`server/lib/orderAdjust.js` `adjustLoyalty`); points already credited are taken back, never below 0, and `total_spent` drops by the amount. POS orders aren't linked to the loyalty customer, so their points are fixed by hand in Loyalty. Reports use `netTotal` (total minus refunds) and `netQuantity`. The server publishes `orderAdjusted` (the full staff order) on the `orders` channel. `GET /api/orders` reads a missing `order_adjustment` table as no adjustments, so the app keeps working until the migration runs.

Delivery status flow: `ready` → `out_for_delivery` (only via `PUT /api/orders/:id/driver`) → `completed`; staff can also move `out_for_delivery` → `cancelled`. Status permission rules live in `server/lib/orderRules.js`. `driver_location` holds one row per driver with a non-empty route and is deleted when the route empties. Every route-changing transaction (claim, release, status change, `POST /api/driver/location`) first calls `lockDriver` (`server/lib/driverRoute.js`), so the lock order is always `app_user` (the driver's row, which always exists) → `driver_location` → `customer_order`.

### Environment Variables

| Variable | Used by | Purpose |
|---|---|---|
| `DATABASE_URL` | server | Supabase Postgres connection string (transaction pooler, port 6543 — suits Vercel serverless) |
| `DATABASE_CA` | server | Supabase CA cert (PEM or base64 PEM). Without it, TLS verification is disabled (warning is logged) |
| `ABLY_API_KEY` | server | Ably realtime publishing + token issuing (realtime is silently disabled without it) |
| `ORS_API_KEY` | server | OpenRouteService key for road routes and ETAs (without it, straight-line ETAs and no route line) |
| `RESTAURANT_LAT` / `RESTAURANT_LNG` | server | Restaurant location for delivery fees (without it every delivery is charged the $4.00 minimum) |
| `RESTAURANT_TZ` | server | IANA time zone for menu and online ordering hours (default `America/Nassau`) |
| `PORT` | server | HTTP port (default 3000, local dev only) |
| `FRONTEND_URL` | server | CORS allowlist in production |
| `AUTH0_DOMAIN` | server | Auth0 tenant domain (issuer) |
| `AUTH0_AUDIENCE` | server | Auth0 API identifier for JWT audience check |
| `VITE_API_URL` | frontend build | Backend base URL (empty = proxy) |
| `VITE_RESTAURANT_TZ` | frontend build | Same zone as `RESTAURANT_TZ` for showing menu and online ordering hours (default `America/Nassau`) |
| `VITE_BASE_PATH` | frontend build | GitHub Pages base path |
| `VITE_AUTH0_DOMAIN` | frontend build | Auth0 tenant for SPA SDK |
| `VITE_AUTH0_CLIENT_ID` | frontend build | Auth0 SPA client ID |
| `VITE_AUTH0_AUDIENCE` | frontend build | Must match backend `AUTH0_AUDIENCE` |

In development the Vite dev server proxies `/api` → `http://localhost:3000`, so `VITE_API_URL` should be left empty locally.
