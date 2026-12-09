import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CouriersService } from './couriers.service.js';
import { SecretCryptoService } from '../crypto/secret-crypto.service.js';
import { fakeHttp } from './fake-http.spec-helper.js';

// ---------------------------------------------------------------------------
// Tiny in-memory stand-in for the Prisma calls CouriersService makes.
// ---------------------------------------------------------------------------
function matches(row: any, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, v]: [string, any]) => {
    if (k === 'OR') return (v as any[]).some((w) => matches(row, w));
    if (k === 'organizationId_provider') return row.organizationId === v.organizationId && row.provider === v.provider;
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('notIn' in v) return !v.notIn.includes(row[k]);
      if ('not' in v) return row[k] !== v.not;
      if ('lt' in v) return row[k] != null && row[k] < v.lt;
      if ('contains' in v) return String(row[k] ?? '').toLowerCase().includes(String(v.contains).toLowerCase());
    }
    return row[k] === v;
  });
}

function table(rows: any[], defaults: (d: any) => any = (d) => d, unique: string[][] = []) {
  const pick = (r: any) => (r ? { ...r } : null);
  return {
    rows,
    findUnique: async ({ where }: any) => pick(rows.find((r) => matches(r, where))),
    findFirst: async ({ where }: any) => pick(rows.find((r) => matches(r, where))),
    findMany: async ({ where }: any = {}) => rows.filter((r) => matches(r, where)).map(pick),
    count: async ({ where }: any = {}) => rows.filter((r) => matches(r, where)).length,
    create: async ({ data }: any) => {
      const row = defaults({ id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data });
      for (const cols of unique) {
        if (rows.some((r) => cols.every((c) => r[c] != null && r[c] === row[c]))) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
      }
      rows.push(row);
      return pick(row);
    },
    update: async ({ where, data, include }: any) => {
      const row = rows.find((r) => matches(r, where));
      if (!row) throw new Error('not found');
      Object.assign(row, data, { updatedAt: new Date() });
      const out = pick(row);
      if (include?.buyer) out.buyer = { phone: '01711223344' };
      if (include?.organization) out.organization = { name: 'Shop' };
      return out;
    },
    upsert: async ({ where, create, update }: any) => {
      const row = rows.find((r) => matches(r, where));
      if (row) {
        Object.assign(row, update);
        return pick(row);
      }
      const n = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...create };
      rows.push(n);
      return pick(n);
    },
    delete: async ({ where }: any) => {
      const i = rows.findIndex((r) => matches(r, where));
      return rows.splice(i, 1)[0];
    },
    deleteMany: async ({ where }: any) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], where)) rows.splice(i, 1);
      return { count: before - rows.length };
    },
  };
}

const VENDOR = { userId: 'vendor-1', role: 'VENDOR' };
const OTHER = { userId: 'vendor-2', role: 'VENDOR' };
const BUYER = { userId: 'buyer-1', role: 'BUYER' };

function setup() {
  const organizations = table([{ id: 'org-1', ownerUserId: 'vendor-1', name: 'Shop' }]);
  const orders = table([
    {
      id: '0f8fad5b-d9cb-469f-a165-70867728950e',
      buyerId: 'buyer-1',
      recipientId: null,
      isGift: false,
      organizationId: 'org-1',
      status: 'CONFIRMED',
      paymentMethod: 'CASH_ON_DELIVERY',
      paymentVerification: 'NOT_SUBMITTED',
      requiresPrescription: false,
      prescriptionStatus: 'NOT_REQUIRED',
      deliveryAddressText: 'Village Road, Muktagacha, Mymensingh',
    },
  ]);
  const courierAccounts = table([]);
  const shipments = table(
    [],
    (d) => ({ events: [], status: 'PENDING', consignmentId: null, trackingCode: null, deliveredAt: null, credentialSource: 'SHOP', ...d }),
    [['invoice'], ['provider', 'consignmentId']],
  );
  const order = orders.rows[0];
  const shipFind = shipments.findUnique;
  shipments.findUnique = async (args: any) => {
    const r = await shipFind(args);
    if (r && args.include?.organization) {
      r.organization = { ownerUserId: organizations.rows.find((o) => o.id === r.organizationId)?.ownerUserId };
    }
    return r;
  };
  const prisma: any = {
    organization: organizations,
    courierAccount: courierAccounts,
    shipment: shipments,
    order: {
      ...orders,
      findUnique: async ({ where }: any) => {
        const o = orders.rows.find((r) => r.id === where.id);
        if (!o) return null;
        return {
          ...o,
          items: [
            { price: 500, quantity: 2, product: { name: 'Rice 5kg' } },
            { price: 150, quantity: 1, product: { name: 'Oil' } },
          ],
          buyer: { fullName: 'Rahim Uddin', phone: '+8801711223344', area: 'Muktagacha', ward: '3' },
          recipient: null,
          organization: { id: 'org-1', ownerUserId: 'vendor-1', name: 'Shop' },
        };
      },
    },
  };
  const crypto = new SecretCryptoService();
  process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  crypto.onModuleInit();
  const notified: any[] = [];
  const notifications: any = { notifyOrderStatusChanged: async (o: any) => void notified.push(o) };
  const svc = new CouriersService(prisma, crypto, notifications);
  return { svc, prisma, order, notified, crypto };
}

const ENV_KEYS = ['STEADFAST_API_KEY', 'STEADFAST_SECRET_KEY', 'PATHAO_CLIENT_ID', 'PATHAO_CLIENT_SECRET', 'PATHAO_USERNAME', 'PATHAO_PASSWORD', 'REDX_API_TOKEN', 'COURIER_WEBHOOK_SECRET', 'COURIER_PLATFORM_FALLBACK'];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  ENV_KEYS.forEach((k) => delete process.env[k]);
});
afterEach(() => {
  ENV_KEYS.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
});

async function connectSteadfast(t: ReturnType<typeof setup>) {
  const { http } = fakeHttp([{ match: 'get_balance', body: { status: 200, current_balance: 100 } }]);
  t.svc.http = http;
  return t.svc.connect('org-1', VENDOR, { provider: 'STEADFAST', credentials: { apiKey: 'sf-api-key-1234', secretKey: 'sf-secret-5678' } });
}

const shipDto = {
  provider: 'STEADFAST' as const,
  recipientName: 'Rahim Uddin',
  recipientPhone: '+880 1711-223344',
  recipientAddress: 'Village Road, Muktagacha, Mymensingh',
};

describe('CouriersService — no credentials', () => {
  it('refuses to send when nothing is configured (and makes no HTTP call)', async () => {
    const t = setup();
    const { http, calls } = fakeHttp([]);
    t.svc.http = http;
    await expect(t.svc.createShipment(t.order.id, VENDOR, shipDto)).rejects.toThrow(/not connected/i);
    expect(calls).toHaveLength(0);
    expect(t.prisma.shipment.rows).toHaveLength(0);
  });

  it('does not let a shop silently use the platform account unless allowed', async () => {
    const t = setup();
    process.env.STEADFAST_API_KEY = 'platform-key';
    process.env.STEADFAST_SECRET_KEY = 'platform-secret';
    await expect(t.svc.resolveContext('org-1', 'STEADFAST', VENDOR)).rejects.toThrow(/not connected/i);
    process.env.COURIER_PLATFORM_FALLBACK = 'true';
    const r = await t.svc.resolveContext('org-1', 'STEADFAST', VENDOR);
    expect(r.source).toBe('PLATFORM');
    const admin = await (async () => {
      process.env.COURIER_PLATFORM_FALLBACK = 'false';
      return t.svc.resolveContext('org-1', 'STEADFAST', { userId: 'a', role: 'ADMIN' });
    })();
    expect(admin.source).toBe('PLATFORM');
  });
});

describe('CouriersService — accounts', () => {
  it('tests keys before saving, stores them encrypted, never returns them', async () => {
    const t = setup();
    const res = await connectSteadfast(t);
    const row = t.prisma.courierAccount.rows[0];
    expect(row.credentialsEnc).not.toContain('sf-secret-5678');
    expect(JSON.parse(t.crypto.decrypt(row.credentialsEnc))).toEqual({ apiKey: 'sf-api-key-1234', secretKey: 'sf-secret-5678' });
    expect(JSON.stringify(res)).not.toContain('sf-secret-5678');
    expect(JSON.stringify(res)).not.toContain('credentialsEnc');
    expect(res.account.keyHint).toBe('••••1234');
    expect(res.account.webhookToken).toHaveLength(48);
  });

  it('does not save keys the courier rejects', async () => {
    const t = setup();
    const { http } = fakeHttp([{ match: 'get_balance', status: 401, body: { status: 401, attempts_left: 8 } }]);
    t.svc.http = http;
    await expect(
      t.svc.connect('org-1', VENDOR, { provider: 'STEADFAST', credentials: { apiKey: 'bad', secretKey: 'bad' } }),
    ).rejects.toThrow(/rejected/i);
    expect(t.prisma.courierAccount.rows).toHaveLength(0);
  });

  it('blocks other vendors from a shop', async () => {
    const t = setup();
    await expect(t.svc.listAccounts('org-1', OTHER)).rejects.toThrow(/not your shop/i);
    await expect(t.svc.createShipment(t.order.id, OTHER, shipDto)).rejects.toThrow(/not your order/i);
  });
});

describe('CouriersService — shipments', () => {
  it('prefills COD = order total for cash-on-delivery and normalises the phone', async () => {
    const t = setup();
    const p = await t.svc.prefill(t.order.id, VENDOR);
    expect(p.codAmount).toBe(1150);
    expect(p.recipientPhone).toBe('01711223344');
    expect(p.recipientAddress).toContain('Muktagacha');
    t.order.paymentMethod = 'WALLET';
    expect((await t.svc.prefill(t.order.id, VENDOR)).codAmount).toBe(0);
    t.order.paymentMethod = 'BKASH';
    t.order.paymentVerification = 'PENDING_VERIFICATION';
    expect((await t.svc.prefill(t.order.id, VENDOR)).codAmount).toBe(1150); // not proven paid yet
    t.order.paymentVerification = 'VERIFIED';
    expect((await t.svc.prefill(t.order.id, VENDOR)).codAmount).toBe(0);
  });

  it('rejects an invalid BD phone before calling the courier', async () => {
    const t = setup();
    await connectSteadfast(t);
    const { http, calls } = fakeHttp([]);
    t.svc.http = http;
    await expect(t.svc.createShipment(t.order.id, VENDOR, { ...shipDto, recipientPhone: '12345' })).rejects.toThrow(/mobile number/i);
    expect(calls).toHaveLength(0);
  });

  it('books a parcel, stores ids, marks the order as courier delivery, and blocks a duplicate', async () => {
    const t = setup();
    await connectSteadfast(t);
    const { http, calls } = fakeHttp([
      { method: 'POST', match: 'create_order', body: { status: 200, consignment: { consignment_id: 555, tracking_code: 'TRK555', status: 'in_review' } } },
    ]);
    t.svc.http = http;
    const s = await t.svc.createShipment(t.order.id, VENDOR, shipDto);
    expect(calls[0].body).toMatchObject({ recipient_phone: '01711223344', cod_amount: 1150, invoice: 'MK0F8FAD5BD9-1' });
    expect(s).toMatchObject({ consignmentId: '555', trackingCode: 'TRK555', status: 'PENDING', provider: 'STEADFAST', codAmount: 1150 });
    expect(s.trackingUrl).toContain('TRK555');
    expect(t.order.deliveryMethod).toBe('COURIER');
    await expect(t.svc.createShipment(t.order.id, VENDOR, shipDto)).rejects.toThrow(/already has an active/i);
    expect(calls).toHaveLength(1);
  });

  it('removes the reservation when the courier rejects the parcel, so the vendor can retry', async () => {
    const t = setup();
    await connectSteadfast(t);
    const { http } = fakeHttp([{ method: 'POST', match: 'create_order', status: 422, body: { message: 'Invalid address' } }]);
    t.svc.http = http;
    await expect(t.svc.createShipment(t.order.id, VENDOR, shipDto)).rejects.toThrow(/invalid address/i);
    expect(t.prisma.shipment.rows).toHaveLength(0);
  });

  it('refuses to send a cancelled or completed order', async () => {
    const t = setup();
    await connectSteadfast(t);
    t.order.status = 'CANCELLED';
    await expect(t.svc.createShipment(t.order.id, VENDOR, shipDto)).rejects.toThrow(/cancelled/i);
  });
});

describe('CouriersService — status updates, webhooks, idempotency', () => {
  async function booked() {
    const t = setup();
    const acc = await connectSteadfast(t);
    const { http } = fakeHttp([
      { method: 'POST', match: 'create_order', body: { status: 200, consignment: { consignment_id: 777, tracking_code: 'TRK777', status: 'in_review' } } },
    ]);
    t.svc.http = http;
    const s = await t.svc.createShipment(t.order.id, VENDOR, shipDto);
    return { t, s, token: acc.account.webhookToken as string };
  }

  it('rejects webhooks with a missing or wrong secret and changes nothing', async () => {
    const { t, s } = await booked();
    await expect(t.svc.handleWebhook('STEADFAST', [undefined], { consignment_id: 777, status: 'delivered' })).rejects.toThrow(/invalid webhook/i);
    await expect(t.svc.handleWebhook('STEADFAST', ['x'.repeat(48)], { consignment_id: 777, status: 'delivered' })).rejects.toThrow();
    expect(t.prisma.shipment.rows[0].status).toBe('PENDING');
    expect(t.order.status).toBe('CONFIRMED');
    expect(s.id).toBeTruthy();
  });

  it("a shop's webhook token cannot be used for another courier", async () => {
    const { t, token } = await booked();
    await expect(t.svc.handleWebhook('PATHAO', [token], { consignment_id: '777', event: 'order.delivered' })).rejects.toThrow();
  });

  it('applies a delivered webhook once: order COMPLETED, buyer notified once, duplicates ignored', async () => {
    const { t, token } = await booked();
    const body = { consignment_id: 777, invoice: 'MK0F8FAD5BD9-1', status: 'delivered', updated_at: '2026-12-09 12:00:00' };
    const r1 = await t.svc.handleWebhook('STEADFAST', [`Bearer ${token}`], body);
    const r2 = await t.svc.handleWebhook('STEADFAST', [token], body); // duplicate delivery
    expect(r1).toMatchObject({ ok: true, status: 'DELIVERED' });
    expect(r2).toMatchObject({ ok: true, status: 'DELIVERED' });
    const row = t.prisma.shipment.rows[0];
    expect(row.events.filter((e: any) => e.rawStatus === 'delivered')).toHaveLength(1);
    expect(row.deliveredAt).toBeInstanceOf(Date);
    expect(t.order.status).toBe('COMPLETED');
    expect(t.notified).toHaveLength(1);
  });

  it('never downgrades a final status with a late, out-of-order update', async () => {
    const { t, token } = await booked();
    await t.svc.handleWebhook('STEADFAST', [token], { consignment_id: 777, status: 'delivered', updated_at: '2026-12-09 12:00:00' });
    await t.svc.handleWebhook('STEADFAST', [token], { consignment_id: 777, status: 'pending', updated_at: '2026-12-09 09:00:00' });
    expect(t.prisma.shipment.rows[0].status).toBe('DELIVERED');
    expect(t.order.status).toBe('COMPLETED');
    const evs = t.prisma.shipment.rows[0].events.map((e: any) => e.rawStatus);
    expect(evs.indexOf('pending')).toBeLessThan(evs.indexOf('delivered')); // timeline stays chronological
  });

  it('moves the order to OUT_FOR_DELIVERY on transit, and never auto-cancels on return', async () => {
    const { t, token } = await booked();
    await t.svc.handleWebhook('STEADFAST', [token], { consignment_id: 777, status: 'pending' });
    expect(t.order.status).toBe('OUT_FOR_DELIVERY');
    await t.svc.handleWebhook('STEADFAST', [token], { consignment_id: 777, status: 'cancelled' });
    expect(t.prisma.shipment.rows[0].status).toBe('CANCELLED');
    expect(t.order.status).toBe('OUT_FOR_DELIVERY'); // a human decides about stock/refunds
  });

  it('ignores parcels that belong to another shop', async () => {
    const { t, token } = await booked();
    t.prisma.shipment.rows[0].organizationId = 'org-other';
    const r = await t.svc.handleWebhook('STEADFAST', [token], { consignment_id: 777, status: 'delivered' });
    expect(r).toMatchObject({ ok: false, reason: 'unknown parcel' });
    expect(t.order.status).toBe('CONFIRMED');
  });

  it('accepts the platform COURIER_WEBHOOK_SECRET only for platform-booked parcels', async () => {
    const { t } = await booked();
    process.env.COURIER_WEBHOOK_SECRET = 'platform-webhook-secret-0123456789';
    const r = await t.svc.handleWebhook('STEADFAST', ['platform-webhook-secret-0123456789'], { consignment_id: 777, status: 'delivered' });
    expect(r).toMatchObject({ ok: false }); // this parcel was booked on the SHOP account
    t.prisma.shipment.rows[0].credentialSource = 'PLATFORM';
    const r2 = await t.svc.handleWebhook('STEADFAST', ['platform-webhook-secret-0123456789'], { consignment_id: 777, status: 'delivered' });
    expect(r2).toMatchObject({ ok: true, status: 'DELIVERED' });
  });

  it('Pathao handshake is acknowledged without touching data', async () => {
    const t = setup();
    process.env.COURIER_WEBHOOK_SECRET = 'platform-webhook-secret-0123456789';
    const r = await t.svc.handleWebhook('PATHAO', ['platform-webhook-secret-0123456789'], { event: 'webhook_integration' });
    expect(r).toEqual({ ok: true, handshake: true });
  });

  it('poll sync updates status through the provider', async () => {
    const { t } = await booked();
    const { http, calls } = fakeHttp([{ match: 'status_by_cid/777', body: { status: 200, delivery_status: 'hold' } }]);
    t.svc.http = http;
    // just booked = recently synced -> skipped; stale -> polled
    expect(await t.svc.syncActiveShipments()).toMatchObject({ checked: 0 });
    expect(calls).toHaveLength(0);
    t.prisma.shipment.rows[0].lastSyncedAt = new Date(Date.now() - 60 * 60 * 1000);
    const res = await t.svc.syncActiveShipments();
    expect(res).toMatchObject({ checked: 1, failed: 0 });
    expect(calls).toHaveLength(1);
    expect(t.prisma.shipment.rows[0].status).toBe('ON_HOLD');
  });

  it('buyer sees a reduced shipment view without internal fields', async () => {
    const { t } = await booked();
    const list = await t.svc.listForOrder(t.order.id, BUYER);
    expect(list[0]).toMatchObject({ provider: 'STEADFAST', trackingCode: 'TRK777', status: 'PENDING' });
    expect(list[0]).not.toHaveProperty('courierAccountId');
    expect(list[0]).not.toHaveProperty('recipientPhone');
    await expect(t.svc.listForOrder(t.order.id, OTHER)).rejects.toThrow();
  });

  it('Steadfast has no cancel API — the vendor is told to use the panel', async () => {
    const { t, s } = await booked();
    await expect(t.svc.cancel(s.id, VENDOR)).rejects.toThrow(/no cancel api/i);
  });
});
