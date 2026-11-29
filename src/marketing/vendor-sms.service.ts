import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { SecretCryptoService } from '../crypto/secret-crypto.service.js';

/**
 * Per-vendor SMS phone connection.
 *
 * Each vendor links their OWN Android phone to the shared gateway, so their
 * marketing SMS is sent from THEIR number and billed to THEIR SIM bundle.
 *
 * Why this matters: without it, every vendor's campaign goes out through the
 * single platform phone. One number messaging every shop's customers is what
 * carriers flag as spam — it risks the platform SIM being disconnected, and
 * customers would see an unfamiliar number instead of the shop they know.
 */
@Injectable()
export class VendorSmsService {
  private readonly logger = new Logger(VendorSmsService.name);

  constructor(
    private prisma: PrismaService,
    private crypto: SecretCryptoService,
  ) {}

  private gatewayUrl(): string {
    const url = process.env.SMS_GATEWAY_URL;
    if (!url) {
      throw new BadRequestException(
        'SMS gateway is not configured on the server',
      );
    }
    return url.replace(/\/$/, '');
  }

  /**
   * Ask the gateway about this login's phone.
   * NOTE: `/3rdparty/v1/health` is public on this gateway — it answers 200 even
   * for a wrong username/password — so it must NOT be used to check
   * credentials. `/3rdparty/v1/devices` needs valid credentials (401 otherwise)
   * and returns the phone's last check-in time.
   */
  private async probe(
    login: string,
    password: string,
    timeoutMs: number,
  ): Promise<
    | { kind: 'ok'; lastSeen: Date | null }
    | { kind: 'bad-login' }
    | { kind: 'unreachable'; detail: string }
  > {
    const auth = Buffer.from(`${login}:${password}`).toString('base64');
    let res: Response;
    try {
      res = await fetch(`${this.gatewayUrl()}/api/3rdparty/v1/devices`, {
        headers: { Authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return { kind: 'unreachable', detail: (err as Error).message };
    }
    if (res.status === 401 || res.status === 403) return { kind: 'bad-login' };
    if (!res.ok) {
      // 502/530 etc. = our server or the Cloudflare tunnel is down
      return { kind: 'unreachable', detail: `gateway answered ${res.status}` };
    }
    const devices = (await res.json().catch(() => [])) as {
      lastSeen?: string;
    }[];
    const seen = devices
      .map((d) => (d.lastSeen ? new Date(d.lastSeen) : null))
      .filter((d): d is Date => !!d && !isNaN(d.getTime()))
      .sort((a, b) => b.getTime() - a.getTime());
    return { kind: 'ok', lastSeen: seen[0] ?? null };
  }

  private async ownedOrg(orgId: string, userId: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
    });
    if (!org) throw new NotFoundException('Shop not found');
    // Ownership check: a vendor must never be able to read or change another
    // shop's sending credentials.
    if (org.ownerUserId !== userId) {
      throw new ForbiddenException('You do not own this shop');
    }
    return org;
  }

  /**
   * Status for the vendor dashboard.
   * Deliberately never returns the password — only whether a phone is linked
   * and whether the gateway has seen it recently.
   */
  async getStatus(orgId: string, userId: string) {
    const org = await this.ownedOrg(orgId, userId);

    if (!org.smsGatewayLogin || !org.smsGatewayPassword) {
      return {
        connected: false,
        phone: null,
        linkedAt: null,
        online: false,
        message: 'No phone connected yet.',
      };
    }

    // Distinguish the three real-world failures so the vendor knows what to do:
    // our server down / login no longer valid / phone app asleep.
    const password = this.crypto.decrypt(org.smsGatewayPassword);
    const p = await this.probe(org.smsGatewayLogin, password, 10_000);
    const base = {
      connected: true,
      phone: org.smsGatewayPhone,
      linkedAt: org.smsGatewayLinkedAt,
    };
    if (p.kind === 'unreachable') {
      this.logger.warn(`Gateway unreachable for org ${orgId}: ${p.detail}`);
      return {
        ...base,
        online: false,
        problem: 'server',
        lastSeen: null,
        message:
          'Our SMS server is not reachable right now. This is on our side, not your phone — please try again in a few minutes.',
      };
    }
    if (p.kind === 'bad-login') {
      return {
        ...base,
        online: false,
        problem: 'login',
        lastSeen: null,
        message:
          'The username/password saved here no longer work (the app was probably re-registered). Disconnect and connect again with the new details from the app.',
      };
    }
    // Phone checks in at least every few minutes while the service runs.
    const fresh =
      !!p.lastSeen && Date.now() - p.lastSeen.getTime() < 20 * 60 * 1000;
    return {
      ...base,
      online: fresh,
      problem: fresh ? null : 'phone',
      lastSeen: p.lastSeen,
      message: fresh
        ? 'Phone connected and reachable.'
        : 'Your phone has not checked in recently — open the SMS Gateway app, make sure the service is running and the phone has internet.',
    };
  }

  /**
   * Save the credentials the vendor copied out of the Android app, after
   * verifying they actually work. Verifying first means a typo surfaces
   * immediately instead of silently breaking every future campaign.
   */
  async connect(
    orgId: string,
    userId: string,
    login: string,
    password: string,
    phone?: string,
  ) {
    await this.ownedOrg(orgId, userId);

    if (!login?.trim() || !password?.trim()) {
      throw new BadRequestException('Username and password are required');
    }

    const p = await this.probe(login.trim(), password.trim(), 15_000);
    if (p.kind === 'unreachable') {
      this.logger.warn(`Gateway unreachable on connect (org ${orgId}): ${p.detail}`);
      throw new BadRequestException(
        'Our SMS server is not reachable right now (this is on our side, not your phone). Please try again in a few minutes.',
      );
    }
    if (p.kind === 'bad-login') {
      throw new BadRequestException(
        'That username or password is not right. Copy them exactly as the app shows them under "Cloud server" (they are case-sensitive).',
      );
    }

    await this.prisma.organization.update({
      where: { id: orgId },
      data: {
        smsGatewayLogin: login.trim(),
        smsGatewayPassword: this.crypto.encrypt(password.trim()),
        smsGatewayPhone: phone?.trim() || null,
        smsGatewayLinkedAt: new Date(),
      },
    });

    return { ok: true, message: 'Phone connected successfully.' };
  }

  async disconnect(orgId: string, userId: string) {
    await this.ownedOrg(orgId, userId);
    await this.prisma.organization.update({
      where: { id: orgId },
      data: {
        smsGatewayLogin: null,
        smsGatewayPassword: null,
        smsGatewayPhone: null,
        smsGatewayLinkedAt: null,
      },
    });
    return { ok: true, message: 'Phone disconnected.' };
  }

  /**
   * Send through a specific vendor's phone.
   * Returns null when the vendor has not connected one, so callers can give a
   * precise error rather than silently falling back to the platform number.
   */
  async sendAsVendor(
    orgId: string,
    to: string,
    message: string,
  ): Promise<boolean | null> {
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
    });
    if (!org?.smsGatewayLogin || !org?.smsGatewayPassword) return null;

    try {
      const password = this.crypto.decrypt(org.smsGatewayPassword);
      const auth = Buffer.from(
        `${org.smsGatewayLogin}:${password}`,
      ).toString('base64');

      const res = await fetch(`${this.gatewayUrl()}/api/3rdparty/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${auth}`,
        },
        body: JSON.stringify({
          message,
          phoneNumbers: [this.toE164(to)],
        }),
        signal: AbortSignal.timeout(15_000),
      });

      if (!res.ok) {
        this.logger.error(
          `Vendor SMS failed (org ${orgId}): ${res.status} ${(await res.text()).slice(0, 160)}`,
        );
        return false;
      }
      return true;
    } catch (err) {
      this.logger.error(
        `Vendor SMS error (org ${orgId}): ${(err as Error).message}`,
      );
      return false;
    }
  }

  /** Numbers are stored as 01XXXXXXXXX; the gateway requires E.164. */
  private toE164(phone: string): string {
    const trimmed = phone.trim();
    if (trimmed.startsWith('+')) return trimmed;
    const digits = trimmed.replace(/\D/g, '');
    if (digits.startsWith('880')) return `+${digits}`;
    if (digits.startsWith('0')) return `+880${digits.slice(1)}`;
    return `+880${digits}`;
  }
}
