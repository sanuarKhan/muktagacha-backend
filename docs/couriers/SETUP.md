# Courier delivery — setup guide (plain English)

Muktagacha shops can now send an order **anywhere in Bangladesh** with
**Steadfast**, **Pathao** or **RedX**. The courier picks the parcel up from
the shop, delivers it, collects the cash from the customer (if it's cash on
delivery), and pays the shop through the shop's own courier account.

Nothing happens until a courier account is connected. With no keys, the
"Send with courier" button just tells the shop to connect a courier first —
nothing is sent anywhere.

---

## 1. Which courier should a shop use?

| | Steadfast | Pathao | RedX |
|---|---|---|---|
| Easiest to set up | Yes — only 2 keys | 4 details + a pickup store | 1 token |
| Shows price before sending | No | **Yes** | Not yet in the app |
| Needs area picking | No (just the address) | City + zone (area optional) | Area (search by post code) |
| Cancel from Muktagacha | No (cancel in Steadfast panel) | No (cancel in Pathao panel) | Yes, before pickup |
| Test mode | **No** — every parcel is real | Yes | Yes |
| Status in Muktagacha | Fully supported | Fully supported | **Beta** — test first |

A shop can connect more than one and choose per order.

---

## 2. Getting the keys

### Steadfast
1. Open a merchant account at **steadfast.com.bd** (free; they need the shop's
   name, phone, address and a bKash/bank account for payouts).
2. Log in to the Steadfast merchant panel.
3. Find the **API** section (in the panel's settings / API menu). If you can't
   see it, call or message Steadfast support and ask them to "enable API
   access" for your account.
4. Copy the **API key** and the **Secret key**.

> Careful: Steadfast locks the API after several wrong tries. Copy-paste the
> keys, don't type them.

### Pathao Courier
1. Open a merchant account at **merchant.pathao.com** (free).
2. Add your shop as a **store** (Pathao calls the pickup point a "store").
   Pathao approves new stores in about an hour.
3. Go to **Courier → Developer API** and press **Generate credentials**. You get
   a **Client ID** and a **Client secret**.
4. You also need the **email and password you use to log in** to Pathao —
   Pathao's system requires them together with the client keys.

### RedX (beta)
1. Open a merchant account at **redx.com.bd**.
2. In the merchant panel open **Developer API** and press **Request token**
   (production). Copy the token.
3. Because RedX support is new, try it once with a **sandbox** token first
   (same page, sandbox section) and tick "test keys" when connecting.

---

## 3. Where to paste them (shop owner)

1. Log in to Muktagacha → **Vendor dashboard** → **Settings** →
   **Courier delivery**.
2. Click the courier (Steadfast / Pathao / RedX).
3. Paste the keys and press **Test & connect**. Muktagacha makes one
   harmless check (Steadfast: reads your balance; Pathao: logs in and lists
   your stores; RedX: lists pickup stores). **No parcel is created.**
   - If the keys are wrong, you'll see why, and nothing is saved.
   - If they're right, the card says **Connected** and shows only the last
     4 characters of the key. The full keys are stored encrypted and can
     never be seen again — not even by an admin.
4. **Pathao only:** pick your **pickup store** from the list.
5. Optional but recommended — **Set up live updates**: copy the webhook URL
   (and secret for Pathao) into the courier's webhook settings:
   - Steadfast: panel → Tools → Webhook → paste URL → save.
   - Pathao: Developer API → Webhook integration → paste URL as Callback
     URL and the secret as Secret → tick all order events → save.
   - RedX: Developer API → Webhook → paste URL → save.

   Without this, Muktagacha still checks every parcel automatically about
   every 30 minutes — live updates just make it instant.

Buttons on a connected courier: **Test connection** (checks again),
**Disconnect** (removes the keys; parcels already sent keep their history).

---

## 4. Sending an order (shop owner)

1. **Orders** tab → find the order → **Send with courier**.
2. Everything is filled in from the order: customer name, mobile number,
   address, and **cash to collect**:
   - Cash on delivery → the full order total.
   - bKash/Nagad not yet confirmed → the full total (the customer hasn't
     proved they paid).
   - Already paid (confirmed bKash/Nagad, SkodePay, wallet) → 0.
   You can change any of it. The mobile number must be a real 11-digit
   Bangladeshi number (01XXXXXXXXX).
3. Choose the courier. For **Pathao**, pick the customer's district and zone
   (area is optional) — Pathao's delivery charge appears right away. For
   **RedX**, type the post code or district and pick the area.
4. Press **Review & send**, check the summary, then **Yes, send parcel**.
   *This books a real parcel and the courier will come to pick it up.*
5. The order now shows the **consignment ID**, **tracking code**, a **status
   timeline**, and **Open courier tracking**.

What happens next, automatically:
- Order becomes **Out for delivery** when the courier picks it up / it's on
  the way.
- Order becomes **Completed** when the courier reports **Delivered**. The
  customer gets the usual status SMS.
- If the parcel is **returned or cancelled**, the order is *not* cancelled
  automatically — the shop decides what to do (stock, refund), because only
  the shop knows whether the goods came back.

The customer sees the courier name, tracking code and status on **My
orders** and on the receipt page, with a link to the courier's tracking page.

The admin sees every parcel in **Admin → Courier shipments**, can filter by
courier/status, search by phone or tracking code, and press **Sync statuses
now**.

---

## 5. Costs and limitations

- **Muktagacha charges nothing** for this. The courier charges the shop
  directly, out of the cash it collects (or from the shop's courier balance).
- Typical courier prices (check your own panel — they change and depend on
  your deal): about **৳60–70 inside a city, ৳110–130 outside**, for up to
  1 kg, plus about **1% of the cash collected** outside Dhaka. Heavier
  parcels cost more. Pathao's exact price is shown before you send.
- Couriers pay shops on their own schedule (often a few times a week) to the
  bKash/bank account set in the courier panel.
- Pathao accepts 0.5–10 kg per parcel; heavier is rounded to 10 kg — split
  big orders.
- Steadfast and Pathao can't be cancelled from Muktagacha — use the courier's
  panel or phone before the rider picks it up.
- Steadfast has no test mode: every send is real.
- RedX is **beta**: built from published documentation but not yet tried with
  a real RedX account.

---

## 6. For the owner (Sanuar) — optional platform account

Shops normally use their own courier accounts. If you also want a
**Muktagacha-wide courier account** (for admin use, or for shops without
their own account), add these on Render → muktagacha backend → Environment:

| Variable | What it is |
|---|---|
| `STEADFAST_API_KEY`, `STEADFAST_SECRET_KEY` | Muktagacha's Steadfast keys |
| `PATHAO_CLIENT_ID`, `PATHAO_CLIENT_SECRET`, `PATHAO_USERNAME`, `PATHAO_PASSWORD` | Muktagacha's Pathao keys + login |
| `PATHAO_STORE_ID` | The Pathao pickup store number |
| `PATHAO_BASE_URL` | Leave empty (live). For testing: `https://courier-api-sandbox.pathao.com` |
| `REDX_API_TOKEN` (+ optional `REDX_PICKUP_STORE_ID`, `REDX_BASE_URL`) | Muktagacha's RedX token |
| `COURIER_WEBHOOK_SECRET` | Any long random text (`openssl rand -hex 24`); paste the same into the courier's webhook settings for the platform account, with URL `https://<backend>/couriers/webhooks/<steadfast|pathao|redx>` |
| `COURIER_PLATFORM_FALLBACK` | `true` = shops without their own account may use Muktagacha's. **The cash the courier collects then goes to Muktagacha's courier balance, and you must pay the shop yourself.** Default `false`. |
| `PUBLIC_API_URL` | The backend's public address (e.g. `https://muktagacha-backend.onrender.com`) so shops see a ready-to-copy webhook URL |
| `COURIER_SYNC_INTERVAL_MINUTES` | How often to re-check parcels (default 30) |

None of these are required for shops to use their own accounts.
