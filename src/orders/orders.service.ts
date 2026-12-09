import { Injectable, ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SkodePayService } from '../skodepay/skodepay.service.js';
import { FraudDetectionService } from '../fraud/fraud-detection.service.js';
import { WalletsService } from '../wallets/wallets.service.js';
import {
  CreateOrderDto,
  UpdateOrderStatusDto,
  SubmitPaymentProofDto,
  VerifyPaymentDto,
} from './dto/order.dto.js';
import { ORG_WITH_OWNER_SELECT } from '../organizations/public-org.select.js';

// Latest courier parcel for an order - only fields safe for buyer AND
// vendor views (no courier account ids, no raw payloads).
const SHIPMENT_SUMMARY = {
  orderBy: { createdAt: 'desc' as const },
  take: 1,
  select: {
    id: true,
    provider: true,
    consignmentId: true,
    trackingCode: true,
    status: true,
    codAmount: true,
    createdAt: true,
  },
};

const SAFE_BUYER_SELECT = {
  id: true,
  phone: true,
  fullName: true,
  role: true,
  area: true,
  ward: true,
} as const;

@Injectable()
export class OrdersService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private skodePay: SkodePayService,
    private fraudDetection: FraudDetectionService,
    private wallets: WalletsService,
  ) {}

  // Price comes from the server's own Product/ProductVariant record, NEVER
  // from the client - an earlier version trusted a client-submitted price,
  // which let any buyer set their own price for anything. Stock is
  // validated and decremented inside a single transaction so two buyers
  // racing for the last unit can't both succeed (the update's WHERE
  // clause only matches if enough stock remains at the moment of write).
  async create(buyerId: string, dto: CreateOrderDto) {
    // Gift validation happens outside the transaction (read-only check,
    // no need to hold a DB transaction open for it).
    if (dto.isGift) {
      if (!dto.recipientId) {
        throw new BadRequestException('Choose who this gift is for');
      }
      if (dto.recipientId === buyerId) {
        throw new BadRequestException("You can't send a gift to yourself");
      }
      const recipient = await this.prisma.user.findUnique({ where: { id: dto.recipientId } });
      if (!recipient) throw new NotFoundException('Recipient not found');
    }

    const order = await this.prisma.$transaction(async (tx) => {
      const itemsWithPrice: {
        productId: string;
        variantId?: string;
        quantity: number;
        price: number;
      }[] = [];
      let requiresPrescription = false;

      for (const item of dto.items) {
        const product = await tx.product.findUnique({
          where: { id: item.productId },
          include: { variants: true },
        });
        if (!product || !product.isActive) {
          throw new BadRequestException(`Product ${item.productId} is not available`);
        }
        if (product.organizationId !== dto.organizationId) {
          throw new BadRequestException(
            'All items in one order must belong to the same shop',
          );
        }
        if (product.requiresPrescription) {
          requiresPrescription = true;
        }

        let price: number;
        if (product.hasVariants) {
          if (!item.variantId) {
            throw new BadRequestException(
              `${product.name} requires choosing a variant (size/color)`,
            );
          }
          const variant = product.variants.find((v) => v.id === item.variantId);
          if (!variant || !variant.isActive) {
            throw new BadRequestException('That variant is not available');
          }
          price = variant.priceOverride
            ? Number(variant.priceOverride)
            : Number(product.basePrice);
          // null = stock not tracked → always available
          if (variant.stockCount !== null) {
            if (variant.stockCount < item.quantity) {
              throw new BadRequestException(
                variant.stockCount === 0
                  ? `${product.name} (${Object.values((variant.optionValues as Record<string, string>) ?? {}).join(' / ')}) is sold out`
                  : `Only ${variant.stockCount} left in stock for ${product.name}`,
              );
            }
            const result = await tx.productVariant.updateMany({
              where: { id: variant.id, stockCount: { gte: item.quantity } },
              data: { stockCount: { decrement: item.quantity } },
            });
            if (result.count === 0) {
              throw new BadRequestException(
                `${product.name} just sold out - someone else bought the last one`,
              );
            }
          }
        } else {
          price = Number(product.basePrice);
          if (product.stockCount !== null) {
            if (product.stockCount < item.quantity) {
              throw new BadRequestException(
                product.stockCount === 0
                  ? `${product.name} is sold out`
                  : `Only ${product.stockCount} left in stock for ${product.name}`,
              );
            }
            const result = await tx.product.updateMany({
              where: { id: product.id, stockCount: { gte: item.quantity } },
              data: { stockCount: { decrement: item.quantity } },
            });
            if (result.count === 0) {
              throw new BadRequestException(
                `${product.name} just sold out - someone else bought the last one`,
              );
            }
          }
        }

        itemsWithPrice.push({
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
          price,
        });
      }

      const orderTotal = itemsWithPrice.reduce((sum, it) => sum + it.price * it.quantity, 0);

      // Wallet payment is settled immediately and atomically inside this
      // same transaction - either the balance covers it and both the
      // spend and the order are created together, or neither happens
      // (BadRequestException rolls back the whole transaction, including
      // the stock decrements above).
      let walletTxnId: string | undefined;
      if (dto.paymentMethod === 'WALLET') {
        walletTxnId = await this.wallets.spend(tx, buyerId, orderTotal, {});
      }

      const created = await tx.order.create({
        data: {
          buyerId,
          organizationId: dto.organizationId,
          paymentMethod: dto.paymentMethod,
          status: 'PENDING',
          deliveryLatitude: dto.deliveryLatitude,
          deliveryLongitude: dto.deliveryLongitude,
          deliveryAddressText: dto.deliveryAddressText,
          isGift: !!dto.isGift,
          recipientId: dto.isGift ? dto.recipientId : undefined,
          giftMessage: dto.isGift ? dto.giftMessage : undefined,
          giftSenderAnonymous: dto.isGift ? !!dto.giftSenderAnonymous : false,
          requiresPrescription,
          prescriptionStatus: requiresPrescription ? 'PENDING_UPLOAD' : 'NOT_REQUIRED',
          // Manual-MFS orders need a TrxID before the vendor will confirm
          // them; cash orders have nothing to verify; wallet payment is
          // already confirmed money the instant the spend above succeeds.
          paymentVerification:
            dto.paymentMethod === 'CASH_ON_DELIVERY'
              ? 'NOT_SUBMITTED'
              : dto.paymentMethod === 'WALLET'
                ? 'VERIFIED'
                : 'PENDING_VERIFICATION',
          // Escrow only ever applies to wallet payments - see the
          // EscrowStatus schema comment for the full rationale. Every
          // other payment method goes straight to the vendor, so escrow
          // is simply not applicable to it.
          escrowStatus: dto.paymentMethod === 'WALLET' ? 'HELD' : 'NOT_APPLICABLE',
          escrowHeldAt: dto.paymentMethod === 'WALLET' ? new Date() : undefined,
          items: { create: itemsWithPrice },
        },
        include: {
          items: true,
          buyer: { select: SAFE_BUYER_SELECT },
          recipient: { select: SAFE_BUYER_SELECT },
          organization: { select: ORG_WITH_OWNER_SELECT },
        },
      });

      // Backfill the orderId onto the wallet-spend ledger entry now that
      // the order actually exists - keeps the ledger fully traceable
      // back to what was bought.
      if (walletTxnId) {
        await tx.walletTransaction.update({
          where: { id: walletTxnId },
          data: { orderId: created.id },
        });
      }

      return created;
    });

    await this.notifications.notifyOrderCreated(order);
    if (order.isGift && order.recipientId) {
      // Recipient gets their own notification - a different message than
      // the buyer's order-confirmation one, since from the recipient's side
      // this isn't "your order was placed", it's "someone sent you a gift".
      await this.notifications.notifyGiftReceived(order).catch(() => {
        // Non-fatal: notification failure should never roll back a
        // successfully placed and paid-for order.
      });
    }

    // Fraud detection runs AFTER the order is fully created and never
    // blocks or delays the buyer - a flag just adds to the admin review
    // queue, the order itself proceeds exactly as normal either way.
    const totalAmount = order.items.reduce((sum, it) => sum + Number(it.price) * it.quantity, 0);
    await this.fraudDetection.evaluateNewOrder(order.id, buyerId, dto.organizationId, totalAmount);

    return order;
  }

  // Restores stock for a cancelled order - mirrors the decrement in
  // create() so cancelling a confirmed-but-not-yet-shipped order doesn't
  // permanently lose that stock to a sale that never actually happened.
  private async restoreStock(orderId: string) {
    const items = await this.prisma.orderItem.findMany({ where: { orderId } });
    for (const item of items) {
      // Only give back stock that is tracked (null = untracked, leave it).
      if (item.variantId) {
        await this.prisma.productVariant.updateMany({
          where: { id: item.variantId, stockCount: { not: null } },
          data: { stockCount: { increment: item.quantity } },
        });
      } else {
        await this.prisma.product.updateMany({
          where: { id: item.productId, stockCount: { not: null } },
          data: { stockCount: { increment: item.quantity } },
        });
      }
    }
  }

  findMine(buyerId: string) {
    return this.prisma.order.findMany({
      where: { buyerId },
      include: {
        items: { include: { product: true, variant: true } },
        organization: { select: ORG_WITH_OWNER_SELECT },
        recipient: { select: SAFE_BUYER_SELECT },
        shipments: SHIPMENT_SUMMARY,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // Gifts this user has RECEIVED from someone else - separate from
  // findMine (which is what they bought/sent). Shown on its own "Gifts for
  // you" section rather than mixed into the normal order list, since from
  // the recipient's side these aren't purchases they made.
  findGiftsReceived(recipientId: string) {
    return this.prisma.order.findMany({
      where: { recipientId, isGift: true },
      include: {
        items: { include: { product: true, variant: true } },
        organization: { select: ORG_WITH_OWNER_SELECT },
        // Only expose the sender's identity if they chose NOT to stay
        // anonymous - otherwise this field is omitted entirely rather
        // than relying on the frontend to remember to hide it.
        buyer: { select: SAFE_BUYER_SELECT },
      },
      orderBy: { createdAt: 'desc' },
    }).then((orders) =>
      orders.map((o) => ({
        ...o,
        buyer: o.giftSenderAnonymous ? null : o.buyer,
      })),
    );
  }

  findByOrganization(organizationId: string) {
    return this.prisma.order.findMany({
      where: { organizationId },
      include: {
        items: { include: { product: true, variant: true } },
        buyer: { select: SAFE_BUYER_SELECT },
        recipient: { select: SAFE_BUYER_SELECT },
        shipments: SHIPMENT_SUMMARY,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // Single order detail, with everything an invoice/receipt needs. The
  // buyer who placed it, the vendor who owns it, the GIFT RECIPIENT (if
  // this is a gift order), or an admin can view it - an order is private,
  // not a public resource.
  async findOne(orderId: string, userId: string, role: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: { include: { product: true, variant: true } },
        buyer: { select: SAFE_BUYER_SELECT },
        recipient: { select: SAFE_BUYER_SELECT },
        organization: { select: ORG_WITH_OWNER_SELECT },
        rider: { select: { fullName: true, phone: true } },
        shipments: SHIPMENT_SUMMARY,
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    const isBuyer = order.buyerId === userId;
    const isRecipient = order.recipientId === userId;
    const isVendorOwner = order.organization.ownerUserId === userId;
    if (role !== 'ADMIN' && !isBuyer && !isRecipient && !isVendorOwner) {
      throw new ForbiddenException("This isn't your order");
    }
    // Recipient viewing an anonymous gift never sees the sender's identity,
    // even though they're an authorized viewer of the order itself.
    if (isRecipient && !isBuyer && order.giftSenderAnonymous) {
      return { ...order, buyer: null };
    }
    return order;
  }

  // Creates a real SkodePay hosted-checkout transaction for an existing
  // order (buyer picked SKODEPAY as the payment method). Only the
  // buyer who placed the order can start this - it costs the vendor's
  // SkodePay account a transaction attempt, so no one else should be
  // able to trigger it.
  async createSkodePayCheckout(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.buyerId !== userId) {
      throw new ForbiddenException("This isn't your order");
    }
    if (order.paymentMethod !== 'SKODEPAY') {
      throw new BadRequestException('This order was not placed with SkodePay');
    }
    if (order.skodePayCheckoutUrl) {
      // Already started - return the existing link instead of creating
      // a second transaction for the same order.
      return { ref: order.skodePayRef, checkoutUrl: order.skodePayCheckoutUrl };
    }

    const buyer = await this.prisma.user.findUnique({ where: { id: userId } });
    const total = order.items.reduce(
      (sum, it) => sum + Number(it.price) * it.quantity,
      0,
    );

    const checkout = await this.skodePay.createCheckout(
      order.organizationId,
      total,
      buyer?.fullName || 'Buyer',
      buyer?.phone || '',
      order.id,
    );

    await this.prisma.order.update({
      where: { id: orderId },
      data: { skodePayRef: checkout.ref, skodePayCheckoutUrl: checkout.checkoutUrl },
    });

    return checkout;
  }

  // Buyer returns from SkodePay's hosted checkout page - checks the
  // real transaction status and, if SkodePay confirms it completed,
  // moves the order to CONFIRMED (same effect as a manually-verified
  // bKash/Nagad payment, just with SkodePay having done the real
  // verification instead of the vendor eyeballing their SMS).
  async checkSkodePayStatus(orderId: string, userId: string) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Order not found');
    if (order.buyerId !== userId) {
      throw new ForbiddenException("This isn't your order");
    }
    if (!order.skodePayRef) {
      throw new BadRequestException('No SkodePay checkout was started for this order');
    }

    const status = await this.skodePay.checkStatus(order.organizationId, order.skodePayRef);

    if (status === 'completed' && order.status === 'PENDING') {
      const updated = await this.prisma.order.update({
        where: { id: orderId },
        data: { status: 'CONFIRMED', paymentVerification: 'VERIFIED', paymentVerifiedAt: new Date() },
        include: {
          buyer: { select: SAFE_BUYER_SELECT },
          organization: { select: ORG_WITH_OWNER_SELECT },
          items: { include: { product: true, variant: true } },
        },
      });
      await this.notifications.notifyOrderStatusChanged(updated);
      return { status: 'completed', order: updated };
    }

    return { status };
  }

  async updateStatus(
    orderId: string,
    userId: string,
    role: string,
    dto: UpdateOrderStatusDto,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { organization: { select: ORG_WITH_OWNER_SELECT } },
    });
    if (!order) throw new NotFoundException('Order not found');

    if (role !== 'ADMIN' && order.organization.ownerUserId !== userId) {
      throw new ForbiddenException('Not your organization order');
    }

    // Pharmacy safety gate: a prescription-required order can't be
    // confirmed/progressed until the vendor has actually approved the
    // uploaded prescription - prevents a vendor accidentally (or a buyer
    // pressuring them to) skip the one real safety check this vertical
    // needs. CANCELLED is always allowed regardless (a buyer backing out
    // shouldn't be blocked by an unresolved prescription).
    if (
      order.requiresPrescription &&
      order.prescriptionStatus !== 'APPROVED' &&
      dto.status !== 'CANCELLED' &&
      dto.status !== 'PENDING'
    ) {
      throw new BadRequestException(
        'This order needs an approved prescription before it can move forward',
      );
    }

    // Security: escrow money that was already paid out to the vendor
    // can't be clawed back by just flipping the order status - a vendor
    // who was genuinely paid shouldn't have their payout silently undone
    // by a later cancellation click.
    if (dto.status === 'CANCELLED' && order.escrowStatus === 'RELEASED') {
      throw new BadRequestException(
        'This order has already been paid out to the vendor and cannot be cancelled this way - contact support',
      );
    }

    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { status: dto.status },
      include: {
        buyer: { select: SAFE_BUYER_SELECT },
        organization: { select: ORG_WITH_OWNER_SELECT },
        items: { include: { product: true, variant: true } },
        shipments: SHIPMENT_SUMMARY,
      },
    });

    // Cancelling an order that had stock reserved gives it back - a
    // cancelled sale shouldn't permanently reduce the shop's inventory.
    if (dto.status === 'CANCELLED' && order.status !== 'CANCELLED') {
      await this.restoreStock(orderId);
      // Wallet-paid orders held in escrow get their credit refunded back
      // to the buyer's wallet (never cash, consistent with the wallet's
      // closed-loop rule) - the vendor was never actually paid since the
      // money was sitting in escrow, not yet released.
      if (order.escrowStatus === 'HELD') {
        const orderTotal = updated.items.reduce(
          (sum, it) => sum + Number(it.price) * it.quantity, 0,
        );
        await this.wallets.refund(order.buyerId, orderTotal, { orderId });
        await this.prisma.order.update({
          where: { id: orderId },
          data: { escrowStatus: 'REFUNDED' },
        });
      }
    }

    await this.notifications.notifyOrderStatusChanged(updated);
    return updated;
  }

  // Buyer-only: confirms they genuinely received/are satisfied with a
  // completed, wallet-paid order. This is the real signal escrow release
  // is meant to wait for - a vendor marking their own order COMPLETED is
  // not sufficient proof the buyer actually got what they paid for.
  async confirmDelivery(orderId: string, buyerId: string) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Order not found');
    if (order.buyerId !== buyerId) {
      throw new ForbiddenException('This is not your order');
    }
    if (order.status !== 'COMPLETED') {
      throw new BadRequestException('You can only confirm an order that has been marked completed');
    }
    if (order.escrowStatus !== 'HELD') {
      throw new BadRequestException('This order has no escrow payment to confirm');
    }
    return this.prisma.order.update({
      where: { id: orderId },
      data: { buyerConfirmedAt: new Date() },
    });
  }

  // Releases escrowed wallet funds to the vendor - a manual admin action
  // recording that the vendor was actually paid out (e.g. the admin sent
  // them a real bKash transfer for the held amount). Deliberately NOT
  // self-service for either side: a buyer can't release their own
  // escrow (they'd have no incentive to ever do it honestly once goods
  // are in hand), and a vendor can't release it themselves (defeats the
  // entire point of escrow as buyer protection). Requires the buyer to
  // have confirmed delivery first (real signal, not the vendor's own
  // say-so) - force=true lets an admin override that for a genuinely
  // unresponsive buyer, but every override is logged via
  // escrowReleasedById so it's always traceable to a specific admin
  // decision, not a silent bypass.
  async releaseEscrow(orderId: string, adminId: string, force = false) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Order not found');
    if (order.escrowStatus !== 'HELD') {
      throw new BadRequestException(
        `This order's escrow is ${order.escrowStatus}, not HELD - nothing to release`,
      );
    }
    if (order.status !== 'COMPLETED') {
      throw new BadRequestException(
        'Escrow can only be released once the order is marked COMPLETED (delivered)',
      );
    }
    if (!order.buyerConfirmedAt && !force) {
      throw new BadRequestException(
        'The buyer has not confirmed receipt yet - wait for their confirmation, or pass force=true to override as admin',
      );
    }
    return this.prisma.order.update({
      where: { id: orderId },
      data: {
        escrowStatus: 'RELEASED',
        escrowReleasedAt: new Date(),
        escrowReleasedById: adminId,
      },
    });
  }

  // Buyer submits proof of payment (TrxID) after paying the vendor's
  // bKash/Nagad number directly - see v3 plan Section 6, Path A.
  async submitPaymentProof(orderId: string, buyerId: string, dto: SubmitPaymentProofDto) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Order not found');
    if (order.buyerId !== buyerId) {
      throw new ForbiddenException('Not your order');
    }
    if (order.paymentMethod === 'CASH_ON_DELIVERY') {
      throw new BadRequestException('Cash on delivery orders do not need payment proof');
    }
    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: {
        paymentTrxId: dto.trxId,
        paymentVerification: 'PENDING_VERIFICATION',
      },
    });
    // Catches the single clearest fraud signal available for manual
    // bKash/Nagad payments: the exact same transaction ID submitted as
    // "proof" on more than one order.
    await this.fraudDetection.evaluatePaymentProof(orderId, dto.trxId);
    return updated;
  }

  // Vendor (or admin) checks the TrxID against their own bKash/Nagad
  // statement and confirms or rejects it - same manual-verification
  // pattern SkodePay itself uses, just without SkodePay's SMS automation.
  async verifyPayment(
    orderId: string,
    userId: string,
    role: string,
    dto: VerifyPaymentDto,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { organization: { select: ORG_WITH_OWNER_SELECT }, buyer: { select: SAFE_BUYER_SELECT } },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (role !== 'ADMIN' && order.organization.ownerUserId !== userId) {
      throw new ForbiddenException('Not your organization order');
    }
    if (!order.paymentTrxId) {
      throw new BadRequestException('Buyer has not submitted a payment TrxID yet');
    }

    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: {
        paymentVerification: dto.verification,
        paymentVerifiedAt: new Date(),
        // Verifying payment is a natural trigger to move the order
        // forward; rejecting it keeps the order PENDING so the buyer
        // can resubmit a corrected TrxID.
        status: dto.verification === 'VERIFIED' ? 'CONFIRMED' : order.status,
      },
      include: {
        buyer: { select: SAFE_BUYER_SELECT },
        organization: { select: ORG_WITH_OWNER_SELECT },
        items: { include: { product: true, variant: true } },
      },
    });

    await this.notifications.notifyOrderStatusChanged(updated);
    return updated;
  }

  // ───────────────────────── Pharmacy: prescription upload/review ─────────────────────────
  // Same two-step pattern as payment verification: buyer submits proof
  // (here, a photo instead of a TrxID), vendor/admin reviews and
  // approves/rejects. Only meaningful when requiresPrescription is true.
  async submitPrescription(orderId: string, buyerId: string, imageUrl: string) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Order not found');
    if (order.buyerId !== buyerId) {
      throw new ForbiddenException('Not your order');
    }
    if (!order.requiresPrescription) {
      throw new BadRequestException('This order does not need a prescription');
    }
    return this.prisma.order.update({
      where: { id: orderId },
      data: {
        prescriptionImageUrl: imageUrl,
        prescriptionStatus: 'PENDING_REVIEW',
        prescriptionRejectionNote: null,
      },
    });
  }

  // Vendor (or admin) reviews the uploaded prescription photo. Rejecting
  // resets it to PENDING_UPLOAD so the buyer can submit a clearer/correct
  // one instead of being stuck - mirrors how a rejected payment TrxID
  // still lets the buyer resubmit.
  async reviewPrescription(
    orderId: string,
    userId: string,
    role: string,
    decision: 'APPROVED' | 'REJECTED',
    note?: string,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { organization: { select: ORG_WITH_OWNER_SELECT } },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (role !== 'ADMIN' && order.organization.ownerUserId !== userId) {
      throw new ForbiddenException('Not your organization order');
    }
    if (order.prescriptionStatus !== 'PENDING_REVIEW') {
      throw new BadRequestException('No prescription is currently waiting for review on this order');
    }
    return this.prisma.order.update({
      where: { id: orderId },
      data: {
        prescriptionStatus: decision === 'APPROVED' ? 'APPROVED' : 'PENDING_UPLOAD',
        prescriptionReviewedAt: new Date(),
        prescriptionReviewedById: userId,
        prescriptionRejectionNote: decision === 'REJECTED' ? note : null,
      },
    });
  }
}
