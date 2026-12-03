# Ahaar Chef Backend

Node.js + Express + SQLite. Covers the same processes a tiffin service like Yummy Tiffins runs (phone login, delivery areas, plans, build-your-own-meal, daily menu, wallet, subscriptions, cancel with refund), plus a multi-date cart and cash on delivery.

## Run it

```bash
npm install
cp .env.example .env      # keep NODE_ENV=development for local work
npm start                 # http://localhost:4000
npm test                  # 31-step end-to-end check (temporary in-memory database)
```

The first start creates `ahaar.db` and loads placeholder dishes, plans, delivery pincodes and subscription discounts (`src/seed.js`). Replace them with Ahaar Chef's real menu and prices. Databases made by the first version are upgraded automatically (new `batch_id` column, new `daily_menu` table).

In development the OTP is printed in the console and returned as `devOtp`. Log in with `ADMIN_PHONE` to get admin access.

## Dev mode vs production

Only `NODE_ENV=development` turns on shortcuts (OTP in the reply, mock payments, fallback JWT secret). **Any other value, or no value, is production**, and the server refuses to start until all of these are set:

- `JWT_SECRET` (32+ random characters) and `ADMIN_PHONE` (the owner's real number, not 9999999999)
- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`
- `CORS_ORIGIN` set to your website address (not `*`)
- an OTP sender connected in `src/sms.js` (then make `isConfigured()` return `true`)

## Plans and prices (seed profile)

By default the first start loads the thalis and meal plans from the Ahaar Chef website (Maharaja, Classic, Protein, Jain, Light Bite; Weekly 5 meals, Fortnight 10 meals at 5% off, Monthly 20 meals at 10% off, Monday to Friday). Change them in `src/seed.js`. `SEED_PROFILE=demo` loads the Yummy-style placeholder plans instead (`npm test` uses these). To reload after editing, stop the server, delete `ahaar.db` and start again.

Meal plans accept `"weekdaysOnly": true` to deliver Monday to Friday only (the website sends this).

## Extras and skipping a day

- **Extras (add-ons):** customers can add paid extras to a meal (extra phulka, sweet, raita...). Send `addons: [{addonId, qty}]` with an order, or add extras to one day of a meal plan with `POST /api/subscriptions/:id/extras` (paid from the wallet, removable until the cutoff). List them with `GET /api/addons`. Edit names and prices in the admin page (Extras tab) or with `/api/admin/addons`. Extras show in the kitchen sheet and on the delivery list. They are refunded when the order, the day or the plan is cancelled or skipped.
- **Skipping a day:** a plan customer skips a day with `POST /api/subscriptions/:id/skip` `{ "dates": ["2026-12-01"] }`, at least `SKIP_CUTOFF_HOURS` before delivery (default 12). The plan is extended by one meal, so nothing is lost. After the deadline the meal is prepared and cannot be skipped. Each delivery in `GET /api/subscriptions` shows `canSkip` and `skipBy`; `GET /api/rules` gives the notice hours for the website.
- **Plan preview and summary:** `POST /api/subscriptions/quote` returns every delivery date, the price and the skip rule before the customer pays. `GET /api/subscriptions` returns a `summary` (meals bought, received, skipped, still to come, start and end date) and `cancelRefund` (what the wallet gets if the whole plan is cancelled now).
- Customers manage all this on `my-orders.html` (website folder): wallet, skip a day, add or remove extras, cancel or pay for orders.

## What it does

| Process | Endpoints |
|---|---|
| Login with phone OTP | `POST /api/auth/request-otp`, `POST /api/auth/verify-otp`, `GET/PATCH /api/me` |
| Addresses (delivery area enforced) | `GET/POST /api/addresses`, `DELETE /api/addresses/:id` |
| Menu, plans, filters | `GET /api/dishes?jain=1&noOnionGarlic=1&category=`, `GET /api/plans`, `GET /api/subscription-options` |
| Daily menu | `GET /api/menu?from=&to=` (default: next 30 days) |
| Build-your-own-meal | `POST /api/meals/calculate` (live price and nutrition; pass `date` and `slot` to enforce that day's menu) |
| "Do we deliver to you?" | `GET /api/delivery/check?pincode=`, `GET /api/delivery/zones` |
| Single orders | `POST /api/orders/quote`, `POST /api/orders`, `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel` |
| Multi-date cart | `POST /api/orders/batch/quote`, `POST /api/orders/batch` (1 to 31 meals, one payment) |
| Subscriptions (3, 7, 14, 30 meals, 0/5/7/10% off) | `POST /api/subscriptions`, `GET /api/subscriptions`, `POST /api/subscriptions/:id/skip`, `/pause`, `/cancel`, `/renew` |
| Wallet | `GET /api/wallet`; top-up through payments |
| Online payment (Razorpay) | `POST /api/payments/create` (`targetType`: order, batch, subscription, wallet), `POST /api/payments/verify`, `POST /api/payments/webhook` |
| Admin kitchen | `GET /api/admin/production?date=`, `GET /api/admin/routes?date=` (shows cash to collect) |
| Admin status updates | `PATCH /api/admin/orders/:id/status`, `PATCH /api/admin/deliveries/:id/status`, `POST /api/admin/status-bulk` |
| Admin management | `PUT /api/admin/menu/:date` (body `{slot, dishIds}`), `POST/PATCH /api/admin/dishes`, `PUT /api/admin/zones/:pincode`, `POST /api/admin/wallet/credit`, `GET /api/admin/summary` |

Every protected call needs the header `Authorization: Bearer <token>`.

## Rules built in

- Orders, skips and cancellations close `CUTOFF_HOURS` (default 12) before the slot (lunch 12:30, dinner 19:30, IST). This is your own rule; change it to match the kitchen.
- Payment methods: `wallet`, `online` (Razorpay), `cod` (single orders and carts only, up to `COD_MAX`, default 1000). A cash order counts as paid when the admin marks it delivered. Subscriptions and wallet top-ups cannot be cash.
- Cancelling gives the money back to the wallet. A cancelled cash order needs no refund.
- Single orders show the full price including delivery before checkout; free delivery above `FREE_DELIVERY_ABOVE`. Each date in a cart pays its own delivery. Subscriptions always have free delivery.
- Skipping or pausing a subscription extends it by the same number of meals.
- Sundays are skipped by default (`skipSunday: false` to include them).
- Daily menu: once the admin uploads a menu for a date and slot, custom meals can only use those dishes. With no menu uploaded, any available dish is allowed. Plans (combos) are not tied to the daily menu.
- A cart is all-or-nothing: if one meal is invalid, nothing is booked or charged.
- Money is never lost or revived: a payment that arrives after the order, cart or subscription was cancelled (or its booking window closed) is credited to the wallet and the order stays cancelled. Paying twice, or webhook plus verify, only counts once.
- OTP requests are limited per IP (`OTP_IP_LIMIT`, default 20 an hour); one OTP per number every 30 seconds.

## Razorpay webhook (needed so paid orders are confirmed even if the browser closes)

Razorpay dashboard > Settings > Webhooks > add `https://YOUR-API/api/payments/webhook`, tick `payment.captured` and `order.paid`, and use the same secret as `RAZORPAY_WEBHOOK_SECRET`.

## Try it with curl

```bash
curl -X POST localhost:4000/api/auth/request-otp -H 'Content-Type: application/json' -d '{"phone":"9876543210"}'
curl -X POST localhost:4000/api/auth/verify-otp  -H 'Content-Type: application/json' -d '{"phone":"9876543210","code":"<devOtp>"}'
curl localhost:4000/api/delivery/check?pincode=400053
```

## Before going live

1. Connect your SMS or WhatsApp sender in `src/sms.js`.
2. Fill the production settings listed above and add the Razorpay webhook.
3. Check the seeded pincodes, prices and nutrition values.
4. Put the API behind HTTPS; set `TRUST_PROXY=1` if it sits behind nginx or a load balancer.

## Next to build

WhatsApp notifications, meal ratings, referral and coupon codes, delivery complaints with automatic compensation, corporate plans with GST invoices, and moving from SQLite to PostgreSQL when traffic grows.


## Skip allowance and fee

Plan customers can skip a day (`POST /api/subscriptions/:id/skip` or `/pause`); the plan is extended by one meal per skipped day.

- Free: `SKIP_FREE_PER_WEEK` (default 2, Monday to Sunday) and `SKIP_FREE_PER_MONTH` (default 5), counted per customer and meal slot by the skipped delivery date, so renewing a plan does not reset them.
- A skip over either limit is allowed but costs `SKIP_EXTRA_FEE` (default 50) from the wallet. If the wallet cannot cover it the whole request is refused (402) and nothing changes. `SKIP_EXTRA_FEE=0` only flags extra skips.
- Every skip is stored in `skip_log` (who, which day, when, skip number that week/month, reason, fee).
- `GET /api/subscriptions/:id` now has `skipPolicy` and, per day, `skipFee`, `skipIsFree`, `skipWeekUsed`, `skipMonthUsed`. `GET /api/rules` lists the three numbers.
- Admin: `GET /api/admin/skips?from=&to=&over=1`, `POST /api/admin/skips/:id/waive`, `POST /api/admin/skips/:id/charge`. `GET /api/admin/summary` also returns `skippedToday` and `skipFees`.
- Skips made before this update are not in the log, so they do not count towards the allowance.


## Admin: customers, orders, cancel and refund

All under `/api/admin/...` (admin login only).

- `GET /customers?q=` finds customers by phone or name (wallet, orders, active plans, skips this month). `GET /customers/:id` gives everything about one customer: wallet and recent wallet activity, addresses, orders, meal plans, skip counts and the activity log.
- `GET /orders?from=&to=&status=&payment=&q=` lists every order by delivery day. `q` matches phone, name or `#order number`.
- `POST /orders/:id/cancel {reason, refund}` cancels any order that is not delivered yet, whatever the cutoff. A paid order is refunded to the wallet unless `refund` is `false`.
- `POST /subscriptions/:id/cancel {reason, refund}` cancels a meal plan; the meals still to come are refunded to the wallet unless `refund` is `false`.
- `POST /customers/:id/wallet {amount, reason}` adds money (positive) or takes money off (negative, never below zero), up to 20,000 at a time.
- Every one of these needs a `reason` (3 to 200 characters) and is written to the `admin_actions` table, shown as the activity log on the customer's page.
