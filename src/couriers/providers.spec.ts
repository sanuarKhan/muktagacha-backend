import { describe, it, expect } from 'vitest';
import { SteadfastProvider, PathaoProvider, RedxProvider } from './providers/index.js';
import { CourierApiError, type CachedToken, type ProviderContext } from './courier.types.js';
import { normalizeBdPhone } from './bd-phone.js';
import { fakeHttp } from './fake-http.spec-helper.js';

const shipmentInput = {
  invoice: 'MKABC-1',
  recipientName: 'Rahim Uddin',
  recipientPhone: '01711223344',
  recipientAddress: 'House 4, Road 2, Muktagacha, Mymensingh',
  codAmount: 1250.4,
  note: 'Call first',
  itemDescription: 'Rice x2',
  weightKg: 1.2,
  itemQuantity: 2,
};

describe('normalizeBdPhone', () => {
  it('normalises common formats and rejects invalid numbers', () => {
    expect(normalizeBdPhone('+880 1711-223344')).toBe('01711223344');
    expect(normalizeBdPhone('8801711223344')).toBe('01711223344');
    expect(normalizeBdPhone('1711223344')).toBe('01711223344');
    expect(normalizeBdPhone('01711223344')).toBe('01711223344');
    expect(normalizeBdPhone('01211223344')).toBeNull(); // 012 is not a mobile prefix
    expect(normalizeBdPhone('0171122334')).toBeNull();
    expect(normalizeBdPhone('')).toBeNull();
    expect(normalizeBdPhone(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('SteadfastProvider', () => {
  const p = new SteadfastProvider();
  const creds = { apiKey: 'sf-key-1234', secretKey: 'sf-secret-9999' };

  it('rejects missing credentials', () => {
    expect(() => p.validateCredentials({ apiKey: 'x' })).toThrow(CourierApiError);
    expect(p.keyHint(creds)).toBe('••••1234');
  });

  it('creates an order with the documented body and auth headers', async () => {
    const { http, calls } = fakeHttp([
      {
        method: 'POST',
        match: 'portal.packzy.com/api/v1/create_order',
        body: {
          status: 200,
          consignment: { consignment_id: 131822154, invoice: 'MKABC-1', tracking_code: '7DB724A65D4', status: 'in_review' },
        },
      },
    ]);
    const r = await p.createShipment({ credentials: creds, http }, shipmentInput);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers['Api-Key']).toBe('sf-key-1234');
    expect(calls[0].headers['Secret-Key']).toBe('sf-secret-9999');
    expect(calls[0].headers['Content-Type']).toBe('application/json');
    expect(calls[0].body).toEqual({
      invoice: 'MKABC-1',
      recipient_name: 'Rahim Uddin',
      recipient_phone: '01711223344',
      recipient_address: 'House 4, Road 2, Muktagacha, Mymensingh',
      cod_amount: 1250,
      note: 'Call first',
      item_description: 'Rice x2',
    });
    expect(r).toMatchObject({ consignmentId: '131822154', trackingCode: '7DB724A65D4', status: 'PENDING' });
  });

  it('surfaces validation errors (422) as a readable message', async () => {
    const { http } = fakeHttp([
      { method: 'POST', match: 'create_order', status: 422, body: { errors: { invoice: ['The invoice has already been taken.'] } } },
    ]);
    await expect(p.createShipment({ credentials: creds, http }, shipmentInput)).rejects.toMatchObject({
      message: 'The invoice has already been taken.',
      status: 422,
    });
  });

  it('reports bad keys on test connection without throwing', async () => {
    const { http } = fakeHttp([
      { match: 'get_balance', status: 401, body: { status: 401, message: 'Unauthorized Access', attempts_left: 9 } },
    ]);
    const t = await p.testConnection({ credentials: creds, http });
    expect(t.ok).toBe(false);
    expect(t.message).toContain('9 attempts left');
  });

  it('test connection reads the balance', async () => {
    const { http, calls } = fakeHttp([{ match: 'get_balance', body: { status: 200, current_balance: 540 } }]);
    const t = await p.testConnection({ credentials: creds, http });
    expect(t.ok).toBe(true);
    expect(t.message).toContain('540');
    expect(calls[0].method).toBe('GET');
  });

  it('gets status by consignment id and maps it', async () => {
    const { http, calls } = fakeHttp([{ match: 'status_by_cid/131822154', body: { status: 200, delivery_status: 'delivered' } }]);
    const s = await p.getStatus({ credentials: creds, http }, { consignmentId: '131822154' });
    expect(calls[0].url).toBe('https://portal.packzy.com/api/v1/status_by_cid/131822154');
    expect(s).toEqual({ rawStatus: 'delivered', status: 'DELIVERED' });
  });

  it('maps every documented status; approval-pending is never final', () => {
    expect(p.mapStatus('in_review')).toBe('PENDING');
    expect(p.mapStatus('pending')).toBe('IN_TRANSIT');
    expect(p.mapStatus('hold')).toBe('ON_HOLD');
    expect(p.mapStatus('delivered_approval_pending')).toBe('OUT_FOR_DELIVERY');
    expect(p.mapStatus('cancelled_approval_pending')).toBe('RETURNING');
    expect(p.mapStatus('partial_delivered')).toBe('PARTIAL_DELIVERED');
    expect(p.mapStatus('cancelled')).toBe('CANCELLED');
    expect(p.mapStatus('something_new')).toBe('UNKNOWN');
  });

  it('parses the webhook payload', () => {
    const u = p.parseWebhook({ consignment_id: 9845210, invoice: 'MK1-1', tracking_code: 'ST1', status: 'delivered', updated_at: '2026-10-27 11:15:00' });
    expect(u).toMatchObject({ consignmentId: '9845210', invoice: 'MK1-1', trackingCode: 'ST1', rawStatus: 'delivered' });
  });

  it('turns network failure into a status-0 error', async () => {
    const http = async () => {
      throw new Error('ECONNRESET');
    };
    await expect(p.getStatus({ credentials: creds, http }, { consignmentId: '1' })).rejects.toMatchObject({ status: 0 });
  });
});

// ---------------------------------------------------------------------------
describe('PathaoProvider', () => {
  const creds = { clientId: 'cid-7N1a', clientSecret: 'csecret', username: 'shop@example.com', password: 'pw', baseUrl: 'https://courier-api-sandbox.pathao.com' };
  const tokenOk = (t: string, expires = 432000) => ({ token_type: 'Bearer', expires_in: expires, access_token: t, refresh_token: `r-${t}` });

  function memStore(initial: CachedToken | null = null) {
    const box = { t: initial };
    return { box, store: { get: async () => box.t, set: async (t: CachedToken) => void (box.t = t) } };
  }

  it('validates credentials and only allows known base URLs', () => {
    const p = new PathaoProvider();
    expect(() => p.validateCredentials({ clientId: 'a', clientSecret: 'b', username: 'c' })).toThrow();
    expect(() => p.validateCredentials({ ...creds, baseUrl: 'https://evil.example.com' })).toThrow();
    expect(p.validateCredentials(creds).baseUrl).toBe('https://courier-api-sandbox.pathao.com');
  });

  it('issues a token with the password grant, caches it, and sends Bearer', async () => {
    const p = new PathaoProvider();
    const { http, calls } = fakeHttp([
      { method: 'POST', match: '/aladdin/api/v1/issue-token', body: tokenOk('tok1') },
      { match: '/aladdin/api/v1/stores', body: { data: { data: [{ store_id: 599, store_name: 'Main', is_active: 1, is_default_store: true }] } } },
    ]);
    const { box, store } = memStore();
    const ctx: ProviderContext = { credentials: creds, http, tokenStore: store };
    const t1 = await p.testConnection(ctx);
    const t2 = await p.testConnection(ctx);
    expect(t1.ok && t2.ok).toBe(true);
    const tokenCalls = calls.filter((c) => c.url.endsWith('issue-token'));
    expect(tokenCalls).toHaveLength(1); // cached on the second call
    expect(tokenCalls[0].body).toEqual({
      client_id: 'cid-7N1a',
      client_secret: 'csecret',
      grant_type: 'password',
      username: 'shop@example.com',
      password: 'pw',
    });
    expect(calls[1].headers.Authorization).toBe('Bearer tok1');
    expect(box.t?.accessToken).toBe('tok1');
    expect(box.t?.refreshToken).toBe('r-tok1');
  });

  it('uses the refresh token when the cached token is expired', async () => {
    const p = new PathaoProvider();
    const { http, calls } = fakeHttp([
      { method: 'POST', match: 'issue-token', body: tokenOk('tok2') },
      { match: '/stores', body: { data: { data: [] } } },
    ]);
    const { store } = memStore({ accessToken: 'old', refreshToken: 'r-old', expiresAt: Date.now() - 1000 });
    await p.testConnection({ credentials: creds, http, tokenStore: store });
    const tokenCall = calls.find((c) => c.url.endsWith('issue-token'))!;
    expect(tokenCall.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'r-old' });
    expect(calls[1].headers.Authorization).toBe('Bearer tok2');
  });

  it('falls back to a password login if refresh fails', async () => {
    const p = new PathaoProvider();
    const { http, calls } = fakeHttp([
      { method: 'POST', match: 'issue-token', status: 401, body: { message: 'invalid refresh' }, times: 1 },
      { method: 'POST', match: 'issue-token', body: tokenOk('tok3') },
      { match: '/stores', body: { data: { data: [] } } },
    ]);
    const { store } = memStore({ accessToken: 'old', refreshToken: 'r-old', expiresAt: Date.now() - 1 });
    const t = await p.testConnection({ credentials: creds, http, tokenStore: store });
    expect(t.ok).toBe(true);
    const grants = calls.filter((c) => c.url.endsWith('issue-token')).map((c) => c.body.grant_type);
    expect(grants).toEqual(['refresh_token', 'password']);
  });

  it('retries once with a fresh token on 401', async () => {
    const p = new PathaoProvider();
    const { http, calls } = fakeHttp([
      { match: '/orders/DL1/info', status: 401, body: { message: 'Unauthorized User' }, times: 1 },
      { method: 'POST', match: 'issue-token', body: tokenOk('fresh') },
      { match: '/orders/DL1/info', body: { code: 200, data: { consignment_id: 'DL1', order_status: 'Delivered', order_status_slug: 'Delivered', updated_at: '2026-12-09 10:00:00' } } },
    ]);
    const { store } = memStore({ accessToken: 'revoked', refreshToken: 'r', expiresAt: Date.now() + 86400000 });
    const s = await p.getStatus({ credentials: creds, http, tokenStore: store }, { consignmentId: 'DL1' });
    expect(s.status).toBe('DELIVERED');
    const infoCalls = calls.filter((c) => c.url.includes('/info'));
    expect(infoCalls.map((c) => c.headers.Authorization)).toEqual(['Bearer revoked', 'Bearer fresh']);
  });

  it('reports wrong login on test connection', async () => {
    const p = new PathaoProvider();
    const { http } = fakeHttp([{ method: 'POST', match: 'issue-token', status: 401, body: { message: 'invalid_client' } }]);
    const t = await p.testConnection({ credentials: creds, http, tokenStore: memStore().store });
    expect(t.ok).toBe(false);
    expect(t.message).toMatch(/login failed/i);
  });

  it('creates an order with the documented body', async () => {
    const p = new PathaoProvider();
    const { http, calls } = fakeHttp([
      { method: 'POST', match: 'issue-token', body: tokenOk('t') },
      { method: 'POST', match: '/aladdin/api/v1/orders', body: { code: 200, data: { consignment_id: 'DL121224VS8TTJ', merchant_order_id: 'MKABC-1', order_status: 'Pending', delivery_fee: 83.46 } } },
    ]);
    const r = await p.createShipment(
      { credentials: creds, http, tokenStore: memStore().store, defaultStoreId: '599' },
      { ...shipmentInput, cityId: 26, zoneId: 127, areaId: 30664, weightKg: 25 },
    );
    const order = calls.find((c) => c.url.endsWith('/orders'))!;
    expect(order.body).toEqual({
      store_id: 599,
      merchant_order_id: 'MKABC-1',
      recipient_name: 'Rahim Uddin',
      recipient_phone: '01711223344',
      recipient_address: 'House 4, Road 2, Muktagacha, Mymensingh',
      delivery_type: 48,
      item_type: 2,
      item_quantity: 2,
      item_weight: 10, // clamped to Pathao's 10 kg max
      amount_to_collect: 1250,
      recipient_city: 26,
      recipient_zone: 127,
      recipient_area: 30664,
      item_description: 'Rice x2',
      special_instruction: 'Call first',
    });
    expect(r).toMatchObject({ consignmentId: 'DL121224VS8TTJ', status: 'PENDING', deliveryCharge: 83.46 });
  });

  it('refuses to create without a store id', async () => {
    const p = new PathaoProvider();
    const { http } = fakeHttp([]);
    await expect(p.createShipment({ credentials: creds, http }, shipmentInput)).rejects.toThrow(/which Pathao store/i);
  });

  it('quotes with price-plan', async () => {
    const p = new PathaoProvider();
    const { http, calls } = fakeHttp([
      { method: 'POST', match: 'issue-token', body: tokenOk('t') },
      { method: 'POST', match: '/merchant/price-plan', body: { code: 200, data: { price: 60, final_price: 60, cod_percentage: 0.01 } } },
    ]);
    const q = await p.quote!({ credentials: creds, http, defaultStoreId: '599' }, { cityId: 1, zoneId: 1070, weightKg: 0.2, codAmount: 1000 });
    expect(q).toMatchObject({ deliveryCharge: 60, codPercentage: 0.01, codCharge: 10 });
    expect(calls[1].body).toEqual({ store_id: 599, item_type: 2, delivery_type: 48, item_weight: 0.5, recipient_city: 1, recipient_zone: 1070 });
  });

  it('maps statuses and webhook events', () => {
    const p = new PathaoProvider();
    expect(p.mapStatus('Pending')).toBe('PENDING');
    expect(p.mapStatus('Picked')).toBe('PICKED_UP');
    expect(p.mapStatus('In Transit')).toBe('IN_TRANSIT');
    expect(p.mapStatus('Out for Delivery')).toBe('OUT_FOR_DELIVERY');
    expect(p.mapStatus('Delivered')).toBe('DELIVERED');
    expect(p.mapStatus('Partial_Delivery')).toBe('PARTIAL_DELIVERED');
    expect(p.mapStatus('Returned')).toBe('RETURNED');
    expect(p.mapStatus('Pickup_Cancelled')).toBe('CANCELLED');
    expect(p.parseWebhook({ event: 'webhook_integration' }).isHandshake).toBe(true);
    const u = p.parseWebhook({ consignment_id: 'DL1', merchant_order_id: 'MK1-1', event: 'order.delivered', timestamp: '2024-12-27T17:49:43+00:00', delivery_fee: 83.46 });
    expect(u).toMatchObject({ consignmentId: 'DL1', invoice: 'MK1-1', rawStatus: 'Delivered', deliveryCharge: 83.46 });
    expect(p.mapStatus(u.rawStatus!)).toBe('DELIVERED');
    expect(p.mapStatus(p.parseWebhook({ event: 'order.at-the-sorting-hub' }).rawStatus!)).toBe('IN_TRANSIT');
  });
});

// ---------------------------------------------------------------------------
describe('RedxProvider (beta)', () => {
  const p = new RedxProvider();
  const creds = { apiToken: 'jwt-token-abcd' };

  it('strips a pasted "Bearer " prefix and uses the API-ACCESS-TOKEN header', async () => {
    expect(p.validateCredentials({ apiToken: 'Bearer abc' }).apiToken).toBe('abc');
    const { http, calls } = fakeHttp([{ match: 'openapi.redx.com.bd/v1.0.0-beta/pickup/stores', body: { pickup_stores: [] } }]);
    const t = await p.testConnection({ credentials: creds, http });
    expect(t.ok).toBe(true);
    expect(calls[0].headers['API-ACCESS-TOKEN']).toBe('Bearer jwt-token-abcd');
    expect(calls[0].headers.Authorization).toBeUndefined();
  });

  it('creates a parcel (weight in grams, area required)', async () => {
    const { http, calls } = fakeHttp([{ method: 'POST', match: '/parcel', body: { tracking_id: '21A427TU4BN3R' } }]);
    await expect(p.createShipment({ credentials: creds, http }, shipmentInput)).rejects.toThrow(/area/i);
    const r = await p.createShipment({ credentials: creds, http }, { ...shipmentInput, deliveryAreaId: 12, deliveryAreaName: 'Mirpur DOHS' });
    expect(calls[0].body).toMatchObject({
      customer_name: 'Rahim Uddin',
      customer_phone: '01711223344',
      delivery_area: 'Mirpur DOHS',
      delivery_area_id: 12,
      cash_collection_amount: '1250',
      parcel_weight: 1200,
      merchant_invoice_id: 'MKABC-1',
    });
    expect(r).toMatchObject({ consignmentId: '21A427TU4BN3R', status: 'PENDING' });
  });

  it('cancels via PATCH /parcels', async () => {
    const { http, calls } = fakeHttp([{ method: 'PATCH', match: '/parcels', body: { success: true, message: 'Request Accepted' } }]);
    const r = await p.cancel({ credentials: creds, http }, { consignmentId: 'T1' }, 'buyer changed mind');
    expect(r.ok).toBe(true);
    expect(calls[0].body).toEqual({
      entity_type: 'parcel-tracking-id',
      entity_id: 'T1',
      update_details: { property_name: 'status', new_value: 'cancelled', reason: 'buyer changed mind' },
    });
  });

  it('maps statuses and parses webhooks', () => {
    expect(p.mapStatus('pickup-pending')).toBe('PENDING');
    expect(p.mapStatus('delivery-in-progress')).toBe('OUT_FOR_DELIVERY');
    expect(p.mapStatus('agent-returning')).toBe('RETURNING');
    expect(p.mapStatus('delivered')).toBe('DELIVERED');
    expect(p.parseWebhook({ tracking_number: 'T1', status: 'delivered', invoice_number: 'MK1-1', timestamp: '2026-04-28T14:30:22.000Z' })).toMatchObject({
      consignmentId: 'T1',
      invoice: 'MK1-1',
      rawStatus: 'delivered',
    });
  });
});
