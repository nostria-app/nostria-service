import logger from '../utils/logger';
import appleIapVerifier from './AppleIapVerifier';
import storePurchaseService, { StoreRenewalResult } from './StorePurchaseService';

/**
 * App Store Server Notifications V2 payload envelope.
 * @see https://developer.apple.com/documentation/appstoreservernotifications
 */
interface AppleNotificationPayload {
  notificationType?: string;
  subtype?: string;
  notificationUUID?: string;
  version?: string;
  signedDate?: number;
  data?: {
    appAppleId?: number;
    bundleId?: string;
    environment?: string;
    signedTransactionInfo?: string;
    signedRenewalInfo?: string;
  };
}

export interface AppleNotificationResult {
  notificationType: string;
  subtype?: string;
  notificationUUID?: string;
  environment?: string;
  handled: boolean;
  action?: string;
  reason?: string;
}

/** Notification types that grant or extend access. */
const RENEWAL_TYPES = new Set(['SUBSCRIBED', 'DID_RENEW', 'OFFER_REDEEMED']);

/** Notification types that end access. */
const REVOKE_TYPES = new Set(['REFUND', 'REVOKE', 'EXPIRED', 'GRACE_PERIOD_EXPIRED']);

/**
 * Processes App Store Server Notifications V2 so subscription renewals, refunds and
 * expirations are reflected on the account without the client being online.
 */
export class AppleNotificationService {
  async handle(signedPayload: string): Promise<AppleNotificationResult> {
    if (!signedPayload || typeof signedPayload !== 'string') {
      throw new Error('Missing signedPayload');
    }

    const payload = appleIapVerifier.decodeSignedPayload(signedPayload) as AppleNotificationPayload;
    const notificationType = payload.notificationType || 'UNKNOWN';
    const environment = payload.data?.environment;

    logger.info(
      `App Store notification received: type=${notificationType} subtype=${payload.subtype || '-'} ` +
        `env=${environment || '-'} uuid=${payload.notificationUUID || '-'}`
    );

    const base: AppleNotificationResult = {
      notificationType,
      subtype: payload.subtype,
      notificationUUID: payload.notificationUUID,
      environment,
      handled: false,
    };

    if (notificationType === 'TEST') {
      return { ...base, handled: true, action: 'test' };
    }

    const signedTransactionInfo = payload.data?.signedTransactionInfo;
    if (!signedTransactionInfo) {
      return { ...base, reason: 'Notification has no signedTransactionInfo' };
    }

    const decodedTransaction = appleIapVerifier.decodeSignedPayload(signedTransactionInfo);
    const transactionId = String(decodedTransaction.transactionId || '');
    if (!transactionId) {
      return { ...base, reason: 'Transaction payload has no transactionId' };
    }

    if (!RENEWAL_TYPES.has(notificationType) && !REVOKE_TYPES.has(notificationType)) {
      return { ...base, handled: true, action: 'ignored' };
    }

    // The envelope is an untrusted lookup hint. Only Apple's API can authorize a change.
    const tx = await appleIapVerifier.getTransaction(transactionId);
    base.environment = tx.environment;
    const revoked = !!tx.revocationDateMs;
    if (tx.raw.isUpgraded === true || (!revoked && (!tx.expiresDateMs || tx.expiresDateMs <= Date.now()))) {
      return { ...base, handled: true, action: 'ignored' };
    }
    if (REVOKE_TYPES.has(notificationType) && !revoked) {
      return { ...base, handled: false, reason: 'Apple did not confirm revocation' };
    }
    const result = await storePurchaseService.applyStoreRenewal({
      store: 'app-store',
      isSandbox: tx.environment === 'Sandbox',
      transactionId: tx.transactionId,
      originalTransactionId: tx.originalTransactionId,
      productId: tx.productId,
      purchaseDateMs: tx.purchaseDateMs,
      expiresDateMs: tx.expiresDateMs,
      appAccountToken: typeof tx.raw.appAccountToken === 'string' ? tx.raw.appAccountToken : undefined,
      revoked,
    });
    return this.toResult(base, result);
  }

  private toResult(
    base: AppleNotificationResult,
    result: StoreRenewalResult
  ): AppleNotificationResult {
    return {
      ...base,
      handled: result.handled,
      action: result.action,
      reason: result.reason,
    };
  }
}

export default new AppleNotificationService();
