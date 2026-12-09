import {
  CourierApiError,
  type CourierProvider,
  type CreateShipmentInput,
  type CreateShipmentResult,
  type LocationOption,
  type ProviderContext,
  type QuoteInput,
  type QuoteResult,
  type RedxCredentials,
  type ShipmentRef,
  type ShipmentStatusValue,
  type StatusResult,
  type TestResult,
  type WebhookUpdate,
} from '../courier.types.js';
import { callJson, extractMessage, last4, normalizeSlug, str } from '../courier-http.js';

// RedX OpenAPI v1.0.0-beta. Docs: research.md §3.
// BETA: RedX's own developer page is not reachable from our server, so this
// adapter is built from third-party documentation. Verify with a RedX
// sandbox token before relying on it for real orders.
export const REDX_PRODUCTION_URL = 'https://openapi.redx.com.bd/v1.0.0-beta';
export const REDX_SANDBOX_URL = 'https://sandbox.redx.com.bd/v1.0.0-beta';

const STATUS_MAP: Record<string, ShipmentStatusValue> = {
  pickup_pending: 'PENDING',
  ready_for_delivery: 'IN_TRANSIT',
  delivery_in_progress: 'OUT_FOR_DELIVERY',
  delivered: 'DELIVERED',
  paid: 'DELIVERED',
  agent_hold: 'ON_HOLD',
  agent_area_change: 'ON_HOLD',
  agent_returning: 'RETURNING',
  returned: 'RETURNED',
  cancelled: 'CANCELLED',
};

export class RedxProvider implements CourierProvider {
  readonly id = 'REDX' as const;
  readonly label = 'RedX (beta)';
  readonly capabilities = { cancel: true, quote: true, locations: true, sandbox: true };
  readonly credentialFields = [{ key: 'apiToken', label: 'API access token', secret: true }];

  validateCredentials(raw: Record<string, unknown>): RedxCredentials {
    const apiToken = str(raw.apiToken).replace(/^Bearer\s+/i, '');
    if (!apiToken) throw new CourierApiError('RedX needs the API access token.', 400);
    const c: RedxCredentials = { apiToken };
    const baseUrl = str(raw.baseUrl);
    if (baseUrl) {
      if (baseUrl !== REDX_PRODUCTION_URL && baseUrl !== REDX_SANDBOX_URL) {
        throw new CourierApiError('Unknown RedX server address.', 400);
      }
      c.baseUrl = baseUrl;
    }
    return c;
  }

  keyHint(creds: RedxCredentials): string {
    return last4(creds.apiToken);
  }

  private base(ctx: ProviderContext) {
    return ((ctx.credentials as RedxCredentials).baseUrl || REDX_PRODUCTION_URL).replace(/\/+$/, '');
  }

  private headers(ctx: ProviderContext) {
    // RedX uses a custom header name, NOT Authorization.
    return { 'API-ACCESS-TOKEN': `Bearer ${(ctx.credentials as RedxCredentials).apiToken}` };
  }

  private fail(status: number, data: any, fallback: string): never {
    if (status === 401) throw new CourierApiError('RedX rejected the API token.', 401, data);
    throw new CourierApiError(extractMessage(data, fallback), status, data);
  }

  async testConnection(ctx: ProviderContext): Promise<TestResult> {
    const res = await callJson(ctx.http, `${this.base(ctx)}/pickup/stores`, { headers: this.headers(ctx) });
    if (res.ok) {
      const stores: any[] = res.data?.pickup_stores ?? res.data?.data ?? [];
      return {
        ok: true,
        message: `Connected to RedX${Array.isArray(stores) ? ` (${stores.length} pickup store(s))` : ''}.`,
        details: { stores },
      };
    }
    if (res.status === 401) return { ok: false, message: 'RedX rejected this token.' };
    return { ok: false, message: extractMessage(res.data, `RedX returned HTTP ${res.status}`) };
  }

  async listAreas(ctx: ProviderContext, filter: { postCode?: string; district?: string } = {}): Promise<LocationOption[]> {
    const q = new URLSearchParams();
    if (filter.postCode) q.set('post_code', filter.postCode);
    else if (filter.district) q.set('district_name', filter.district);
    const qs = q.toString();
    const res = await callJson(ctx.http, `${this.base(ctx)}/areas${qs ? `?${qs}` : ''}`, {
      headers: this.headers(ctx),
    });
    if (!res.ok) this.fail(res.status, res.data, 'Could not load RedX areas.');
    return ((res.data?.areas ?? []) as any[]).map((a) => ({
      id: a.id,
      name: str(a.name),
      extra: { postCode: a.post_code, division: a.division_name, zoneId: a.zone_id },
    }));
  }

  async createShipment(ctx: ProviderContext, input: CreateShipmentInput): Promise<CreateShipmentResult> {
    if (!input.deliveryAreaId || !input.deliveryAreaName) {
      throw new CourierApiError('Pick the RedX delivery area first.', 400);
    }
    const cod = Math.max(0, Math.round(input.codAmount));
    const body: Record<string, unknown> = {
      customer_name: input.recipientName,
      customer_phone: input.recipientPhone,
      delivery_area: input.deliveryAreaName,
      delivery_area_id: Number(input.deliveryAreaId),
      customer_address: input.recipientAddress,
      merchant_invoice_id: input.invoice,
      cash_collection_amount: String(cod),
      parcel_weight: Math.max(1, Math.round((input.weightKg ?? 0.5) * 1000)), // grams
      value: Math.max(0, Math.round(input.declaredValue ?? cod)),
    };
    if (input.note) body.instruction = input.note;
    const store = input.storeId || ctx.defaultStoreId;
    if (store) body.pickup_store_id = Number(store);

    const res = await callJson(ctx.http, `${this.base(ctx)}/parcel`, {
      method: 'POST',
      headers: this.headers(ctx),
      body,
    });
    const tid = res.data?.tracking_id;
    if (!res.ok || !tid) this.fail(res.status, res.data, 'RedX could not create the parcel.');
    return {
      consignmentId: String(tid),
      trackingCode: String(tid),
      rawStatus: 'pickup-pending',
      status: 'PENDING',
      deliveryCharge: null,
      raw: res.data,
    };
  }

  async getStatus(ctx: ProviderContext, ref: ShipmentRef): Promise<StatusResult> {
    const id = ref.consignmentId || ref.trackingCode;
    if (!id) throw new CourierApiError('No RedX tracking id to check.', 400);
    const res = await callJson(ctx.http, `${this.base(ctx)}/parcel/info/${encodeURIComponent(id)}`, {
      headers: this.headers(ctx),
    });
    const p = res.data?.parcel;
    const raw = str(p?.status);
    if (!res.ok || !raw) this.fail(res.status, res.data, 'RedX did not return a status.');
    return {
      rawStatus: raw,
      status: this.mapStatus(raw),
      deliveryCharge: p.charge != null ? Number(p.charge) : null,
    };
  }

  async cancel(ctx: ProviderContext, ref: ShipmentRef, reason?: string) {
    const id = ref.consignmentId || ref.trackingCode;
    if (!id) throw new CourierApiError('No RedX tracking id to cancel.', 400);
    const res = await callJson(ctx.http, `${this.base(ctx)}/parcels`, {
      method: 'PATCH',
      headers: this.headers(ctx),
      body: {
        entity_type: 'parcel-tracking-id',
        entity_id: id,
        update_details: { property_name: 'status', new_value: 'cancelled', reason: reason || 'Cancelled by shop' },
      },
    });
    if (!res.ok || res.data?.success === false) this.fail(res.status, res.data, 'RedX refused the cancellation.');
    return { ok: true, message: 'Cancellation sent to RedX.' };
  }

  async quote(ctx: ProviderContext, input: QuoteInput): Promise<QuoteResult> {
    if (!input.deliveryAreaId || !input.pickupAreaId) {
      throw new CourierApiError('RedX needs the delivery area and your pickup area to quote.', 400);
    }
    const q = new URLSearchParams({
      delivery_area_id: String(input.deliveryAreaId),
      pickup_area_id: String(input.pickupAreaId),
      cash_collection_amount: String(Math.max(0, Math.round(input.codAmount ?? 0))),
      weight: String(Math.max(1, Math.round((input.weightKg ?? 0.5) * 1000))),
    });
    const res = await callJson(ctx.http, `${this.base(ctx)}/charge/charge_calculator?${q}`, {
      headers: this.headers(ctx),
    });
    if (!res.ok || res.data?.deliveryCharge == null) this.fail(res.status, res.data, 'RedX did not return a price.');
    return { deliveryCharge: Number(res.data.deliveryCharge), codCharge: Number(res.data.codCharge ?? 0), raw: res.data };
  }

  mapStatus(raw: string): ShipmentStatusValue {
    return STATUS_MAP[normalizeSlug(raw)] ?? 'UNKNOWN';
  }

  parseWebhook(body: any): WebhookUpdate {
    const b = body ?? {};
    return {
      consignmentId: b.tracking_number ? String(b.tracking_number) : null,
      trackingCode: b.tracking_number ? String(b.tracking_number) : null,
      invoice: b.invoice_number ? String(b.invoice_number) : null,
      rawStatus: str(b.status) || null,
      eventTime: b.timestamp ? String(b.timestamp) : null,
      message: b.message_en ? String(b.message_en) : null,
    };
  }

  trackingUrl(ref: ShipmentRef): string | null {
    const id = ref.trackingCode || ref.consignmentId;
    return id ? `https://redx.com.bd/track-parcel/?trackingId=${encodeURIComponent(id)}` : null;
  }
}
