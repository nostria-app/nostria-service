import { createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';

import config from '../config';
import type PrismaAccountRepository from '../database/PrismaAccountRepository';
import type PrismaPaymentRepository from '../database/PrismaPaymentRepository';
import RepositoryFactory from '../database/RepositoryFactory';
import { now } from '../helpers/now';
import { Account } from '../models/account';
import {
  AccountSubscription,
  extendExpiry,
} from '../models/accountSubscription';
import { Payment } from '../models/payment';
import { BillingCycle, Tier } from '../config/types';
import logger from '../utils/logger';
import validateUsername from '../routes/account/validateUsername';
import appleIapVerifier from './AppleIapVerifier';
import googlePlayIapVerifier from './GooglePlayIapVerifier';
import {
  getStoreProduct,
  resolvePriceCents,
  StoreName,
} from './storeProductCatalog';

export interface VerifyStorePurchaseInput {
  purchaseToken: string;
  pubkey: string;
  store: StoreName;
  productId?: string;
  username?: string | null;
  jwsRepresentation?: string;
}

export interface VerifyStorePurchaseResult {
  success: true;
  alreadyProcessed: boolean;
  isSandbox: boolean;
  paymentId: string;
  account: Account;
  store: StoreName;
  productId: string;
  transactionId: string;
}

export interface StoreRenewalResult {
  handled: boolean;
  pubkey?: string;
  action?: 'renewed' | 'revoked' | 'already-processed';
  paymentId?: string;
  reason?: string;
}

// UUIDv8 derived identically in InAppPurchaseService. Apple carries it across renewals.
function appleAccountToken(pubkey: string): string {
  const bytes = createHash('sha256').update(`nostria:app-store:${pubkey}`).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

interface StoreTransaction {
  isSandbox?: boolean;
  store: StoreName;
  transactionId: string;
  originalTransactionId: string;
  productId: string;
  purchaseDateMs: number;
  expiresDateMs?: number;
  appAccountToken?: string;
}

export class StorePurchaseService {
  async verifyAndActivate(input: VerifyStorePurchaseInput): Promise<VerifyStorePurchaseResult> {
    const pubkey = input.pubkey?.trim().toLowerCase();
    if (!pubkey || !/^[a-f0-9]{64}$/.test(pubkey)) {
      throw new StorePurchaseError(400, 'Invalid pubkey format. Must be 64 lowercase hex chars');
    }

    if (input.store !== 'app-store' && input.store !== 'play-store') {
      throw new StorePurchaseError(400, 'store must be app-store or play-store');
    }

    const token = (input.jwsRepresentation || input.purchaseToken || '').trim();
    if (!token) {
      throw new StorePurchaseError(400, 'purchaseToken is required');
    }

    let isSandbox = false;
    let productId: string;
    let transactionId: string;
    let originalTransactionId: string;
    let purchaseDateMs: number;
    let expiresDateMs: number | undefined;
    let appAccountToken: string | undefined;

    if (input.store === 'app-store') {
      if (!appleIapVerifier.isConfigured()) {
        throw new StorePurchaseError(
          503,
          'App Store verification is not configured on the server'
        );
      }

      const verified = await appleIapVerifier.verify(token, input.productId);
      isSandbox = verified.environment === 'Sandbox';
      appAccountToken = String(verified.raw.appAccountToken || '').toLowerCase();
      productId = verified.productId;
      transactionId = verified.transactionId;
      originalTransactionId = verified.originalTransactionId;
      purchaseDateMs = verified.purchaseDateMs;
      expiresDateMs = verified.expiresDateMs;
    } else {
      if (!input.productId) {
        throw new StorePurchaseError(400, 'productId is required for play-store purchases');
      }
      if (!googlePlayIapVerifier.isConfigured()) {
        throw new StorePurchaseError(
          503,
          'Play Store verification is not configured on the server'
        );
      }

      const verified = await googlePlayIapVerifier.verify(token, input.productId);
      productId = verified.productId || input.productId;
      transactionId = verified.orderId || token.slice(0, 64);
      originalTransactionId = token;
      purchaseDateMs = verified.purchaseDateMs;
      expiresDateMs = verified.expiresDateMs;
    }

    if (input.productId && input.productId !== productId) {
      throw new StorePurchaseError(
        400,
        `Product mismatch: expected ${input.productId}, got ${productId}`
      );
    }

    return RepositoryFactory.withStoreTransaction(originalTransactionId, async (accounts, payments) => {
      const previous = await payments.getLatestByStoreOriginalTransactionId(originalTransactionId, isSandbox);
      if (previous && (previous.pubkey !== pubkey || previous.paymentType !== input.store)) {
        throw new StorePurchaseError(409, 'Subscription belongs to another account');
      }
      // Legacy purchases without a token can only restore a previously linked subscription.
      if (input.store === 'app-store' && (!previous || appAccountToken) &&
          appAccountToken !== appleAccountToken(pubkey)) {
        throw new StorePurchaseError(409, 'App Store purchase does not match this account');
      }
      await accounts.lockForStorePurchase(pubkey);
      return this.activate(accounts, payments, pubkey, {
        store: input.store, isSandbox, productId, transactionId, originalTransactionId, purchaseDateMs, expiresDateMs,
      }, input.username);
    });
  }

  private async activate(
    accounts: PrismaAccountRepository,
    payments: PrismaPaymentRepository,
    pubkey: string,
    transaction: StoreTransaction,
    username?: string | null
  ): Promise<VerifyStorePurchaseResult> {
    const { store, productId, transactionId, originalTransactionId, purchaseDateMs, expiresDateMs,
      isSandbox = false } = transaction;
    const catalogProduct = getStoreProduct(productId);
    if (!catalogProduct) {
      throw new StorePurchaseError(400, 'Unknown store product');
    }
    if (store === 'app-store' && catalogProduct.kind !== 'subscription') {
      throw new StorePurchaseError(400, 'Unsupported App Store product');
    }
    if (catalogProduct.kind === 'subscription' &&
        (store === 'app-store' || expiresDateMs !== undefined) &&
        (!expiresDateMs || !Number.isFinite(expiresDateMs) || expiresDateMs <= now())) {
      throw new StorePurchaseError(400, 'Subscription is expired or has no valid expiry');
    }

    // Idempotency: if this store transaction was already applied, return success
    const existingPayment = await payments.getByStoreTransactionId(transactionId, isSandbox);
    if (existingPayment) {
      if (existingPayment.pubkey !== pubkey || existingPayment.paymentType !== store) {
        throw new StorePurchaseError(
          409,
          'This store transaction is already linked to a different account'
        );
      }

      let account = await accounts.getByPubkey(pubkey);
      // Older releases could persist a paid row before username validation failed.
      // Restore only the period Apple still verifies, never add another billing cycle.
      if (store === 'app-store' && expiresDateMs &&
          (!account || account.tier === 'free' || (account.expires && account.expires <= now()) ||
            (!isSandbox && account.subscription?.isSandbox))) {
        account = await this.applySubscriptionToAccount(accounts, {
          pubkey,
          tier: catalogProduct.tier,
          billingCycle: catalogProduct.billingCycle,
          priceCents: existingPayment.priceCents,
          isSandbox,
          transactionId,
          expiresDateMs,
        });
      }
      if (!account) {
        throw new StorePurchaseError(500, 'Payment exists but account is missing');
      }

      return {
        success: true,
        alreadyProcessed: true,
        isSandbox,
        paymentId: existingPayment.id,
        account,
        store,
        productId,
        transactionId,
      };
    }

    const tier = catalogProduct.tier;
    const billingCycle = catalogProduct.billingCycle;
    const priceCents = isSandbox ? 0 : resolvePriceCents(catalogProduct, store);
    const tierDetails = config.tiers[tier];
    if (!tierDetails) {
      throw new StorePurchaseError(500, `Tier config missing for ${tier}`);
    }

    const ts = now();
    const paymentId = `payment-store-${uuidv4()}`;

    const payment: Payment = {
      id: paymentId,
      type: 'payment',
      paymentType: store,
      lnHash: originalTransactionId || transactionId,
      lnInvoice: store,
      lnAmountSat: 0,
      purpose: 'subscription',
      tier,
      billingCycle,
      priceCents,
      pubkey,
      isSandbox,
      isPaid: !isSandbox,
      paid: isSandbox ? undefined : purchaseDateMs || ts,
      applied: ts,
      expires: expiresDateMs ?? ts,
      created: isSandbox ? purchaseDateMs : ts,
      modified: ts,
      storeTransactionId: transactionId,
      storeOriginalTransactionId: originalTransactionId,
      storeProductId: productId,
    };

    await payments.create(payment);

    const account = await this.applySubscriptionToAccount(accounts, {
      pubkey,
      tier,
      billingCycle,
      priceCents,
      isSandbox,
      transactionId,
      expiresDateMs,
      username,
    });

    logger.info(
      `Store purchase verified: store=${store} sandbox=${isSandbox} product=${productId} ` +
        `tx=${transactionId} pubkey=${pubkey.substring(0, 16)}... tier=${tier}`
    );

    return {
      success: true,
      alreadyProcessed: false,
      isSandbox,
      paymentId,
      account,
      store,
      productId,
      transactionId,
    };
  }

  async applyStoreRenewal(
    transaction: StoreTransaction & { revoked?: boolean }
  ): Promise<StoreRenewalResult> {
    return RepositoryFactory.withStoreTransaction(transaction.originalTransactionId, async (accounts, payments) => {
      const previous = await payments.getLatestByStoreOriginalTransactionId(
        transaction.originalTransactionId, transaction.isSandbox
      );
      if (!previous || previous.paymentType !== transaction.store) {
        return { handled: false, reason: 'No prior payment for this original transaction id' };
      }
      const pubkey = previous.pubkey;
      if (transaction.appAccountToken && transaction.appAccountToken.toLowerCase() !== appleAccountToken(pubkey)) {
        return { handled: false, reason: 'Subscription account mismatch' };
      }
      await accounts.lockForStorePurchase(pubkey);
      if (transaction.revoked) {
        const account = await accounts.getByPubkey(pubkey);
        // A delayed refund or expiry must not cancel a newer or independently extended plan.
        if (previous.storeTransactionId !== transaction.transactionId || !account?.expires ||
            !!account.subscription?.isSandbox !== !!transaction.isSandbox ||
            (account.subscription?.storeTransactionId && account.subscription.storeTransactionId !== transaction.transactionId) ||
            account.expires !== transaction.expiresDateMs || account.expires <= now()) {
          return { handled: true, action: 'already-processed' };
        }
        const ts = now();
        await accounts.update({ ...account, expires: ts, modified: ts });
        return { handled: true, pubkey, action: 'revoked' };
      }
      if (!getStoreProduct(transaction.productId) || transaction.purchaseDateMs < (previous.paid ?? previous.created)) {
        return { handled: false, reason: 'Unknown or superseded product' };
      }
      const result = await this.activate(accounts, payments, pubkey, transaction);
      return {
        handled: true, pubkey, action: result.alreadyProcessed ? 'already-processed' : 'renewed',
        paymentId: result.paymentId,
      };
    });
  }

  private async applySubscriptionToAccount(accounts: PrismaAccountRepository, params: {
    pubkey: string;
    tier: Tier;
    billingCycle: BillingCycle;
    priceCents: number;
    isSandbox: boolean;
    transactionId: string;
    expiresDateMs?: number;
    username?: string | null;
  }): Promise<Account> {
    const { pubkey, tier, billingCycle, priceCents, expiresDateMs, isSandbox, transactionId } = params;
    const ts = now();
    const existing = await accounts.getByPubkey(pubkey);
    const wasSandbox = !!existing?.subscription?.isSandbox;
    if (existing && existing.tier !== 'free') {
      // A test purchase may be finished and recorded while the real plan stays in effect.
      if (isSandbox && !wasSandbox && (!existing.expires || existing.expires > ts)) {
        return existing;
      }
      if (isSandbox === wasSandbox && expiresDateMs && (existing.expires ?? 0) > expiresDateMs) {
        return existing;
      }
    }
    const tierDetails = config.tiers[tier];

    let username: string | undefined;
    const trimmedUsername = params.username?.trim();
    if (trimmedUsername) {
      const usernameError = validateUsername(trimmedUsername);
      if (usernameError) {
        throw new StorePurchaseError(400, usernameError);
      }
      const taken = await accounts.isUsernameTaken(trimmedUsername, pubkey);
      if (taken) {
        throw new StorePurchaseError(409, 'Username is already taken');
      }
      username = trimmedUsername;
    }

    const subscription: AccountSubscription = {
      isSandbox,
      storeTransactionId: transactionId,
      tier,
      billingCycle,
      price: {
        priceCents,
        currency: 'USD',
      },
      entitlements: tierDetails.entitlements,
    };

    const newExpiry = expiresDateMs ?? extendExpiry(wasSandbox ? undefined : existing?.expires, billingCycle);
    if (existing) {
      return accounts.update({
        ...existing,
        tier,
        subscription,
        expires: newExpiry,
        modified: ts,
        username: subscription.entitlements.features.includes('USERNAME') && username
          ? username : existing.username,
      });
    }

    const canHaveUsername = subscription.entitlements.features.includes('USERNAME');

    const account: Account = {
      id: pubkey,
      type: 'account',
      pubkey,
      username: canHaveUsername ? username : undefined,
      tier,
      subscription,
      expires: newExpiry,
      created: ts,
      modified: ts,
    };

    return accounts.create(account);
  }
}

export class StorePurchaseError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'StorePurchaseError';
  }
}

export default new StorePurchaseService();
