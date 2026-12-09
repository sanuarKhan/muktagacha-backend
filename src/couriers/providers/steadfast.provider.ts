import {
  CourierApiError,
  type CourierProvider,
  type CreateShipmentInput,
  type CreateShipmentResult,
  type ProviderContext,
  type ShipmentRef,
  type ShipmentStatusValue,
  type SteadfastCredentials,
  type StatusResult,
  type TestResult,
  type WebhookUpdate,
} from '../courier.types.js';
import { callJson, extractMessage, last4, normalizeSlug, str } from '../courier-http.js';

// Steadfast Courier (Packzy). Docs: muktagacha-docs/couriers/research.md §1.
// Auth = two static headers. No sandbox exists - every call is live, so the
// test-connection call is the read-only balance endpoint.
export const STEADFAST_BASE_URL = 'https://portal.packzy.com/api/v1';

const STATUS_MAP: Record<string, ShipmentStatusValue> = {
  in_review: 'PENDING',
  pending: 'IN_TRANSIT',
  hold: 'ON_HOLD',
  // *_approval_pending = rider's report not yet audited by Steadfast;
  // provisional, never treated as final.
  delivered_approval_pending: 'OUT_FOR_DELIVERY',
  partial_delivered_approval_pending: 'OUT_FOR_DELIVERY',
  cancelled_approval_pending: 'RETURNING',
  unknown_approval_pending: 'UNKNOWN',
  delivered: 'DELIVERED',
  partial_delivered: 'PARTIAL_DELIVERED',
  cancelled: 'CANCELLED',
  exceptional: 'UNKNOWN',
  unknown: 'UNKNOWN',
};

export class SteadfastProvider implements CourierProvider {
  readonly id = 'STEADFAST' as const;
  readonly label = 'Steadfast Courier';
  readonly capabilities = { cancel: false, quote: false, locations: false, sandbox: false };
  readonly credentialFields = [
    { key: 'apiKey', label: 'API key', secret: false },
    { key: 'secretKey', label: 'Secret key', secret: true },
  ];

  validateCredentials(raw: Record<string, unknown>): SteadfastCredentials {
    const apiKey = str(raw.apiKey);
    const secretKey = str(raw.secretKey);
    if (!apiKey || !secretKey) {
      throw new CourierApiError('Steadfast needs both the API key and the Secret key.', 400);
    }
    return { apiKey, secretKey };
  }

  keyHint(creds: SteadfastCredentials): string {
    return last4(creds.apiKey);
  }

  private headers(ctx: ProviderContext): Record<string, string> {
    const c = ctx.credentials as SteadfastCredentials;
    return { 'Api-Key': c.apiKey, 'Secret-Key': c.secretKey };
  }

  private fail(status: number, data: any, fallback: string): never {
    if (status === 401) {
      throw new CourierApiError(
        'Steadfast rejected the API key / Secret key. Check them in your Steadfast panel.',
        401,
        data,
      );
    }
    if (status === 429) {
      throw new CourierApiError('Steadfast says too many requests - wait a minute and retry.', 429, data);
    }
    throw new CourierApiError(extractMessage(data, fallback), status, data);
  }

  async testConnection(ctx: ProviderContext): Promise<TestResult> {
    const res = await callJson(ctx.http, `${STEADFAST_BASE_URL}/get_balance`, {
      headers: this.headers(ctx),
    });
    if (res.ok && res.data && res.data.current_balance !== undefined) {
      return {
        ok: true,
        message: `Connected. Steadfast balance: ${res.data.current_balance} BDT`,
        details: { balance: res.data.current_balance },
      };
    }
    if (res.status === 401) {
      const left = res.data?.attempts_left;
      return {
        ok: false,
        message:
          'Steadfast rejected these keys.' +
          (left !== undefined ? ` (${left} attempts left before Steadfast locks the API)` : ''),
      };
    }
    return { ok: false, message: extractMessage(res.data, `Steadfast returned HTTP ${res.status}`) };
  }

  async createShipment(ctx: ProviderContext, input: CreateShipmentInput): Promise<CreateShipmentResult> {
    const body: Record<string, unknown> = {
      invoice: input.invoice,
      recipient_name: input.recipientName.slice(0, 100),
      recipient_phone: input.recipientPhone,
      recipient_address: input.recipientAddress.slice(0, 250),
      cod_amount: Math.max(0, Math.round(input.codAmount)),
    };
    if (input.note) body.note = input.note;
    if (input.itemDescription) body.item_description = input.itemDescription.slice(0, 250);

    const res = await callJson(ctx.http, `${STEADFAST_BASE_URL}/create_order`, {
      method: 'POST',
      headers: this.headers(ctx),
      body,
    });
    const c = res.data?.consignment;
    if (!res.ok || !c?.consignment_id) {
      this.fail(res.status, res.data, 'Steadfast could not create the parcel.');
    }
    const raw = str(c.status) || 'in_review';
    return {
      consignmentId: String(c.consignment_id),
      trackingCode: c.tracking_code ? String(c.tracking_code) : null,
      rawStatus: raw,
      status: this.mapStatus(raw),
      deliveryCharge: null, // not returned by create_order
      raw: res.data,
    };
  }

  async getStatus(ctx: ProviderContext, ref: ShipmentRef): Promise<StatusResult> {
    let path: string;
    if (ref.consignmentId) path = `status_by_cid/${encodeURIComponent(ref.consignmentId)}`;
    else if (ref.trackingCode) path = `status_by_trackingcode/${encodeURIComponent(ref.trackingCode)}`;
    else if (ref.invoice) path = `status_by_invoice/${encodeURIComponent(ref.invoice)}`;
    else throw new CourierApiError('No Steadfast consignment id, tracking code or invoice to check.', 400);

    const res = await callJson(ctx.http, `${STEADFAST_BASE_URL}/${path}`, { headers: this.headers(ctx) });
    const raw = str(res.data?.delivery_status);
    if (!res.ok || !raw) this.fail(res.status, res.data, 'Steadfast did not return a status.');
    return { rawStatus: raw, status: this.mapStatus(raw) };
  }

  mapStatus(raw: string): ShipmentStatusValue {
    return STATUS_MAP[normalizeSlug(raw)] ?? 'UNKNOWN';
  }

  // Steadfast webhook body (field names partly unconfirmed - accept both
  // `status` and `delivery_status`).
  parseWebhook(body: any): WebhookUpdate {
    const b = body ?? {};
    return {
      consignmentId: b.consignment_id != null ? String(b.consignment_id) : null,
      trackingCode: b.tracking_code ? String(b.tracking_code) : null,
      invoice: b.invoice ? String(b.invoice) : null,
      rawStatus: str(b.status ?? b.delivery_status) || null,
      eventTime: b.updated_at ? String(b.updated_at) : null,
      deliveryCharge: b.delivery_charge != null ? Number(b.delivery_charge) : null,
      message: b.tracking_message ? String(b.tracking_message) : null,
    };
  }

  trackingUrl(ref: ShipmentRef): string | null {
    return ref.trackingCode ? `https://steadfast.com.bd/t/${encodeURIComponent(ref.trackingCode)}` : null;
  }
}
