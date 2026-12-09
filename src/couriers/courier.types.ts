// Shared types for the courier provider adapters.
//
// Every courier (Steadfast, Pathao, RedX) is wrapped in a small adapter that
// implements CourierProvider. The service layer only ever talks to this
// interface, so adding a courier = adding one adapter file.

export type CourierProviderId = 'STEADFAST' | 'PATHAO' | 'REDX';

export const COURIER_PROVIDERS: CourierProviderId[] = ['STEADFAST', 'PATHAO', 'REDX'];

export type ShipmentStatusValue =
  | 'PENDING'
  | 'PICKED_UP'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'ON_HOLD'
  | 'DELIVERED'
  | 'PARTIAL_DELIVERED'
  | 'RETURNING'
  | 'RETURNED'
  | 'CANCELLED'
  | 'UNKNOWN';

// Statuses after which the courier will not change the parcel any more -
// the background sync stops polling these.
export const FINAL_SHIPMENT_STATUSES: ShipmentStatusValue[] = [
  'DELIVERED',
  'PARTIAL_DELIVERED',
  'RETURNED',
  'CANCELLED',
];

export interface SteadfastCredentials {
  apiKey: string;
  secretKey: string;
}

export interface PathaoCredentials {
  clientId: string;
  clientSecret: string;
  username: string;
  password: string;
  // Defaults to production (https://api-hermes.pathao.com). The public
  // sandbox is https://courier-api-sandbox.pathao.com.
  baseUrl?: string;
}

export interface RedxCredentials {
  apiToken: string;
  baseUrl?: string;
}

export type CourierCredentials = SteadfastCredentials | PathaoCredentials | RedxCredentials;

// Minimal fetch signature - lets tests inject a fake without network.
export type HttpFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

export interface CachedToken {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // epoch ms
}

// Persisted, encrypted token cache (Pathao). The adapter reads/writes it;
// the service stores it on CourierAccount.tokenEnc.
export interface TokenStore {
  get(): Promise<CachedToken | null>;
  set(token: CachedToken): Promise<void>;
}

export interface ProviderContext {
  credentials: CourierCredentials;
  http: HttpFn;
  tokenStore?: TokenStore;
  defaultStoreId?: string | null;
}

export interface CreateShipmentInput {
  invoice: string; // our unique reference
  recipientName: string;
  recipientPhone: string; // already normalised 01XXXXXXXXX
  recipientAddress: string;
  codAmount: number;
  itemDescription?: string;
  note?: string;
  weightKg?: number;
  itemQuantity?: number;
  declaredValue?: number;
  // Pathao
  storeId?: string | null;
  cityId?: number;
  zoneId?: number;
  areaId?: number;
  // RedX
  deliveryAreaId?: number;
  deliveryAreaName?: string;
}

export interface CreateShipmentResult {
  consignmentId: string;
  trackingCode?: string | null;
  rawStatus?: string | null;
  status: ShipmentStatusValue;
  deliveryCharge?: number | null;
  raw?: unknown;
}

export interface ShipmentRef {
  consignmentId?: string | null;
  trackingCode?: string | null;
  invoice?: string | null;
}

export interface StatusResult {
  rawStatus: string;
  status: ShipmentStatusValue;
  updatedAt?: string | null;
  deliveryCharge?: number | null;
}

export interface QuoteInput {
  storeId?: string | null;
  cityId?: number;
  zoneId?: number;
  weightKg?: number;
  codAmount?: number;
  deliveryAreaId?: number;
  pickupAreaId?: number;
}

export interface QuoteResult {
  deliveryCharge: number;
  codCharge?: number | null;
  codPercentage?: number | null;
  raw?: unknown;
}

export interface TestResult {
  ok: boolean;
  message: string;
  details?: Record<string, unknown>;
}

export interface LocationOption {
  id: number | string;
  name: string;
  extra?: Record<string, unknown>;
}

export interface WebhookUpdate {
  consignmentId?: string | null;
  trackingCode?: string | null;
  invoice?: string | null;
  rawStatus?: string | null;
  eventTime?: string | null;
  deliveryCharge?: number | null;
  message?: string | null;
  // e.g. Pathao's "webhook_integration" handshake - nothing to update.
  isHandshake?: boolean;
}

export interface CourierCapabilities {
  cancel: boolean;
  quote: boolean;
  locations: boolean; // needs city/zone/area (Pathao) or area (RedX) picks
  sandbox: boolean;
}

export interface CourierProvider {
  readonly id: CourierProviderId;
  readonly label: string;
  readonly capabilities: CourierCapabilities;
  // Which credential fields the UI must ask for.
  readonly credentialFields: { key: string; label: string; secret: boolean; optional?: boolean }[];

  validateCredentials(raw: Record<string, unknown>): CourierCredentials;
  keyHint(creds: CourierCredentials): string;
  testConnection(ctx: ProviderContext): Promise<TestResult>;
  createShipment(ctx: ProviderContext, input: CreateShipmentInput): Promise<CreateShipmentResult>;
  getStatus(ctx: ProviderContext, ref: ShipmentRef): Promise<StatusResult>;
  cancel?(ctx: ProviderContext, ref: ShipmentRef, reason?: string): Promise<{ ok: boolean; message: string }>;
  quote?(ctx: ProviderContext, input: QuoteInput): Promise<QuoteResult>;
  mapStatus(raw: string): ShipmentStatusValue;
  parseWebhook(body: any): WebhookUpdate;
  trackingUrl(ref: ShipmentRef & { recipientPhone?: string | null }): string | null;
}

// Error with a message that is safe to show the vendor. `status` is the
// courier's HTTP status (0 = network/timeout).
export class CourierApiError extends Error {
  constructor(
    message: string,
    public readonly status: number = 0,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'CourierApiError';
  }
}

export class CourierNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CourierNotConfiguredError';
  }
}
