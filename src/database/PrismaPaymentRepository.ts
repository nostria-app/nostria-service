import type { Prisma } from '@prisma/client';
import { Payment } from "../models/payment";
import { PrismaBaseRepository } from "./PrismaBaseRepository";
import logger from "../utils/logger";
import { now } from "../helpers/now";

class PrismaPaymentRepository extends PrismaBaseRepository {
  constructor(client?: Prisma.TransactionClient) {
    super('payment', client);
  }

  private transformPrismaPaymentToPayment(prismaPayment: any): Payment {
    return {
      id: prismaPayment.id,
      type: 'payment',
      paymentType: prismaPayment.paymentType,
      lnHash: prismaPayment.lnHash,
      lnInvoice: prismaPayment.lnInvoice,
      lnAmountSat: prismaPayment.lnAmountSat,
      purpose: prismaPayment.purpose,
      tier: prismaPayment.tier,
      billingCycle: prismaPayment.billingCycle,
      priceCents: prismaPayment.priceCents,
      creditNanosUsd: prismaPayment.creditNanosUsd ? Number(prismaPayment.creditNanosUsd) : undefined,
      isSandbox: prismaPayment.isSandbox,
      isPaid: prismaPayment.isPaid,
      paid: prismaPayment.paid ? Number(prismaPayment.paid) : undefined,
      applied: prismaPayment.applied ? Number(prismaPayment.applied) : undefined,
      expires: Number(prismaPayment.expires),
      pubkey: prismaPayment.pubkey,
      created: Number(prismaPayment.created),
      modified: Number(prismaPayment.modified),
      storeTransactionId: prismaPayment.storeTransactionId || undefined,
      storeOriginalTransactionId: prismaPayment.storeOriginalTransactionId || undefined,
      storeProductId: prismaPayment.storeProductId || undefined,
    };
  }

  async create(payment: Payment): Promise<Payment> {
    try {
      const paymentData = {
        id: payment.id,
        paymentType: payment.paymentType,
        lnHash: payment.lnHash,
        lnInvoice: payment.lnInvoice,
        lnAmountSat: payment.lnAmountSat,
        purpose: payment.purpose || 'subscription',
        tier: payment.tier,
        billingCycle: payment.billingCycle,
        priceCents: payment.priceCents,
        creditNanosUsd: payment.creditNanosUsd ? BigInt(payment.creditNanosUsd) : null,
        isSandbox: payment.isSandbox,
        isPaid: payment.isPaid,
        paid: payment.paid ? BigInt(payment.paid) : null,
        applied: payment.applied ? BigInt(payment.applied) : null,
        expires: BigInt(payment.expires),
        pubkey: payment.pubkey,
        created: BigInt(payment.created),
        modified: BigInt(payment.modified),
        storeTransactionId: payment.storeTransactionId || null,
        storeOriginalTransactionId: payment.storeOriginalTransactionId || null,
        storeProductId: payment.storeProductId || null,
      };

      const result = await this.prisma.payment.create({
        data: paymentData
      });

      logger.info(`Created payment: ${payment.id}`);
      return this.transformPrismaPaymentToPayment(result);
    } catch (error) {
      this.handlePrismaError(error, 'create');
    }
  }

  async update(payment: Payment): Promise<Payment> {
    try {
      const paymentData = {
        paymentType: payment.paymentType,
        lnHash: payment.lnHash,
        lnInvoice: payment.lnInvoice,
        lnAmountSat: payment.lnAmountSat,
        purpose: payment.purpose || 'subscription',
        tier: payment.tier,
        billingCycle: payment.billingCycle,
        priceCents: payment.priceCents,
        creditNanosUsd: payment.creditNanosUsd ? BigInt(payment.creditNanosUsd) : null,
        isSandbox: payment.isSandbox,
        isPaid: payment.isPaid,
        paid: payment.paid ? BigInt(payment.paid) : null,
        applied: payment.applied ? BigInt(payment.applied) : null,
        expires: BigInt(payment.expires),
        modified: BigInt(payment.modified || now()),
        storeTransactionId: payment.storeTransactionId || null,
        storeOriginalTransactionId: payment.storeOriginalTransactionId || null,
        storeProductId: payment.storeProductId || null,
      };

      const result = await this.prisma.payment.update({
        where: { id: payment.id },
        data: paymentData
      });

      logger.info(`Updated payment: ${payment.id}`);
      return this.transformPrismaPaymentToPayment(result);
    } catch (error) {
      this.handlePrismaError(error, 'update');
    }
  }

  async get(id: string, pubkey: string): Promise<Payment | null> {
    try {
      const result = await this.prisma.payment.findFirst({
        where: { 
          id: id,
          pubkey: pubkey 
        }
      });

      return result ? this.transformPrismaPaymentToPayment(result) : null;
    } catch (error) {
      logger.error('Failed to get payment by id:', error);
      throw new Error(`Failed to get payment: ${(error as Error).message}`);
    }
  }

  async getByStoreTransactionId(storeTransactionId: string, isSandbox = false): Promise<Payment | null> {
    try {
      const result = await this.prisma.payment.findUnique({
        where: { storeTransactionId_isSandbox: { storeTransactionId, isSandbox } },
      });

      return result ? this.transformPrismaPaymentToPayment(result) : null;
    } catch (error) {
      logger.error('Failed to get payment by storeTransactionId:', error);
      throw new Error(`Failed to get payment: ${(error as Error).message}`);
    }
  }

  async getLatestByStoreOriginalTransactionId(
    storeOriginalTransactionId: string,
    isSandbox = false
  ): Promise<Payment | null> {
    try {
      const result = await this.prisma.payment.findFirst({
        where: { storeOriginalTransactionId, isSandbox },
        orderBy: [{ paid: 'desc' }, { created: 'desc' }],
      });

      return result ? this.transformPrismaPaymentToPayment(result) : null;
    } catch (error) {
      logger.error('Failed to get payment by storeOriginalTransactionId:', error);
      throw new Error(`Failed to get payment: ${(error as Error).message}`);
    }
  }

  async getAllPayments(limit: number = 100): Promise<Payment[]> {
    try {
      const results = await this.prisma.payment.findMany({
        orderBy: { created: 'desc' },
        take: limit
      });

      return results.map((result: any) => this.transformPrismaPaymentToPayment(result));
    } catch (error) {
      logger.error('Failed to get all payments:', error);
      throw new Error(`Failed to get payments: ${(error as Error).message}`);
    }
  }

  async getPaymentsByPubkey(pubkey: string, limit: number = 50): Promise<Payment[]> {
    try {
      const results = await this.prisma.payment.findMany({
        where: { pubkey },
        orderBy: { created: 'desc' },
        take: limit
      });

      return results.map((result: any) => this.transformPrismaPaymentToPayment(result));
    } catch (error) {
      logger.error('Failed to get payments by pubkey:', error);
      throw new Error(`Failed to get payments: ${(error as Error).message}`);
    }
  }

  async getPaidSubscriptionPaymentsBetween(start: number, end: number): Promise<Payment[]> {
    try {
      const results = await this.prisma.payment.findMany({
        where: {
          isSandbox: false,
          isPaid: true,
          purpose: 'subscription',
          tier: {
            not: 'free',
          },
          paid: {
            gte: BigInt(start),
            lt: BigInt(end),
          },
        },
        orderBy: { paid: 'asc' },
      });

      return results.map((result: any) => this.transformPrismaPaymentToPayment(result));
    } catch (error) {
      logger.error('Failed to get paid subscription payments by period:', error);
      throw new Error(`Failed to get payments: ${(error as Error).message}`);
    }
  }

  async getSubscriptionPaymentStats(): Promise<any> {
    try {
      const ts = now();
      const date = new Date();
      const currentMonthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
      const thirtyDaysAgo = ts - (30 * 24 * 60 * 60 * 1000);
      const ninetyDaysAgo = ts - (90 * 24 * 60 * 60 * 1000);
      const payments = await this.prisma.payment.findMany({
        where: {
          isSandbox: false,
          isPaid: true,
          purpose: 'subscription',
          tier: {
            not: 'free',
          },
          paid: {
            not: null,
          },
        },
        select: {
          tier: true,
          billingCycle: true,
          priceCents: true,
          lnAmountSat: true,
          paid: true,
        },
      });

      const stats = {
        paidSubscriptionPayments: payments.length,
        paidSubscriptionRevenueCents: 0,
        paidSubscriptionRevenueSat: 0,
        averagePaidSubscriptionCents: 0,
        averagePaidSubscriptionSat: 0,
        currentMonthRevenueCents: 0,
        currentMonthRevenueSat: 0,
        last30DaysRevenueCents: 0,
        last30DaysRevenueSat: 0,
        last90DaysRevenueCents: 0,
        last90DaysRevenueSat: 0,
        last30DaysPayments: 0,
        last90DaysPayments: 0,
        tierRevenueCents: {} as Record<string, number>,
        tierRevenueSat: {} as Record<string, number>,
        billingCycleRevenueCents: {} as Record<string, number>,
        billingCycleRevenueSat: {} as Record<string, number>,
        billingCyclePaymentCounts: {} as Record<string, number>,
      };

      for (const payment of payments) {
        const tier = payment.tier || 'unknown';
        const billingCycle = payment.billingCycle || 'unknown';
        const paid = payment.paid ? Number(payment.paid) : 0;
        const priceCents = payment.priceCents || 0;
        const amountSat = payment.lnAmountSat || 0;

        stats.paidSubscriptionRevenueCents += priceCents;
        stats.paidSubscriptionRevenueSat += amountSat;
        stats.tierRevenueCents[tier] = (stats.tierRevenueCents[tier] || 0) + priceCents;
        stats.tierRevenueSat[tier] = (stats.tierRevenueSat[tier] || 0) + amountSat;
        stats.billingCycleRevenueCents[billingCycle] = (stats.billingCycleRevenueCents[billingCycle] || 0) + priceCents;
        stats.billingCycleRevenueSat[billingCycle] = (stats.billingCycleRevenueSat[billingCycle] || 0) + amountSat;
        stats.billingCyclePaymentCounts[billingCycle] = (stats.billingCyclePaymentCounts[billingCycle] || 0) + 1;

        if (paid >= currentMonthStart) {
          stats.currentMonthRevenueCents += priceCents;
          stats.currentMonthRevenueSat += amountSat;
        }

        if (paid >= thirtyDaysAgo) {
          stats.last30DaysRevenueCents += priceCents;
          stats.last30DaysRevenueSat += amountSat;
          stats.last30DaysPayments += 1;
        }

        if (paid >= ninetyDaysAgo) {
          stats.last90DaysRevenueCents += priceCents;
          stats.last90DaysRevenueSat += amountSat;
          stats.last90DaysPayments += 1;
        }
      }

      stats.averagePaidSubscriptionCents = payments.length > 0
        ? Math.round(stats.paidSubscriptionRevenueCents / payments.length)
        : 0;
      stats.averagePaidSubscriptionSat = payments.length > 0
        ? Math.round(stats.paidSubscriptionRevenueSat / payments.length)
        : 0;

      return stats;
    } catch (error) {
      logger.error('Failed to get subscription payment stats:', error);
      throw new Error(`Failed to get subscription payment stats: ${(error as Error).message}`);
    }
  }

  async deletePayment(id: string, pubkey: string): Promise<void> {
    try {
      await this.prisma.payment.delete({
        where: { id }
      });

      logger.info(`Deleted payment: ${id}`);
    } catch (error) {
      this.handlePrismaError(error, 'delete');
    }
  }

  // Additional helper methods
  async getUnpaidPayments(limit: number = 100): Promise<Payment[]> {
    try {
      const results = await this.prisma.payment.findMany({
        where: { isPaid: false, isSandbox: false },
        orderBy: { created: 'asc' },
        take: limit
      });

      return results.map((result: any) => this.transformPrismaPaymentToPayment(result));
    } catch (error) {
      logger.error('Failed to get unpaid payments:', error);
      throw new Error(`Failed to get unpaid payments: ${(error as Error).message}`);
    }
  }

  async getExpiredPayments(): Promise<Payment[]> {
    try {
      const results = await this.prisma.payment.findMany({
        where: {
          expires: {
            lt: BigInt(now())
          },
          isPaid: false,
          isSandbox: false
        }
      });

      return results.map((result: any) => this.transformPrismaPaymentToPayment(result));
    } catch (error) {
      logger.error('Failed to get expired payments:', error);
      throw new Error(`Failed to get expired payments: ${(error as Error).message}`);
    }
  }
}

export default PrismaPaymentRepository;
