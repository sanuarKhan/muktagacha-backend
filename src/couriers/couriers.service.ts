import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import { SecretCryptoService } from '../crypto/secret-crypto.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  COURIER_PROVIDERS,
  CourierApiError,
  CourierNotConfiguredError,
  FINAL_SHIPMENT_STATUSES,
  type CachedToken,
  type CourierCredentials,
  type CourierProvider,
  type CourierProviderId,
  type HttpFn,
  type LocationOption,
  type ProviderContext,
  type ShipmentStatusValue,
} from './courier.types.js';
import { defaultHttp } from './courier-http.js';
import { createProviderRegistry, PathaoProvider, RedxProvider } from './providers/index.js';
import { normalizeBdPhone } from './bd-phone.js';
import type { ConnectCourierDto, CreateShipmentDto, QuoteDto } from './dto/courier.dto.js';

export type Actor = { userId: string; role: string };

type ResolvedContext = {
  provider: CourierProvider;
  ctx: ProviderContext;
  source: 'SHOP' | 'PLATFORM';
  accountId: string | null;
};

type ShipmentEvent = {
  at: string;
  rawStatus: string;
  status: ShipmentStatusValue;
  source: string;
  message?: string | null;
};

// Fields of CourierAccount that are safe to send to the browser.
const SAFE_ACCOUNT_SELECT = {
  id: true,
  organizationId: true,
  provider: true,
  keyHint: true,
  defaultStoreId: true,
  isActive: true,
  webhookToken: true,
  lastTestedAt: true,
  lastTestOk: true,
  lastTestMessage: true,
  createdAt: true,
  updatedAt: true,
} as const;

const ACTIVE_ORDER_STATUSES = ['PENDING', 'CONFIRMED', 'OUT_FOR_DELIVERY'];
const LOCATION_TTL_MS = 12 * 60 * 60 * 1000;

@Injectable()
export class CouriersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CouriersService.name);
  readonly providers: Record<CourierProviderId, CourierProvider> = createProviderRegistry();
  // Overridable in tests - production always uses global fetch.
  http: HttpFn = defaultHttp;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncing = false;
  private locationCache = new Map<string, { at: number; data: LocationOption[] }>();
  private platformTokens = new Map<CourierProviderId, CachedToken>();

  constructor(
    private prisma: PrismaService,
    private crypto: SecretCryptoService,
    private notifications: NotificationsService,
  ) {}

  // ---------------------------------------------------------------------
  // Background status sync (fallback for missed webhooks)
  // ---------------------------------------------------------------------
  onModuleInit() {
    const minutes = Number(process.env.COURIER_SYNC_INTERVAL_MINUTES ?? 30);
    if (process.env.NODE_ENV === 'test' || process.env.VITEST || !(minutes > 0)) return;
    this.syncTimer = setInterval(() => {
      this.syncActiveShipments().catch((e) => this.logger.warn(`courier sync failed: ${e?.message}`));
    }, minutes * 60 * 1000);
    this.syncTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.syncTimer) clearInterval(this.syncTimer);
  }

  // ---------------------------------------------------------------------
  // Platform (env) credentials
  // ---------------------------------------------------------------------
  platformCredentials(provider: CourierProviderId): Record<string, string> | null {
    const e = process.env;
    if (provider === 'STEADFAST' && e.STEADFAST_API_KEY && e.STEADFAST_SECRET_KEY) {
      return { apiKey: e.STEADFAST_API_KEY, secretKey: e.STEADFAST_SECRET_KEY };
    }
    if (
      provider === 'PATHAO' &&
      e.PATHAO_CLIENT_ID &&
      e.PATHAO_CLIENT_SECRET &&
      e.PATHAO_USERNAME &&
      e.PATHAO_PASSWORD
    ) {
      return {
        clientId: e.PATHAO_CLIENT_ID,
        clientSecret: e.PATHAO_CLIENT_SECRET,
        username: e.PATHAO_USERNAME,
        password: e.PATHAO_PASSWORD,
        ...(e.PATHAO_BASE_URL ? { baseUrl: e.PATHAO_BASE_URL } : {}),
      };
    }
    if (provider === 'REDX' && e.REDX_API_TOKEN) {
      return { apiToken: e.REDX_API_TOKEN, ...(e.REDX_BASE_URL ? { baseUrl: e.REDX_BASE_URL } : {}) };
    }
    return null;
  }

  private platformStoreId(provider: CourierProviderId): string | null {
    if (provider === 'PATHAO') return process.env.PATHAO_STORE_ID || null;
    if (provider === 'REDX') return process.env.REDX_PICKUP_STORE_ID || null;
    return null;
  }

  // Shops may fall back to the platform's courier account only when the
  // owner explicitly allows it (COD then goes to the PLATFORM's courier
  // balance, not the shop's). Admins can always use it.
  private platformFallbackAllowed(actor?: Actor): boolean {
    if (actor?.role === 'ADMIN') return true;
    return String(process.env.COURIER_PLATFORM_FALLBACK ?? 'false').toLowerCase() === 'true';
  }

  getProviderInfo(actor?: Actor) {
    return COURIER_PROVIDERS.map((id) => {
      const p = this.providers[id];
      return {
        id,
        label: p.label,
        capabilities: p.capabilities,
        credentialFields: p.credentialFields,
        platformAvailable: !!this.platformCredentials(id) && this.platformFallbackAllowed(actor),
        beta: id === 'REDX',
      };
    });
  }

  // ---------------------------------------------------------------------
  // Ownership
  // ---------------------------------------------------------------------
  async assertOrgAccess(orgId: string, actor: Actor) {
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true, ownerUserId: true, name: true },
    });
    if (!org) throw new NotFoundException('Shop not found');
    if (actor.role !== 'ADMIN' && org.ownerUserId !== actor.userId) {
      throw new ForbiddenException('Not your shop');
    }
    return org;
  }

  private provider(id: string): CourierProvider {
    const p = this.providers[id as CourierProviderId];
    if (!p) throw new BadRequestException('Unknown courier');
    return p;
  }

  // ---------------------------------------------------------------------
  // Credentials (connect / test / disconnect)
  // ---------------------------------------------------------------------
  private encryptCreds(c: CourierCredentials): string {
    return this.crypto.encrypt(JSON.stringify(c));
  }

  private decryptCreds(enc: string): CourierCredentials {
    return JSON.parse(this.crypto.decrypt(enc));
  }

  private accountTokenStore(accountId: string) {
    return {
      get: async (): Promise<CachedToken | null> => {
        const a = await this.prisma.courierAccount.findUnique({
          where: { id: accountId },
          select: { tokenEnc: true },
        });
        if (!a?.tokenEnc) return null;
        try {
          return JSON.parse(this.crypto.decrypt(a.tokenEnc));
        } catch {
          return null;
        }
      },
      set: async (t: CachedToken) => {
        await this.prisma.courierAccount.update({
          where: { id: accountId },
          data: { tokenEnc: this.crypto.encrypt(JSON.stringify(t)), tokenExpiresAt: new Date(t.expiresAt) },
        });
      },
    };
  }

  private platformTokenStore(provider: CourierProviderId) {
    return {
      get: async () => this.platformTokens.get(provider) ?? null,
      set: async (t: CachedToken) => {
        this.platformTokens.set(provider, t);
      },
    };
  }

  async listAccounts(orgId: string, actor: Actor) {
    await this.assertOrgAccess(orgId, actor);
    const accounts = await this.prisma.courierAccount.findMany({
      where: { organizationId: orgId },
      select: SAFE_ACCOUNT_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    return {
      accounts: accounts.map((a) => this.decorateAccount(a)),
      providers: this.getProviderInfo(actor),
    };
  }

  private decorateAccount(raw: any) {
    // Defense in depth: even if a caller forgets SAFE_ACCOUNT_SELECT, the
    // encrypted secrets never leave the server.
    const { credentialsEnc: _c, tokenEnc: _t, tokenExpiresAt: _e, ...a } = raw ?? {};
    const slug = String(a.provider).toLowerCase();
    const base = (process.env.PUBLIC_API_URL || '').replace(/\/+$/, '');
    const path = `/couriers/webhooks/${slug}/${a.webhookToken}`;
    return {
      ...a,
      webhookPath: path,
      webhookUrl: base ? `${base}${path}` : null,
    };
  }

  async connect(orgId: string, actor: Actor, dto: ConnectCourierDto) {
    await this.assertOrgAccess(orgId, actor);
    const provider = this.provider(dto.provider);
    let creds: CourierCredentials;
    try {
      creds = provider.validateCredentials({ ...(dto.credentials ?? {}), baseUrl: dto.sandbox ? this.sandboxUrl(provider.id) : undefined });
    } catch (e: any) {
      throw new BadRequestException(e?.message ?? 'Invalid credentials');
    }

    // Prove the keys work BEFORE storing them, with a harmless read-only call.
    const tokenHolder: { t: CachedToken | null } = { t: null };
    const test = await provider.testConnection({
      credentials: creds,
      http: this.http,
      tokenStore: { get: async () => tokenHolder.t, set: async (t) => void (tokenHolder.t = t) },
    });
    if (!test.ok) throw new BadRequestException(test.message);

    let defaultStoreId = dto.defaultStoreId ?? null;
    if (!defaultStoreId && provider.id === 'PATHAO') {
      const stores = ((test.details?.stores as LocationOption[]) ?? []).filter((s) => s.extra?.isActive);
      const pick = stores.find((s) => s.extra?.isDefault) ?? (stores.length === 1 ? stores[0] : null);
      if (pick) defaultStoreId = String(pick.id);
    }

    const data = {
      credentialsEnc: this.encryptCreds(creds),
      keyHint: provider.keyHint(creds as any),
      defaultStoreId,
      isActive: true,
      tokenEnc: tokenHolder.t ? this.crypto.encrypt(JSON.stringify(tokenHolder.t)) : null,
      tokenExpiresAt: tokenHolder.t ? new Date(tokenHolder.t.expiresAt) : null,
      lastTestedAt: new Date(),
      lastTestOk: true,
      lastTestMessage: test.message.slice(0, 300),
    };
    const account = await this.prisma.courierAccount.upsert({
      where: { organizationId_provider: { organizationId: orgId, provider: provider.id } },
      create: { organizationId: orgId, provider: provider.id, webhookToken: randomBytes(24).toString('hex'), ...data },
      update: data,
      select: SAFE_ACCOUNT_SELECT,
    });
    return { account: this.decorateAccount(account), test: { ok: true, message: test.message, details: this.safeDetails(test.details) } };
  }

  private sandboxUrl(id: CourierProviderId): string | undefined {
    if (id === 'PATHAO') return 'https://courier-api-sandbox.pathao.com';
    if (id === 'REDX') return 'https://sandbox.redx.com.bd/v1.0.0-beta';
    return undefined; // Steadfast has no sandbox
  }

  private safeDetails(d?: Record<string, unknown>) {
    if (!d) return undefined;
    const out: Record<string, unknown> = {};
    if (d.balance !== undefined) out.balance = d.balance;
    if (Array.isArray(d.stores)) out.stores = d.stores;
    return out;
  }

  async testAccount(orgId: string, actor: Actor, providerId: string) {
    await this.assertOrgAccess(orgId, actor);
    const provider = this.provider(providerId);
    const account = await this.prisma.courierAccount.findUnique({
      where: { organizationId_provider: { organizationId: orgId, provider: provider.id } },
    });
    if (!account) throw new NotFoundException(`${provider.label} is not connected for this shop`);
    const ctx: ProviderContext = {
      credentials: this.decryptCreds(account.credentialsEnc),
      http: this.http,
      tokenStore: this.accountTokenStore(account.id),
      defaultStoreId: account.defaultStoreId,
    };
    const test = await provider.testConnection(ctx).catch((e: any) => ({ ok: false, message: e?.message ?? 'Failed', details: undefined }));
    await this.prisma.courierAccount.update({
      where: { id: account.id },
      data: { lastTestedAt: new Date(), lastTestOk: test.ok, lastTestMessage: test.message.slice(0, 300) },
    });
    return { ok: test.ok, message: test.message, details: this.safeDetails(test.details) };
  }

  async updateAccount(orgId: string, actor: Actor, providerId: string, body: { defaultStoreId?: string | null; isActive?: boolean }) {
    await this.assertOrgAccess(orgId, actor);
    const provider = this.provider(providerId);
    const existing = await this.prisma.courierAccount.findUnique({
      where: { organizationId_provider: { organizationId: orgId, provider: provider.id } },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException(`${provider.label} is not connected for this shop`);
    const account = await this.prisma.courierAccount.update({
      where: { id: existing.id },
      data: {
        ...(body.defaultStoreId !== undefined ? { defaultStoreId: body.defaultStoreId || null } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      },
      select: SAFE_ACCOUNT_SELECT,
    });
    return this.decorateAccount(account);
  }

  async disconnect(orgId: string, actor: Actor, providerId: string) {
    await this.assertOrgAccess(orgId, actor);
    const provider = this.provider(providerId);
    await this.prisma.courierAccount.deleteMany({
      where: { organizationId: orgId, provider: provider.id },
    });
    return { ok: true };
  }

  // ---------------------------------------------------------------------
  // Context resolution: shop account first, then platform fallback
  // ---------------------------------------------------------------------
  async resolveContext(orgId: string, providerId: string, actor?: Actor, prefer?: 'SHOP' | 'PLATFORM'): Promise<ResolvedContext> {
    const provider = this.provider(providerId);
    if (prefer !== 'PLATFORM') {
      const account = await this.prisma.courierAccount.findUnique({
        where: { organizationId_provider: { organizationId: orgId, provider: provider.id } },
      });
      if (account && account.isActive) {
        return {
          provider,
          source: 'SHOP',
          accountId: account.id,
          ctx: {
            credentials: this.decryptCreds(account.credentialsEnc),
            http: this.http,
            tokenStore: this.accountTokenStore(account.id),
            defaultStoreId: account.defaultStoreId,
          },
        };
      }
    }
    // A parcel booked on the shop's own account must never be queried with
    // the platform's keys (different courier account) - strict 'SHOP'.
    if (prefer === 'SHOP') {
      throw new CourierNotConfiguredError(
        `${provider.label} is no longer connected for this shop - reconnect it in Settings → Courier delivery.`,
      );
    }
    const platform = this.platformCredentials(provider.id);
    // System calls (no actor, e.g. sync/webhook on a PLATFORM shipment) may
    // always use platform creds - the shipment was already booked on them.
    if (platform && (!actor || prefer === 'PLATFORM' || this.platformFallbackAllowed(actor))) {
      return {
        provider,
        source: 'PLATFORM',
        accountId: null,
        ctx: {
          credentials: provider.validateCredentials(platform),
          http: this.http,
          tokenStore: this.platformTokenStore(provider.id),
          defaultStoreId: this.platformStoreId(provider.id),
        },
      };
    }
    throw new CourierNotConfiguredError(
      `${provider.label} is not connected. Add your ${provider.label} API keys in Settings → Courier delivery first.`,
    );
  }

  private async resolveOrThrow(orgId: string, providerId: string, actor?: Actor, prefer?: 'SHOP' | 'PLATFORM') {
    try {
      return await this.resolveContext(orgId, providerId, actor, prefer);
    } catch (e: any) {
      if (e instanceof CourierNotConfiguredError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  private toHttp(e: any): never {
    if (e instanceof CourierApiError) {
      if (e.status === 400 || e.status === 422) throw new BadRequestException(e.message);
      throw new ServiceUnavailableException(e.message);
    }
    throw e;
  }

  // ---------------------------------------------------------------------
  // Locations / quote
  // ---------------------------------------------------------------------
  private async cached(key: string, load: () => Promise<LocationOption[]>) {
    const hit = this.locationCache.get(key);
    if (hit && Date.now() - hit.at < LOCATION_TTL_MS) return hit.data;
    const data = await load();
    this.locationCache.set(key, { at: Date.now(), data });
    return data;
  }

  async locations(
    orgId: string,
    actor: Actor,
    providerId: string,
    q: { kind: string; cityId?: string; zoneId?: string; postCode?: string; district?: string },
  ) {
    await this.assertOrgAccess(orgId, actor);
    const r = await this.resolveOrThrow(orgId, providerId, actor);
    const env = (r.ctx.credentials as any).baseUrl || 'prod';
    try {
      if (r.provider.id === 'PATHAO') {
        const p = r.provider as PathaoProvider;
        if (q.kind === 'stores') return await p.listStores(r.ctx);
        if (q.kind === 'cities') return await this.cached(`pathao|${env}|cities`, () => p.listCities(r.ctx));
        if (q.kind === 'zones' && q.cityId)
          return await this.cached(`pathao|${env}|zones|${q.cityId}`, () => p.listZones(r.ctx, Number(q.cityId)));
        if (q.kind === 'areas' && q.zoneId)
          return await this.cached(`pathao|${env}|areas|${q.zoneId}`, () => p.listAreas(r.ctx, Number(q.zoneId)));
      }
      if (r.provider.id === 'REDX' && q.kind === 'areas') {
        const p = r.provider as RedxProvider;
        const filter = { postCode: q.postCode, district: q.district };
        return await this.cached(`redx|${env}|${filter.postCode ?? ''}|${filter.district ?? ''}`, () => p.listAreas(r.ctx, filter));
      }
    } catch (e) {
      this.toHttp(e);
    }
    throw new BadRequestException('This courier has no such location list');
  }

  async quote(orgId: string, actor: Actor, dto: QuoteDto) {
    await this.assertOrgAccess(orgId, actor);
    const r = await this.resolveOrThrow(orgId, dto.provider, actor);
    if (!r.provider.quote) throw new BadRequestException(`${r.provider.label} has no price API - check its rate card.`);
    try {
      return await r.provider.quote(r.ctx, {
        storeId: dto.storeId,
        cityId: dto.cityId,
        zoneId: dto.zoneId,
        weightKg: dto.weightKg,
        codAmount: dto.codAmount,
        deliveryAreaId: dto.deliveryAreaId,
        pickupAreaId: dto.pickupAreaId,
      });
    } catch (e) {
      this.toHttp(e);
    }
  }

  // ---------------------------------------------------------------------
  // Shipments
  // ---------------------------------------------------------------------
  private async loadOrderForVendor(orderId: string, actor: Actor) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: { include: { product: { select: { name: true } } } },
        buyer: { select: { fullName: true, phone: true, area: true, ward: true } },
        recipient: { select: { fullName: true, phone: true, area: true, ward: true } },
        organization: { select: { id: true, ownerUserId: true, name: true } },
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (actor.role !== 'ADMIN' && order.organization.ownerUserId !== actor.userId) {
      throw new ForbiddenException('Not your order');
    }
    return order;
  }

  static orderTotal(items: { price: any; quantity: number }[]): number {
    return items.reduce((s, it) => s + Number(it.price) * it.quantity, 0);
  }

  // What the courier should collect at the door. COD = full total. Prepaid
  // methods = 0, except a bKash/Nagad payment the vendor hasn't verified
  // yet (the buyer hasn't proven they paid) - then collect the total.
  static defaultCod(order: { paymentMethod: string; paymentVerification: string; items: any[] }): number {
    const total = CouriersService.orderTotal(order.items);
    if (order.paymentMethod === 'CASH_ON_DELIVERY') return total;
    if ((order.paymentMethod === 'BKASH' || order.paymentMethod === 'NAGAD') && order.paymentVerification !== 'VERIFIED') {
      return total;
    }
    return 0;
  }

  async prefill(orderId: string, actor: Actor) {
    const order = await this.loadOrderForVendor(orderId, actor);
    const person = order.isGift && order.recipient ? order.recipient : order.buyer;
    const addressParts = [order.deliveryAddressText, !order.deliveryAddressText ? [person?.ward, person?.area].filter(Boolean).join(', ') : null]
      .filter(Boolean)
      .join(', ');
    const accounts = await this.prisma.courierAccount.findMany({
      where: { organizationId: order.organizationId, isActive: true },
      select: { provider: true, defaultStoreId: true, keyHint: true },
    });
    return {
      orderId: order.id,
      recipientName: person?.fullName ?? '',
      recipientPhone: normalizeBdPhone(person?.phone) ?? person?.phone ?? '',
      recipientAddress: addressParts,
      codAmount: CouriersService.defaultCod(order),
      orderTotal: CouriersService.orderTotal(order.items),
      paymentMethod: order.paymentMethod,
      itemDescription: order.items.map((i) => `${i.product?.name ?? 'Item'} x${i.quantity}`).join(', ').slice(0, 240),
      itemQuantity: order.items.reduce((s, i) => s + i.quantity, 0),
      connected: accounts,
      providers: this.getProviderInfo(actor),
    };
  }

  async createShipment(orderId: string, actor: Actor, dto: CreateShipmentDto) {
    const order = await this.loadOrderForVendor(orderId, actor);
    if (!ACTIVE_ORDER_STATUSES.includes(order.status)) {
      throw new BadRequestException(`This order is ${order.status.toLowerCase()} - it can't be sent to a courier.`);
    }
    if (order.requiresPrescription && order.prescriptionStatus !== 'APPROVED') {
      throw new BadRequestException('Approve the prescription before sending this order.');
    }
    const existing = await this.prisma.shipment.findFirst({
      where: { orderId, status: { notIn: ['CANCELLED', 'RETURNED'] } },
      select: { id: true, provider: true, consignmentId: true },
    });
    if (existing) {
      throw new ConflictException(
        `This order already has an active ${existing.provider} parcel (${existing.consignmentId ?? 'being created'}).`,
      );
    }

    const phone = normalizeBdPhone(dto.recipientPhone);
    if (!phone) throw new BadRequestException('Enter a valid Bangladeshi mobile number (01XXXXXXXXX).');
    const name = dto.recipientName?.trim();
    const address = dto.recipientAddress?.trim();
    if (!name || name.length < 3) throw new BadRequestException('Recipient name must be at least 3 characters.');
    if (!address || address.length < 10) throw new BadRequestException('Write the full delivery address (at least 10 characters).');
    const cod = dto.codAmount ?? CouriersService.defaultCod(order);
    if (!(cod >= 0) || cod > 500000) throw new BadRequestException('Cash to collect must be between 0 and 500000 BDT.');

    const r = await this.resolveOrThrow(order.organizationId, dto.provider, actor);
    if (r.provider.id === 'PATHAO' && !(dto.storeId || r.ctx.defaultStoreId)) {
      throw new BadRequestException('Choose the Pathao pickup store first.');
    }
    if (r.provider.id === 'REDX' && (!dto.deliveryAreaId || !dto.deliveryAreaName)) {
      throw new BadRequestException('Choose the RedX delivery area first.');
    }

    // Reserve the attempt FIRST with a unique invoice: two clicks/requests
    // racing on the same order compute the same invoice and the second one
    // fails on the unique index instead of booking a second parcel.
    const attempt = (await this.prisma.shipment.count({ where: { orderId } })) + 1;
    const invoice = `MK${order.id.replace(/-/g, '').slice(0, 10).toUpperCase()}-${attempt}`;
    const weightKg = dto.weightKg ?? 0.5;
    const meta = {
      storeId: dto.storeId ?? r.ctx.defaultStoreId ?? null,
      cityId: dto.cityId ?? null,
      zoneId: dto.zoneId ?? null,
      areaId: dto.areaId ?? null,
      cityName: dto.cityName ?? null,
      zoneName: dto.zoneName ?? null,
      areaName: dto.areaName ?? null,
      deliveryAreaId: dto.deliveryAreaId ?? null,
      deliveryAreaName: dto.deliveryAreaName ?? null,
      environment: (r.ctx.credentials as any).baseUrl?.includes('sandbox') ? 'sandbox' : 'production',
    };
    let reserved;
    try {
      reserved = await this.prisma.shipment.create({
        data: {
          orderId,
          organizationId: order.organizationId,
          provider: r.provider.id,
          credentialSource: r.source,
          courierAccountId: r.accountId,
          invoice,
          status: 'PENDING',
          rawStatus: 'creating',
          codAmount: cod,
          recipientName: name,
          recipientPhone: phone,
          recipientAddress: address,
          weightKg,
          note: dto.note ?? null,
          meta,
          createdById: actor.userId,
        },
      });
    } catch (e: any) {
      if (e?.code === 'P2002') throw new ConflictException('This order is already being sent - refresh the page.');
      throw e;
    }

    let result;
    try {
      result = await r.provider.createShipment(r.ctx, {
        invoice,
        recipientName: name,
        recipientPhone: phone,
        recipientAddress: address,
        codAmount: cod,
        itemDescription: dto.itemDescription,
        note: dto.note,
        weightKg,
        itemQuantity: dto.itemQuantity ?? order.items.reduce((s, i) => s + i.quantity, 0),
        declaredValue: CouriersService.orderTotal(order.items),
        storeId: dto.storeId,
        cityId: dto.cityId,
        zoneId: dto.zoneId,
        areaId: dto.areaId,
        deliveryAreaId: dto.deliveryAreaId,
        deliveryAreaName: dto.deliveryAreaName,
      });
    } catch (e: any) {
      // Courier said no (or timed out). Remove the reservation so the
      // vendor can fix the details and try again. On a TIMEOUT the parcel
      // may still have been created on the courier side; keep the row
      // (status UNKNOWN) so a human checks instead of double-booking.
      if (e instanceof CourierApiError && e.status === 0) {
        await this.prisma.shipment.update({
          where: { id: reserved.id },
          data: { status: 'UNKNOWN', rawStatus: 'create_timeout', events: [this.event('create_timeout', 'UNKNOWN', 'system', e.message)] as any },
        });
        throw new ServiceUnavailableException(
          `${e.message} The parcel may or may not have been created - check your ${r.provider.label} panel before retrying.`,
        );
      }
      await this.prisma.shipment.delete({ where: { id: reserved.id } }).catch(() => undefined);
      this.toHttp(e);
    }

    const ev = this.event(result.rawStatus ?? 'created', result.status, 'create', 'Parcel booked');
    const shipment = await this.prisma.shipment.update({
      where: { id: reserved.id },
      data: {
        consignmentId: result.consignmentId,
        trackingCode: result.trackingCode ?? null,
        rawStatus: result.rawStatus ?? null,
        status: result.status,
        deliveryCharge: result.deliveryCharge ?? null,
        events: [ev] as any,
        lastSyncedAt: new Date(),
        lastEventAt: new Date(),
      },
    });

    const orderUpdate: Record<string, unknown> = { deliveryMethod: 'COURIER' };
    if (order.status === 'PENDING') orderUpdate.status = 'CONFIRMED';
    await this.prisma.order.update({ where: { id: orderId }, data: orderUpdate as any });

    return this.present(shipment);
  }

  private event(rawStatus: string, status: ShipmentStatusValue, source: string, message?: string | null, at?: string | null): ShipmentEvent {
    // BD couriers send "YYYY-MM-DD HH:mm:ss" without a zone - that's Dhaka
    // time (+06:00), not the server's (Render runs UTC).
    let when = at ?? null;
    if (when && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(when.trim())) when = `${when.trim().replace(' ', 'T')}+06:00`;
    return { at: when && !Number.isNaN(Date.parse(when)) ? new Date(when).toISOString() : new Date().toISOString(), rawStatus, status, source, message: message ?? null };
  }

  present(s: any) {
    const provider = this.providers[s.provider as CourierProviderId];
    return {
      ...s,
      codAmount: s.codAmount != null ? Number(s.codAmount) : null,
      deliveryCharge: s.deliveryCharge != null ? Number(s.deliveryCharge) : null,
      weightKg: s.weightKg != null ? Number(s.weightKg) : null,
      providerLabel: provider?.label ?? s.provider,
      trackingUrl:
        s.consignmentId && provider
          ? provider.trackingUrl({ consignmentId: s.consignmentId, trackingCode: s.trackingCode, recipientPhone: s.recipientPhone })
          : null,
      isFinal: FINAL_SHIPMENT_STATUSES.includes(s.status),
    };
  }

  // Buyer-safe view: no internal ids, no raw courier payload.
  private presentForBuyer(s: any) {
    const p = this.present(s);
    return {
      id: p.id,
      provider: p.provider,
      providerLabel: p.providerLabel,
      trackingCode: p.trackingCode ?? p.consignmentId,
      consignmentId: p.consignmentId,
      status: p.status,
      trackingUrl: p.trackingUrl,
      codAmount: p.codAmount,
      events: (Array.isArray(p.events) ? p.events : []).map((e: any) => ({ at: e.at, status: e.status, message: e.message ?? null })),
      createdAt: p.createdAt,
      deliveredAt: p.deliveredAt,
    };
  }

  async listForOrder(orderId: string, actor: Actor) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, buyerId: true, recipientId: true, organization: { select: { ownerUserId: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    const isVendor = order.organization.ownerUserId === actor.userId || actor.role === 'ADMIN';
    const isBuyer = order.buyerId === actor.userId || order.recipientId === actor.userId;
    if (!isVendor && !isBuyer) throw new ForbiddenException("This isn't your order");
    const rows = await this.prisma.shipment.findMany({ where: { orderId }, orderBy: { createdAt: 'desc' } });
    return rows.map((s) => (isVendor ? this.present(s) : this.presentForBuyer(s)));
  }

  private async loadShipmentForVendor(shipmentId: string, actor: Actor) {
    const s = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { organization: { select: { ownerUserId: true } } },
    });
    if (!s) throw new NotFoundException('Shipment not found');
    if (actor.role !== 'ADMIN' && s.organization.ownerUserId !== actor.userId) throw new ForbiddenException('Not your shipment');
    return s;
  }

  async refresh(shipmentId: string, actor: Actor) {
    const s = await this.loadShipmentForVendor(shipmentId, actor);
    const updated = await this.syncOne(s);
    return this.present(updated);
  }

  async cancel(shipmentId: string, actor: Actor, reason?: string) {
    const s = await this.loadShipmentForVendor(shipmentId, actor);
    const r = await this.resolveOrThrow(s.organizationId, s.provider, undefined, s.credentialSource as any);
    if (!r.provider.cancel) {
      throw new BadRequestException(`${r.provider.label} has no cancel API - cancel it from your ${r.provider.label} panel or by phone.`);
    }
    if (FINAL_SHIPMENT_STATUSES.includes(s.status as ShipmentStatusValue)) throw new BadRequestException('This parcel is already finished.');
    try {
      await r.provider.cancel(r.ctx, { consignmentId: s.consignmentId, trackingCode: s.trackingCode, invoice: s.invoice }, reason);
    } catch (e) {
      this.toHttp(e);
    }
    const updated = await this.applyStatus(s.id, 'cancelled', 'cancel', null, reason ?? 'Cancelled by shop');
    return this.present(updated);
  }

  // Ask the courier for the latest status and apply it.
  async syncOne(s: { id: string; organizationId: string; provider: string; credentialSource: string; consignmentId: string | null; trackingCode: string | null; invoice: string }) {
    const r = await this.resolveOrThrow(s.organizationId, s.provider, undefined, s.credentialSource as any);
    let st;
    try {
      st = await r.provider.getStatus(r.ctx, { consignmentId: s.consignmentId, trackingCode: s.trackingCode, invoice: s.invoice });
    } catch (e) {
      await this.prisma.shipment.update({ where: { id: s.id }, data: { lastSyncedAt: new Date() } }).catch(() => undefined);
      this.toHttp(e);
    }
    return this.applyStatus(s.id, st.rawStatus, 'poll', st.updatedAt ?? null, null, st.deliveryCharge ?? null);
  }

  // Idempotent: the same (rawStatus, time) is recorded once; a final status
  // is never downgraded by a late/out-of-order update; the order is moved
  // forward only (never auto-cancelled - returns need a human decision).
  async applyStatus(
    shipmentId: string,
    rawStatus: string,
    source: string,
    eventTime: string | null,
    message: string | null,
    deliveryCharge: number | null = null,
  ) {
    const s = await this.prisma.shipment.findUnique({ where: { id: shipmentId } });
    if (!s) throw new NotFoundException('Shipment not found');
    const provider = this.providers[s.provider as CourierProviderId];
    const mapped = provider.mapStatus(rawStatus);
    const events: ShipmentEvent[] = Array.isArray(s.events) ? (s.events as any) : [];
    const ev = this.event(rawStatus, mapped, source, message, eventTime);
    const last = events[events.length - 1];
    const duplicate =
      events.some((e) => e.rawStatus === ev.rawStatus && eventTime && e.at === ev.at) ||
      (last && last.rawStatus === rawStatus && !eventTime);

    const currentFinal = FINAL_SHIPMENT_STATUSES.includes(s.status as ShipmentStatusValue);
    const newFinal = FINAL_SHIPMENT_STATUSES.includes(mapped);
    const keepStatus = (currentFinal && !newFinal) || (mapped === 'UNKNOWN' && s.status !== 'PENDING');
    const nextStatus = keepStatus ? s.status : mapped;

    const data: Record<string, unknown> = { lastSyncedAt: new Date() };
    if (!duplicate) {
      // Kept in time order, so a late/out-of-order callback lands in the
      // right place instead of looking like the current status.
      data.events = [...events, ev].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-100);
      data.lastEventAt = new Date();
    }
    if (!keepStatus) {
      data.status = nextStatus;
      data.rawStatus = rawStatus;
    }
    if (deliveryCharge != null && !Number.isNaN(deliveryCharge)) data.deliveryCharge = deliveryCharge;
    if ((nextStatus === 'DELIVERED' || nextStatus === 'PARTIAL_DELIVERED') && !s.deliveredAt) data.deliveredAt = new Date();

    const updated = await this.prisma.shipment.update({ where: { id: s.id }, data: data as any });
    if (!keepStatus) await this.syncOrder(updated.orderId, nextStatus as ShipmentStatusValue);
    return updated;
  }

  private async syncOrder(orderId: string, status: ShipmentStatusValue) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
    if (!order || order.status === 'CANCELLED' || order.status === 'COMPLETED') return;
    let next: string | null = null;
    if (status === 'DELIVERED' || status === 'PARTIAL_DELIVERED') next = 'COMPLETED';
    else if (['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'ON_HOLD', 'RETURNING'].includes(status) && order.status !== 'OUT_FOR_DELIVERY') {
      next = 'OUT_FOR_DELIVERY';
    }
    if (!next || next === order.status) return;
    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { status: next as any, ...(next === 'COMPLETED' ? { deliveredAt: new Date() } : {}) },
      include: { buyer: { select: { phone: true } }, organization: { select: { name: true } } },
    });
    await this.notifications.notifyOrderStatusChanged(updated).catch(() => undefined);
  }

  // Poll every non-final shipment that hasn't been checked recently.
  async syncActiveShipments(limit = 50) {
    if (this.syncing) return { checked: 0, skipped: 'already running' };
    this.syncing = true;
    let checked = 0;
    let failed = 0;
    try {
      const staleBefore = new Date(Date.now() - 20 * 60 * 1000);
      const rows = await this.prisma.shipment.findMany({
        where: {
          status: { notIn: FINAL_SHIPMENT_STATUSES as any },
          consignmentId: { not: null },
          OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: staleBefore } }],
        },
        orderBy: { lastSyncedAt: { sort: 'asc', nulls: 'first' } },
        take: limit,
      });
      for (const s of rows) {
        try {
          await this.syncOne(s);
          checked++;
        } catch {
          failed++;
        }
      }
      return { checked, failed, total: rows.length };
    } finally {
      this.syncing = false;
    }
  }

  // ---------------------------------------------------------------------
  // Webhooks
  // ---------------------------------------------------------------------
  static safeEqual(a: string, b: string): boolean {
    const ab = Buffer.from(a);
    const bb = Buffer.from(b);
    return ab.length === bb.length && timingSafeEqual(ab, bb);
  }

  // Secret can arrive as the URL path token, the Pathao X-PATHAO-Signature
  // header, Steadfast's Authorization: Bearer header, or RedX's ?token=.
  // Each candidate is matched against shop webhook tokens and the
  // platform's COURIER_WEBHOOK_SECRET. Returns the scope it may update.
  async authenticateWebhook(providerId: string, candidates: (string | undefined | null)[]) {
    const provider = this.provider(providerId);
    const tokens = [...new Set(candidates.map((c) => (c ?? '').replace(/^Bearer\s+/i, '').trim()).filter((c) => c.length >= 16))];
    const platformSecret = process.env.COURIER_WEBHOOK_SECRET ?? '';
    for (const t of tokens) {
      if (platformSecret.length >= 16 && CouriersService.safeEqual(t, platformSecret)) {
        return { provider, scope: { credentialSource: 'PLATFORM' as const } };
      }
    }
    for (const t of tokens) {
      const account = await this.prisma.courierAccount.findUnique({ where: { webhookToken: t } });
      if (account && account.provider === provider.id && CouriersService.safeEqual(t, account.webhookToken)) {
        return { provider, scope: { organizationId: account.organizationId } };
      }
    }
    throw new UnauthorizedException('Invalid webhook secret');
  }

  async handleWebhook(providerId: string, candidates: (string | undefined | null)[], body: any) {
    const { provider, scope } = await this.authenticateWebhook(providerId, candidates);
    const u = provider.parseWebhook(body);
    if (u.isHandshake) return { ok: true, handshake: true };

    const or: any[] = [];
    if (u.consignmentId) or.push({ consignmentId: u.consignmentId });
    if (u.trackingCode) or.push({ trackingCode: u.trackingCode });
    if (u.invoice) or.push({ invoice: u.invoice });
    if (or.length === 0) return { ok: false, reason: 'no parcel reference in payload' };

    const shipment = await this.prisma.shipment.findFirst({
      where: { provider: provider.id, ...scope, OR: or },
    });
    if (!shipment) return { ok: false, reason: 'unknown parcel' };

    if (!u.rawStatus) {
      // Payload without a status we understand - ask the courier directly.
      const s = await this.syncOne(shipment).catch(() => null);
      return { ok: !!s, shipmentId: shipment.id, status: s?.status };
    }
    const updated = await this.applyStatus(shipment.id, u.rawStatus, 'webhook', u.eventTime ?? null, u.message ?? null, u.deliveryCharge ?? null);
    return { ok: true, shipmentId: updated.id, status: updated.status };
  }

  // ---------------------------------------------------------------------
  // Admin
  // ---------------------------------------------------------------------
  async adminList(q: { provider?: string; status?: string; search?: string; page?: number }) {
    const where: any = {};
    if (q.provider && COURIER_PROVIDERS.includes(q.provider as CourierProviderId)) where.provider = q.provider;
    if (q.status) where.status = q.status;
    if (q.search) {
      const s = q.search.trim();
      where.OR = [
        { consignmentId: { contains: s, mode: 'insensitive' } },
        { trackingCode: { contains: s, mode: 'insensitive' } },
        { invoice: { contains: s, mode: 'insensitive' } },
        { recipientPhone: { contains: s } },
        { recipientName: { contains: s, mode: 'insensitive' } },
      ];
    }
    const page = Math.max(1, Number(q.page) || 1);
    const [total, rows, byStatus] = await Promise.all([
      this.prisma.shipment.count({ where }),
      this.prisma.shipment.findMany({
        where,
        include: { organization: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * 50,
        take: 50,
      }),
      this.prisma.shipment.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    return {
      total,
      page,
      pageSize: 50,
      counts: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])),
      shipments: rows.map((r) => this.present(r)),
      platform: COURIER_PROVIDERS.map((id) => ({ id, configured: !!this.platformCredentials(id) })),
    };
  }
}
