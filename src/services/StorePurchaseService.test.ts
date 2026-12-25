import config from '../config';
import { prisma } from '../database/prismaClient';
import appleIapVerifier from './AppleIapVerifier';
import appleNotifications from './AppleNotificationService';
import service from './StorePurchaseService';

jest.mock('../database/prismaClient', () => ({
  prisma: { $transaction: jest.fn() },
}));

const pubkey = 'a'.repeat(64);
const productId = 'nostria_premium_monthly';
const appAccountToken = '261c8488-dad6-8da6-b5e2-9253338133e3';
const purchase = { pubkey, purchaseToken: '123', productId, store: 'app-store' as const };
const tx = {
  originalTransactionId: '121', transactionId: '123', productId, environment: 'Production' as const,
  purchaseDateMs: Date.now() - 1000, expiresDateMs: Date.now() + 60000, raw: { appAccountToken },
};
const payment = {
  id: 'payment-1', pubkey, paymentType: 'app-store', storeTransactionId: '123',
  storeOriginalTransactionId: '121', paid: tx.purchaseDateMs,
};
const db = {
  $queryRaw: jest.fn(),
  payment: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
  account: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
};

beforeEach(() => {
  jest.resetAllMocks();
  (prisma.$transaction as jest.Mock).mockImplementation(async callback => callback(db));
  jest.spyOn(appleIapVerifier, 'isConfigured').mockReturnValue(true);
  jest.spyOn(appleIapVerifier, 'verify').mockResolvedValue(tx);
  db.payment.create.mockImplementation(({ data }) => data);
  db.account.create.mockImplementation(({ data }) => data);
  db.account.update.mockImplementation(({ data }) => ({ pubkey, ...data }));
});

afterEach(() => jest.restoreAllMocks());

it('activates an account in the payment transaction using the actual Apple expiry', async () => {
  const result = await service.verifyAndActivate(purchase);
  expect(result.account).toMatchObject({ pubkey, tier: 'premium', expires: tx.expiresDateMs });
  expect(db.payment.create).toHaveBeenCalledTimes(1);
  expect(prisma.$transaction).toHaveBeenCalledTimes(1);
});

it.each([undefined, Date.now() - 100])('never grants a fresh cycle for expiry %s', async expiresDateMs => {
  jest.mocked(appleIapVerifier.verify).mockResolvedValue({ ...tx, expiresDateMs });
  await expect(service.verifyAndActivate(purchase)).rejects.toMatchObject({ statusCode: 400 });
  expect(db.payment.create).not.toHaveBeenCalled();
});

it('rejects first claims by a different account and cross-account renewals', async () => {
  await expect(service.verifyAndActivate({ ...purchase, pubkey: 'b'.repeat(64) }))
    .rejects.toMatchObject({ statusCode: 409 });
  db.payment.findFirst.mockResolvedValue({ ...payment, pubkey: 'b'.repeat(64), storeTransactionId: '122' });
  await expect(service.verifyAndActivate(purchase)).rejects.toMatchObject({ statusCode: 409 });
  expect(db.payment.create).not.toHaveBeenCalled();
});

it('restores a linked legacy subscription without charging or extending again', async () => {
  jest.mocked(appleIapVerifier.verify).mockResolvedValue({ ...tx, raw: {} });
  db.payment.findFirst.mockResolvedValue(payment);
  db.payment.findUnique.mockResolvedValue(payment);
  db.account.findUnique.mockResolvedValue({ pubkey, tier: 'premium', expires: tx.expiresDateMs });
  await expect(service.verifyAndActivate(purchase)).resolves.toMatchObject({ alreadyProcessed: true });
  expect(db.payment.create).not.toHaveBeenCalled();
  expect(db.account.update).not.toHaveBeenCalled();
});

it('repairs an earlier incomplete activation without creating a second payment', async () => {
  db.payment.findFirst.mockResolvedValue(payment);
  db.payment.findUnique.mockResolvedValue({ ...payment, priceCents: 999 });
  const result = await service.verifyAndActivate(purchase);
  expect(result.account).toMatchObject({ pubkey, tier: 'premium', expires: tx.expiresDateMs });
  expect(db.payment.create).not.toHaveBeenCalled();
});

it('applies a renewal once and switches to the newly paid tier', async () => {
  db.payment.findFirst.mockResolvedValue(payment);
  db.account.findUnique.mockResolvedValue({ pubkey, tier: 'premium', expires: tx.expiresDateMs });
  const renewal = {
    ...tx, transactionId: '124', store: purchase.store, productId: 'nostria_basic_monthly',
    purchaseDateMs: tx.expiresDateMs, expiresDateMs: tx.expiresDateMs + 60000,
  };
  await expect(service.applyStoreRenewal(renewal)).resolves.toMatchObject({ action: 'renewed' });
  expect(db.account.update.mock.calls[0][0].data).toMatchObject({
    tier: 'basic', expires: BigInt(renewal.expiresDateMs),
  });
  db.payment.findUnique.mockResolvedValue({ ...payment, storeTransactionId: '124' });
  await expect(service.applyStoreRenewal(renewal)).resolves.toMatchObject({ action: 'already-processed' });
  expect(db.payment.create).toHaveBeenCalledTimes(1);
});

it('ignores stale refunds and immediately ends the current refunded period', async () => {
  db.payment.findFirst.mockResolvedValue(payment);
  db.account.findUnique.mockResolvedValue({ pubkey, tier: 'premium', expires: tx.expiresDateMs });
  const refund = { ...tx, store: purchase.store, revoked: true };
  await service.applyStoreRenewal({ ...refund, transactionId: '122' });
  expect(db.account.update).not.toHaveBeenCalled();
  await service.applyStoreRenewal(refund);
  expect(Number(db.account.update.mock.calls[0][0].data.expires)).toBeLessThanOrEqual(Date.now());
});

describe('TestFlight', () => {
  const sandbox = { ...tx, environment: 'Sandbox' as const };
  const sandboxPayment = { ...payment, isSandbox: true, isPaid: false, priceCents: 0 };

  beforeEach(() => {
    jest.mocked(appleIapVerifier.verify).mockResolvedValue(sandbox);
  });

  it('grants full privileges until Apple expiry without recording money or a paid invoice', async () => {
    const result = await service.verifyAndActivate(purchase);
    expect(result.isSandbox).toBe(true);
    expect(result.account).toMatchObject({
      tier: 'premium', expires: tx.expiresDateMs,
      subscription: { isSandbox: true, entitlements: config.tiers.premium.entitlements },
    });
    expect(db.payment.create.mock.calls[0][0].data).toMatchObject({
      isSandbox: true, priceCents: 0, isPaid: false, paid: null, lnAmountSat: 0,
    });
    expect(db.payment.findFirst.mock.calls[0][0].where).toEqual({
      storeOriginalTransactionId: '121', isSandbox: true,
    });
    expect(db.payment.findUnique.mock.calls[0][0].where).toEqual({
      storeTransactionId_isSandbox: { storeTransactionId: '123', isSandbox: true },
    });
    db.payment.findFirst.mockResolvedValue(sandboxPayment);
    db.payment.findUnique.mockResolvedValue(sandboxPayment);
    db.account.findUnique.mockResolvedValue(result.account);
    await expect(service.verifyAndActivate(purchase)).resolves.toMatchObject({ alreadyProcessed: true });
    expect(db.payment.create).toHaveBeenCalledTimes(1);
    expect(db.account.update).not.toHaveBeenCalled();
  });

  it.each([null, Date.now() + 30000, tx.expiresDateMs])(
    'protects a real plan expiring at %s from purchases, renewals and refunds', async expires => {
      db.account.findUnique.mockResolvedValue({ pubkey, tier: 'basic', expires, username: 'existing' });
      const result = await service.verifyAndActivate({ ...purchase, username: 'replacement' });
      expect(result.account).toMatchObject({ tier: 'basic', username: 'existing' });
      expect(result.account.subscription?.isSandbox).toBeFalsy();
      db.payment.findFirst.mockResolvedValue(sandboxPayment);
      const event = { ...sandbox, store: purchase.store, isSandbox: true };
      await service.applyStoreRenewal({ ...event, transactionId: '124', expiresDateMs: tx.expiresDateMs + 60000 });
      await service.applyStoreRenewal({ ...event, revoked: true });
      expect(db.account.update).not.toHaveBeenCalled();
    }
  );

  it('ends the matching sandbox period on refund and leaves other periods intact', async () => {
    db.payment.findFirst.mockResolvedValue(sandboxPayment);
    const event = { ...sandbox, store: purchase.store, isSandbox: true, revoked: true };
    const account = { pubkey, tier: 'premium', expires: tx.expiresDateMs };
    db.account.findUnique.mockResolvedValueOnce({
      ...account, subscription: { isSandbox: true, storeTransactionId: '999' },
    });
    await service.applyStoreRenewal(event);
    expect(db.account.update).not.toHaveBeenCalled();
    db.account.findUnique.mockResolvedValueOnce({
      ...account, subscription: { isSandbox: true, storeTransactionId: tx.transactionId },
    });
    await expect(service.applyStoreRenewal(event)).resolves.toMatchObject({ action: 'revoked' });
    expect(Number(db.account.update.mock.calls[0][0].data.expires)).toBeLessThanOrEqual(Date.now());
  });

  it('replaces a longer sandbox plan immediately on a real purchase', async () => {
    db.account.findUnique.mockResolvedValue({
      pubkey, tier: 'premium_plus', expires: tx.expiresDateMs + 60000, subscription: { isSandbox: true },
    });
    jest.mocked(appleIapVerifier.verify).mockResolvedValue(tx);
    const result = await service.verifyAndActivate(purchase);
    expect(result.account).toMatchObject({
      tier: 'premium', expires: tx.expiresDateMs, subscription: { isSandbox: false },
    });
    expect(db.payment.create.mock.calls[0][0].data).toMatchObject({
      isSandbox: false, priceCents: 999, isPaid: true,
    });
  });

  it('takes the renewal environment from Apple even when the envelope disagrees', async () => {
    db.payment.findFirst.mockResolvedValue(sandboxPayment);
    db.account.findUnique.mockResolvedValue({
      pubkey, tier: 'premium', expires: tx.expiresDateMs, subscription: { isSandbox: true },
    });
    jest.spyOn(appleIapVerifier, 'decodeSignedPayload')
      .mockReturnValueOnce({ notificationType: 'DID_RENEW', data: {
        signedTransactionInfo: 'hint', environment: 'Production',
      } })
      .mockReturnValueOnce({ transactionId: '124' });
    jest.spyOn(appleIapVerifier, 'getTransaction').mockResolvedValue({
      ...sandbox, transactionId: '124', expiresDateMs: tx.expiresDateMs + 60000,
    });
    await expect(appleNotifications.handle('notification')).resolves.toMatchObject({
      action: 'renewed', environment: 'Sandbox',
    });
    expect(db.payment.create.mock.calls[0][0].data).toMatchObject({ isSandbox: true, isPaid: false, priceCents: 0 });
    expect(db.account.update.mock.calls[0][0].data).toMatchObject({
      expires: BigInt(tx.expiresDateMs + 60000), subscription: { isSandbox: true },
    });
  });
});

it('never takes revocation instructions from an unverified notification envelope', async () => {
  jest.spyOn(appleIapVerifier, 'decodeSignedPayload')
    .mockReturnValueOnce({ notificationType: 'REFUND', data: { signedTransactionInfo: 'input' } })
    .mockReturnValueOnce({ transactionId: '123', revocationDate: Date.now() });
  jest.spyOn(appleIapVerifier, 'getTransaction').mockResolvedValue(tx);
  await expect(appleNotifications.handle('notification')).resolves.toMatchObject({ handled: false });
  expect(prisma.$transaction).not.toHaveBeenCalled();
});
