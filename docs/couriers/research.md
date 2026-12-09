# Bangladeshi courier APIs — research notes (9 Dec 2026)

Scope: what Muktagacha needs to book, track and reconcile parcels nationwide
through **Steadfast**, **Pathao Courier** and **RedX**.

Legend: **[V]** verified by a live HTTP call from our server on 9 Dec 2026 ·
**[D]** stated in documentation (source listed) but not exercised live ·
**[?]** unknown / unconfirmed — treat with care.

None of the three couriers publishes an official, public, versioned API
reference site that we could fetch from our server (redx.com.bd is behind a
Cloudflare block for our IP; Steadfast's own docs are a Postman collection
behind merchant login, mirrored publicly). Sources used are listed per
section; where two independent sources agree the fact is treated as solid.

---

## 1. Steadfast Courier (Packzy)

| | |
|---|---|
| Base URL | `https://portal.packzy.com/api/v1` [V] |
| Auth | Headers `Api-Key: <key>` and `Secret-Key: <secret>` + `Content-Type: application/json` on every request [D, V — wrong keys return `401 {"status":401,"message":"Unauthorized Access (invalid API credentials)","attempts_left":9}`] |
| Sandbox | **None documented.** Every call with real keys is live. [?] |
| Where keys come from | Steadfast merchant panel (steadfast.com.bd) → API settings, or ask Steadfast support. [D] |

**Note on brute-force lockout [V]:** a bad-credential response includes
`attempts_left`. Repeated wrong keys will lock the API — our "Test
connection" button makes exactly one call per click.

### Endpoints [D]
| Method | Path | Use |
|---|---|---|
| POST | `/create_order` | book one parcel |
| POST | `/create_order/bulk-order` | up to 500 parcels; per-item `status` success/error |
| GET | `/status_by_cid/{consignment_id}` | current status |
| GET | `/status_by_invoice/{invoice}` | current status |
| GET | `/status_by_trackingcode/{code}` | current status |
| GET | `/trackings_by_invoice/{invoice}` | full event log |
| GET | `/get_balance` | `{"status":200,"current_balance":-10}` — used as our harmless "test connection" |
| POST | `/create_return_request` | return (by consignment_id / invoice / tracking_code) |
| GET | `/police_stations` | districts + thanas (only needed for pickup requests) |
| GET | `/fraud_check/{phone}` | customer delivery history |
| GET | `/payments`, `/payments/{id}` | COD settlements |

There is **no cancel endpoint**. Cancelling must be done in the Steadfast
panel or by phone (before pickup), or via a return request after pickup.

### create_order body [D]
Required: `invoice` (unique, alphanumeric/-/_), `recipient_name` (≤100),
`recipient_phone` (11 digits, `01XXXXXXXXX`), `recipient_address` (≤250),
`cod_amount` (BDT, ≥0). Optional: `alternative_phone`, `recipient_email`,
`note`, `item_description`, `total_lot`, `delivery_type` (0 home / 1 hub
pickup). **No area/zone IDs needed** — Steadfast routes from the address text.

Response: `{status:200, message, consignment:{consignment_id (int),
invoice, tracking_code, status:"in_review", cod_amount, ...}}`. Duplicate
invoice or bad phone → HTTP 422.

### COD
`cod_amount` is what the rider collects. 0 = prepaid. Delivery charge is
deducted from the merchant's COD balance at settlement. The create response
does **not** return the delivery charge. [D]

### Status values [D]
`in_review`, `pending`, `hold`, `delivered_approval_pending`,
`partial_delivered_approval_pending`, `cancelled_approval_pending`,
`unknown_approval_pending`, `delivered`, `partial_delivered`, `cancelled`,
`unknown` (+ `exceptional` per refatbd docs). Only `delivered`,
`partial_delivered`, `cancelled` are final; `*_approval_pending` are rider
reports not yet audited — **don't treat as final**.

Our mapping: in_review→PENDING · pending→IN_TRANSIT · hold→ON_HOLD ·
delivered_approval_pending / partial_delivered_approval_pending→OUT_FOR_DELIVERY
(provisional) · cancelled_approval_pending→RETURNING · delivered→DELIVERED ·
partial_delivered→PARTIAL_DELIVERED · cancelled→CANCELLED ·
unknown*/exceptional→UNKNOWN.

### Webhook [D]
Configured by the merchant in the Steadfast panel (Tools → Webhook,
`https://steadfast.com.bd/user/webhook/add` — [V] the URL exists and
redirects to login). Steadfast POSTs JSON and sends
`Authorization: Bearer <token you set>`. Payload example (refatbd docs):
```json
{"event":"parcel_status_updated","consignment_id":9845210,"invoice":"ORD-10231",
 "tracking_code":"ST-9845210","status":"delivered","cod_amount":1060.00,
 "updated_at":"2026-10-27 11:15:00"}
```
Duplicates possible — dedupe on `consignment_id` + `updated_at`.
Field names in the payload are **[?] not confirmed by Steadfast itself**;
our handler accepts `status` or `delivery_status`, and `consignment_id` /
`invoice` / `tracking_code`, and always re-checks the status by API when the
payload is ambiguous (poll fallback every 30 min anyway).

### Public tracking page [?]
`https://steadfast.com.bd/t/<tracking_code>` is widely used by merchants;
our probe with a sample code returned 404 (likely because the code doesn't
exist). Shown to buyers as "Track on Steadfast" — unconfirmed.

### Pricing [D, public rate cards, may change]
Roughly 60 BDT inside Dhaka, 100–130 BDT outside Dhaka for ≤1 kg, ~1% COD
charge outside Dhaka. Confirm on the merchant's own panel.

Sources: TeamRSBDigital "SteadFast API Documentation" (mirror of official
Postman collection) https://github.com/TeamRSBDigital/SteadFast-API-Documnetation ;
official Postman collection https://documenter.getpostman.com/view/26211192/2sAYJ1mhpk ;
refatbd/bangladesh-api-docs `docs/steadfast/*` https://github.com/refatbd/bangladesh-api-docs ;
WordPress plugin "SteadFast API" https://wordpress.org/plugins/steadfast-api/

---

## 2. Pathao Courier (Aladdin merchant API)

| | |
|---|---|
| Production base URL | `https://api-hermes.pathao.com` [D] |
| Sandbox base URL | `https://courier-api-sandbox.pathao.com` [V] |
| Sandbox creds (public, from Pathao's own docs page) | client_id `7N1aMJQbWm`, client_secret `wRcaibZkUdSNz2EI9ZyuXLlNrnAv0TdPUPXMnD39`, username `test@pathao.com`, password `lovePathao` [V — issued a token on 9 Dec 2026] |
| Auth | OAuth2 **password grant**: `POST /aladdin/api/v1/issue-token` `{client_id, client_secret, grant_type:"password", username, password}` → `{token_type:"Bearer", expires_in, access_token, refresh_token}`. Refresh: same endpoint, `grant_type:"refresh_token", refresh_token`. Then `Authorization: Bearer <token>` [V] |
| Token lifetime | Docs say 432000 s (5 days); **the sandbox actually returned 7776000 s (90 days)** [V]. We cache the token (encrypted) until 5 min before expiry, refresh with the refresh token, fall back to password grant, and retry once on 401. |
| Where keys come from | merchant.pathao.com → Courier → Developer API → generate credentials (client id/secret); username/password = merchant login. [D] |

### Endpoints (all under `/aladdin/api/v1`)
| Method | Path | Notes |
|---|---|---|
| GET | `/stores` | [V] list `{store_id, store_name, is_active, city_id, zone_id, is_default_store}` in `data.data` |
| POST | `/stores` | create store (needs city/zone/area; approval ~1 h) [D] |
| GET | `/city-list` | [V] `data.data[] {city_id, city_name}` — 64 districts; Mymensingh = `city_id 26` |
| GET | `/cities/{city_id}/zone-list` | [V] `{zone_id, zone_name}` |
| GET | `/zones/{zone_id}/area-list` | [V] `{area_id, area_name, home_delivery_available, pickup_available}` |
| POST | `/orders` | create order [D] |
| POST | `/orders/bulk` | bulk [D] |
| GET | `/orders/{consignment_id}/info` | [V] (404 `{"message":"order not found"}` for unknown id) → `order_status`, `order_status_slug`, `updated_at`, `invoice_id` |
| POST | `/merchant/price-plan` | [V] `{store_id,item_type,delivery_type,item_weight,recipient_city,recipient_zone}` → `{price, discount, promo_discount, cod_enabled, cod_percentage:0.01, additional_charge, final_price}` (sandbox: 60 BDT Dhaka 0.5 kg) |

No documented cancel endpoint → cancel from the Pathao merchant panel.

### Create order body [D]
Required: `store_id`, `recipient_name` (3–100), `recipient_phone` (11
digits), `recipient_address` (10–220), `delivery_type` (48 normal / 12
on-demand), `item_type` (1 document / 2 parcel), `item_quantity` (≥1),
`item_weight` (kg, 0.5–10), `amount_to_collect` (BDT integer, 0 =
prepaid). Optional: `merchant_order_id`, `recipient_secondary_phone`,
`recipient_city`, `recipient_zone`, `recipient_area` (Pathao can resolve
from the address if omitted, but sending them is more reliable),
`item_description`, `special_instruction`.
Response: `data:{consignment_id, merchant_order_id, order_status:"Pending", delivery_fee}`.

### Statuses
Order info slugs [D]: Pending, Assigned, Picked, In Transit, Out for
Delivery, Delivered, On Hold, Returning, Returned, Paid, Cancelled.
Webhook events → status (from Pathao's **official** WooCommerce plugin
`$orderEventsStatusMap`): order.created/updated/pickup-requested/
assigned-for-pickup → Pending-ish; order.picked → Picked;
order.pickup-failed; order.pickup-cancelled; order.at-the-sorting-hub;
order.in-transit; order.received-at-last-mile-hub;
order.assigned-for-delivery; order.delivered; order.partial-delivery;
order.returned; order.delivery-failed; order.on-hold; order.paid-return;
order.exchanged; order.paid.

Our mapping: pending/created/updated/pickup_requested/assigned_for_pickup→PENDING ·
picked→PICKED_UP · at_the_sorting_hub/in_transit/received_at_last_mile_hub→IN_TRANSIT ·
assigned_for_delivery/out_for_delivery→OUT_FOR_DELIVERY ·
delivered/payment_invoice/paid→DELIVERED · partial_delivery→PARTIAL_DELIVERED ·
on_hold/delivery_failed/pickup_failed→ON_HOLD · returning→RETURNING ·
returned/return/paid_return→RETURNED · cancelled/pickup_cancelled→CANCELLED.

### Webhook [D — Pathao merchant panel text + official plugin code]
Merchant panel → Developer API → Webhook integration: enter **Callback URL**
and a **Secret**, tick events. Pathao POSTs JSON with header
`X-PATHAO-Signature: <the secret you entered>` (plain shared secret, not an
HMAC). Requirements: respond within 10 s, valid SSL, ≤3 redirects, and the
response must carry header
`X-Pathao-Merchant-Webhook-Integration-Secret: f3992ecc-59da-4cbe-a049-a13da2018d51`
(fixed value shown on the panel and hard-coded in Pathao's own plugin).
On setup Pathao sends `{"event":"webhook_integration"}` and expects **202**.
Sample payload: `{"consignment_id":"DL121224VS8TTJ","merchant_order_id":"TS-123",
"updated_at":"2024-12-27 23:49:43","timestamp":"2024-12-27T17:49:43+00:00",
"store_id":130820,"event":"order.created","delivery_fee":83.46}` — status comes
from `order_status` if present, otherwise from `event`.

### Public tracking
`https://merchant.pathao.com/tracking?consignment_id=<id>&phone=<recipient phone>` — page loads (HTTP 200) [V], content needs JS; treat as best-effort.

Sources: Pathao merchant developer docs (mirrored text)
https://github.com/shahria7k/pathao-courier/blob/main/pathaodocs.md and
webhook page https://github.com/shahria7k/pathao-courier/blob/main/pathaowebhook.md ;
Pathao's official WooCommerce plugin https://github.com/pathao-eng/courier-woocommerce-plugin (plugin-api.php) ;
refatbd/bangladesh-api-docs `docs/pathao/*`. Live sandbox calls on 9 Dec 2026.

---

## 3. RedX (OpenAPI v1.0.0-beta)

| | |
|---|---|
| Production | `https://openapi.redx.com.bd/v1.0.0-beta` [V reachable — 401 `{"message":"Unauthorized","status_code":401}` with a bad token] |
| Sandbox | `https://sandbox.redx.com.bd/v1.0.0-beta` [D] |
| Auth | Header `API-ACCESS-TOKEN: Bearer <jwt>` (custom header, not `Authorization`) [D] |
| Where keys come from | redx.com.bd merchant panel → Developer API → "Request token" (sandbox and production tokens separately) [D] |

### Endpoints [D]
| Method | Path | Notes |
|---|---|---|
| GET | `/areas` (`?post_code=` / `?district_name=`) | `{areas:[{id,name,post_code,division_name,zone_id}]}` |
| GET | `/pickup/stores` | used as our "test connection" |
| POST | `/parcel` | create → `{tracking_id}` |
| GET | `/parcel/info/{tracking_id}` | `parcel.status`, `charge`, `cash_collection_amount` |
| GET | `/parcel/track/{tracking_id}` | `tracking:[{message_en,message_bn,time}]` |
| PATCH | `/parcels` | `{entity_type:"parcel-tracking-id", entity_id, update_details:{property_name:"status", new_value:"cancelled", reason}}` → cancel before pickup |
| GET | `/charge/charge_calculator?delivery_area_id&pickup_area_id&cash_collection_amount&weight` | `{deliveryCharge, codCharge}` |

Create parcel required: `customer_name`, `customer_phone`, `delivery_area`
(name), `delivery_area_id`, `customer_address`, `cash_collection_amount`,
`parcel_weight` (**grams**), `value`. Optional `merchant_invoice_id`,
`instruction`, `is_closed_box`, `pickup_store_id`, `parcel_details_json`.

Statuses: pickup-pending, ready-for-delivery, delivery-in-progress,
delivered, agent-hold, agent-area-change, agent-returning, returned, paid,
cancelled. Mapping: pickup-pending→PENDING · ready-for-delivery→IN_TRANSIT ·
delivery-in-progress→OUT_FOR_DELIVERY · delivered/paid→DELIVERED ·
agent-hold/agent-area-change→ON_HOLD · agent-returning→RETURNING ·
returned→RETURNED · cancelled→CANCELLED.

Webhook [D]: one callback URL per merchant in the RedX panel; auth is a
`?token=` query parameter you put in the URL yourself. Payload
`{tracking_number, timestamp, status, message_en, message_bn, invoice_number, delivery_type}`.

**Confidence: medium.** All RedX details come from a single third-party
write-up plus SDK packages; RedX's own developer page is Cloudflare-blocked
for our server. The adapter is implemented but labelled **beta** in the UI —
verify with a sandbox token before relying on it.

Sources: refatbd/bangladesh-api-docs `docs/redx/*`
https://github.com/refatbd/bangladesh-api-docs ; codeboxrcodehub/redx-courier
https://github.com/codeboxrcodehub/redx-courier ; redx.com.bd/developer-api (blocked for us).

---

## 4. Cross-cutting decisions

* **Phone**: all three require `01XXXXXXXXX` (11 digits). We normalise
  `+880…`/`880…` and validate `^01[3-9]\d{8}$` before sending.
* **COD**: COD orders → collect the order total; prepaid
  (bKash/Nagad/SkodePay/Wallet) → 0. Vendor can edit before sending.
* **Final vs provisional**: only DELIVERED / PARTIAL_DELIVERED mark a
  Muktagacha order COMPLETED. RETURNED/CANCELLED shipments do **not**
  auto-cancel the order (stock + refunds need a human decision); the vendor
  sees it and decides.
* **Webhooks are an optimisation, polling is the guarantee**: a background
  sync re-checks every active shipment every 30 min.
* **Unknowns to verify with real keys**: Steadfast webhook field names and
  public tracking URL; RedX everything (beta); Pathao production token
  lifetime.
