import {
  CourierApiError,
  type CachedToken,
  type CourierProvider,
  type CreateShipmentInput,
  type CreateShipmentResult,
  type LocationOption,
  type PathaoCredentials,
  type ProviderContext,
  type QuoteInput,
  type QuoteResult,
  type ShipmentRef,
  type ShipmentStatusValue,
  type StatusResult,
  type TestResult,
  type WebhookUpdate,
} from '../courier.types.js';
import { callJson, extractMessage, last4, normalizeSlug, str } from '../courier-http.js';

// Pathao Courier merchant ("Aladdin") API. Docs: research.md §2.
// OAuth2 password grant -> bearer token (cached, refreshed, retried once on 401).
export const PATHAO_PRODUCTION_URL = 'https://api-hermes.pathao.com';
export const PATHAO_SANDBOX_URL = 'https://courier-api-sandbox.pathao.com';

// Refresh this long before the token actually expires.
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

const STATUS_MAP: Record<string, ShipmentStatusValue> = {
  pending: 'PENDING',
  order_created: 'PENDING',
  order_updated: 'PENDING',
  created: 'PENDING',
  updated: 'PENDING',
  pickup_requested: 'PENDING',
  assigned: 'PENDING',
  assigned_for_pickup: 'PENDING',
  picked: 'PICKED_UP',
  at_the_sorting_hub: 'IN_TRANSIT',
  in_transit: 'IN_TRANSIT',
  received_at_last_mile_hub: 'IN_TRANSIT',
  assigned_for_delivery: 'OUT_FOR_DELIVERY',
  out_for_delivery: 'OUT_FOR_DELIVERY',
  delivered: 'DELIVERED',
  payment_invoice: 'DELIVERED',
  paid: 'DELIVERED',
  partial_delivery: 'PARTIAL_DELIVERED',
  partial_delivered: 'PARTIAL_DELIVERED',
  on_hold: 'ON_HOLD',
  delivery_failed: 'ON_HOLD',
  pickup_failed: 'ON_HOLD',
  returning: 'RETURNING',
  return: 'RETURNED',
  returned: 'RETURNED',
  paid_return: 'RETURNED',
  exchange: 'DELIVERED',
  exchanged: 'DELIVERED',
  cancelled: 'CANCELLED',
  pickup_cancelled: 'CANCELLED',
};

// Pathao webhook `event` -> status slug (from Pathao's official
// WooCommerce plugin $orderEventsStatusMap).
const EVENT_STATUS: Record<string, string> = {
  'order.created': 'Order_Created',
  'order.updated': 'Order_Updated',
  'order.pickup-requested': 'Pickup_Requested',
  'order.assigned-for-pickup': 'Assigned_for_Pickup',
  'order.picked': 'Picked',
  'order.pickup-failed': 'Pickup_Failed',
  'order.pickup-cancelled': 'Pickup_Cancelled',
  'order.at-the-sorting-hub': 'At_the_Sorting_HUB',
  'order.in-transit': 'In_Transit',
  'order.received-at-last-mile-hub': 'Received_at_Last_Mile_HUB',
  'order.assigned-for-delivery': 'Assigned_for_Delivery',
  'order.delivered': 'Delivered',
  'order.partial-delivery': 'Partial_Delivery',
  'order.returned': 'Return',
  'order.delivery-failed': 'Delivery_Failed',
  'order.on-hold': 'On_Hold',
  'order.paid-return': 'paid_return',
  'order.exchanged': 'exchange',
  'order.paid': 'Payment_Invoice',
};

// Header Pathao requires in our webhook RESPONSE (fixed value published on
// the Pathao merchant panel and hard-coded in their own plugin).
export const PATHAO_WEBHOOK_RESPONSE_HEADER = 'X-Pathao-Merchant-Webhook-Integration-Secret';
export const PATHAO_WEBHOOK_RESPONSE_VALUE = 'f3992ecc-59da-4cbe-a049-a13da2018d51';

export class PathaoProvider implements CourierProvider {
  readonly id = 'PATHAO' as const;
  readonly label = 'Pathao Courier';
  readonly capabilities = { cancel: false, quote: true, locations: true, sandbox: true };
  readonly credentialFields = [
    { key: 'clientId', label: 'Client ID', secret: false },
    { key: 'clientSecret', label: 'Client secret', secret: true },
    { key: 'username', label: 'Pathao merchant login email', secret: false },
    { key: 'password', label: 'Pathao merchant password', secret: true },
  ];

  // In-memory cache for when no TokenStore is provided (platform account).
  private memTokens = new Map<string, CachedToken>();

  validateCredentials(raw: Record<string, unknown>): PathaoCredentials {
    const c: PathaoCredentials = {
      clientId: str(raw.clientId),
      clientSecret: str(raw.clientSecret),
      username: str(raw.username),
      password: str(raw.password),
    };
    if (!c.clientId || !c.clientSecret || !c.username || !c.password) {
      throw new CourierApiError(
        'Pathao needs Client ID, Client secret, and your merchant login email + password.',
        400,
      );
    }
    const baseUrl = str(raw.baseUrl);
    if (baseUrl) {
      if (baseUrl !== PATHAO_PRODUCTION_URL && baseUrl !== PATHAO_SANDBOX_URL) {
        throw new CourierApiError('Unknown Pathao server address.', 400);
      }
      c.baseUrl = baseUrl;
    }
    return c;
  }

  keyHint(creds: PathaoCredentials): string {
    return last4(creds.clientId);
  }

  private base(ctx: ProviderContext): string {
    return ((ctx.credentials as PathaoCredentials).baseUrl || PATHAO_PRODUCTION_URL).replace(/\/+$/, '');
  }

  private memKey(ctx: ProviderContext): string {
    const c = ctx.credentials as PathaoCredentials;
    return `${this.base(ctx)}|${c.clientId}|${c.username}`;
  }

  private async readToken(ctx: ProviderContext): Promise<CachedToken | null> {
    if (ctx.tokenStore) return ctx.tokenStore.get();
    return this.memTokens.get(this.memKey(ctx)) ?? null;
  }

  private async saveToken(ctx: ProviderContext, t: CachedToken) {
    if (ctx.tokenStore) await ctx.tokenStore.set(t);
    else this.memTokens.set(this.memKey(ctx), t);
  }

  private async issueToken(ctx: ProviderContext, refreshToken?: string): Promise<CachedToken> {
    const c = ctx.credentials as PathaoCredentials;
    const body = refreshToken
      ? { client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken }
      : {
          client_id: c.clientId,
          client_secret: c.clientSecret,
          grant_type: 'password',
          username: c.username,
          password: c.password,
        };
    const res = await callJson(ctx.http, `${this.base(ctx)}/aladdin/api/v1/issue-token`, {
      method: 'POST',
      body,
    });
    if (!res.ok || !res.data?.access_token) {
      throw new CourierApiError(
        refreshToken
          ? 'Pathao refresh token expired.'
          : 'Pathao login failed - check Client ID, Client secret, email and password.',
        res.status || 401,
        res.data,
      );
    }
    const expiresIn = Number(res.data.expires_in) || 432000;
    const token: CachedToken = {
      accessToken: res.data.access_token,
      refreshToken: res.data.refresh_token ?? refreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
    };
    await this.saveToken(ctx, token);
    return token;
  }

  // Valid token: cached -> refresh -> password grant.
  async getAccessToken(ctx: ProviderContext, forceNew = false): Promise<string> {
    const cached = forceNew ? null : await this.readToken(ctx);
    if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return cached.accessToken;
    const refresh = cached?.refreshToken ?? (forceNew ? (await this.readToken(ctx))?.refreshToken : undefined);
    if (refresh) {
      try {
        return (await this.issueToken(ctx, refresh)).accessToken;
      } catch {
        // fall through to a full login
      }
    }
    return (await this.issueToken(ctx)).accessToken;
  }

  // Authenticated call; on 401 gets a brand-new token and retries once.
  private async authed(
    ctx: ProviderContext,
    path: string,
    opts: { method?: 'GET' | 'POST'; body?: unknown } = {},
  ) {
    let token = await this.getAccessToken(ctx);
    let res = await callJson(ctx.http, `${this.base(ctx)}/aladdin/api/v1${path}`, {
      ...opts,
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      token = await this.getAccessToken(ctx, true);
      res = await callJson(ctx.http, `${this.base(ctx)}/aladdin/api/v1${path}`, {
        ...opts,
        headers: { Authorization: `Bearer ${token}` },
      });
    }
    return res;
  }

  async listStores(ctx: ProviderContext): Promise<LocationOption[]> {
    const res = await this.authed(ctx, '/stores');
    if (!res.ok) throw new CourierApiError(extractMessage(res.data, 'Could not load Pathao stores.'), res.status, res.data);
    const rows: any[] = res.data?.data?.data ?? [];
    return rows.map((s) => ({
      id: s.store_id,
      name: str(s.store_name),
      extra: { isActive: !!s.is_active, isDefault: !!s.is_default_store, cityId: s.city_id, zoneId: s.zone_id },
    }));
  }

  async listCities(ctx: ProviderContext): Promise<LocationOption[]> {
    const res = await this.authed(ctx, '/city-list');
    if (!res.ok) throw new CourierApiError(extractMessage(res.data, 'Could not load Pathao cities.'), res.status, res.data);
    return ((res.data?.data?.data ?? []) as any[])
      .map((c) => ({ id: c.city_id, name: str(c.city_name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listZones(ctx: ProviderContext, cityId: number): Promise<LocationOption[]> {
    const res = await this.authed(ctx, `/cities/${Number(cityId)}/zone-list`);
    if (!res.ok) throw new CourierApiError(extractMessage(res.data, 'Could not load Pathao zones.'), res.status, res.data);
    return ((res.data?.data?.data ?? []) as any[]).map((z) => ({ id: z.zone_id, name: str(z.zone_name) }));
  }

  async listAreas(ctx: ProviderContext, zoneId: number): Promise<LocationOption[]> {
    const res = await this.authed(ctx, `/zones/${Number(zoneId)}/area-list`);
    if (!res.ok) throw new CourierApiError(extractMessage(res.data, 'Could not load Pathao areas.'), res.status, res.data);
    return ((res.data?.data?.data ?? []) as any[]).map((a) => ({
      id: a.area_id,
      name: str(a.area_name),
      extra: { homeDelivery: a.home_delivery_available !== false },
    }));
  }

  async testConnection(ctx: ProviderContext): Promise<TestResult> {
    try {
      const stores = await this.listStores(ctx);
      const active = stores.filter((s) => s.extra?.isActive);
      return {
        ok: true,
        message:
          active.length > 0
            ? `Connected. ${active.length} active Pathao store(s) found.`
            : 'Connected, but your Pathao account has no active store yet - create one in the Pathao merchant panel.',
        details: { stores },
      };
    } catch (e: any) {
      return { ok: false, message: e?.message ?? 'Pathao connection failed.' };
    }
  }

  private resolveStore(ctx: ProviderContext, storeId?: string | null): number {
    const id = Number(storeId || ctx.defaultStoreId);
    if (!id) {
      throw new CourierApiError(
        'Choose which Pathao store the parcel is picked up from (Settings → Courier delivery).',
        400,
      );
    }
    return id;
  }

  static clampWeight(kg?: number): number {
    const w = Number(kg) || 0.5;
    return Math.min(10, Math.max(0.5, Math.round(w * 100) / 100));
  }

  async createShipment(ctx: ProviderContext, input: CreateShipmentInput): Promise<CreateShipmentResult> {
    const body: Record<string, unknown> = {
      store_id: this.resolveStore(ctx, input.storeId),
      merchant_order_id: input.invoice,
      recipient_name: input.recipientName.slice(0, 100),
      recipient_phone: input.recipientPhone,
      recipient_address: input.recipientAddress.slice(0, 220),
      delivery_type: 48,
      item_type: 2,
      item_quantity: Math.max(1, Math.round(input.itemQuantity ?? 1)),
      item_weight: PathaoProvider.clampWeight(input.weightKg),
      amount_to_collect: Math.max(0, Math.round(input.codAmount)),
    };
    if (input.cityId) body.recipient_city = Number(input.cityId);
    if (input.zoneId) body.recipient_zone = Number(input.zoneId);
    if (input.areaId) body.recipient_area = Number(input.areaId);
    if (input.itemDescription) body.item_description = input.itemDescription.slice(0, 250);
    if (input.note) body.special_instruction = input.note.slice(0, 250);

    const res = await this.authed(ctx, '/orders', { method: 'POST', body });
    const d = res.data?.data;
    if (!res.ok || !d?.consignment_id) {
      throw new CourierApiError(extractMessage(res.data, 'Pathao could not create the parcel.'), res.status, res.data);
    }
    const raw = str(d.order_status) || 'Pending';
    return {
      consignmentId: String(d.consignment_id),
      trackingCode: String(d.consignment_id),
      rawStatus: raw,
      status: this.mapStatus(raw),
      deliveryCharge: d.delivery_fee != null ? Number(d.delivery_fee) : null,
      raw: res.data,
    };
  }

  async getStatus(ctx: ProviderContext, ref: ShipmentRef): Promise<StatusResult> {
    if (!ref.consignmentId) throw new CourierApiError('No Pathao consignment id to check.', 400);
    const res = await this.authed(ctx, `/orders/${encodeURIComponent(ref.consignmentId)}/info`);
    const d = res.data?.data;
    const raw = str(d?.order_status_slug || d?.order_status);
    if (!res.ok || !raw) {
      throw new CourierApiError(extractMessage(res.data, 'Pathao did not return a status.'), res.status, res.data);
    }
    return { rawStatus: raw, status: this.mapStatus(raw), updatedAt: d.updated_at ?? null };
  }

  async quote(ctx: ProviderContext, input: QuoteInput): Promise<QuoteResult> {
    if (!input.cityId || !input.zoneId) {
      throw new CourierApiError('Pick the city and zone to get a Pathao price.', 400);
    }
    const res = await this.authed(ctx, '/merchant/price-plan', {
      method: 'POST',
      body: {
        store_id: this.resolveStore(ctx, input.storeId),
        item_type: 2,
        delivery_type: 48,
        item_weight: PathaoProvider.clampWeight(input.weightKg),
        recipient_city: Number(input.cityId),
        recipient_zone: Number(input.zoneId),
      },
    });
    const d = res.data?.data;
    if (!res.ok || d?.final_price == null) {
      throw new CourierApiError(extractMessage(res.data, 'Pathao did not return a price.'), res.status, res.data);
    }
    const pct = d.cod_percentage != null ? Number(d.cod_percentage) : null;
    return {
      deliveryCharge: Number(d.final_price),
      codPercentage: pct,
      codCharge: pct != null && input.codAmount ? Math.round(input.codAmount * pct * 100) / 100 : null,
      raw: d,
    };
  }

  mapStatus(raw: string): ShipmentStatusValue {
    return STATUS_MAP[normalizeSlug(raw)] ?? 'UNKNOWN';
  }

  parseWebhook(body: any): WebhookUpdate {
    const b = body ?? {};
    const event = str(b.event);
    if (event === 'webhook_integration') return { isHandshake: true };
    const raw = str(b.order_status) || EVENT_STATUS[event] || null;
    return {
      consignmentId: b.consignment_id ? String(b.consignment_id) : null,
      invoice: b.merchant_order_id ? String(b.merchant_order_id) : null,
      rawStatus: raw,
      eventTime: b.timestamp ? String(b.timestamp) : b.updated_at ? String(b.updated_at) : null,
      deliveryCharge: b.delivery_fee != null ? Number(b.delivery_fee) : null,
      message: event || null,
      // store.created / store.updated carry no parcel - ignore.
      isHandshake: event.startsWith('store.'),
    };
  }

  trackingUrl(ref: ShipmentRef & { recipientPhone?: string | null }): string | null {
    if (!ref.consignmentId) return null;
    const q = new URLSearchParams({ consignment_id: ref.consignmentId });
    if (ref.recipientPhone) q.set('phone', ref.recipientPhone);
    return `https://merchant.pathao.com/tracking?${q.toString()}`;
  }
}
