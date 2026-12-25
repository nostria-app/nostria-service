import { prisma } from './prismaClient';
import PrismaAccountRepository from './PrismaAccountRepository';
import PrismaPaymentRepository from './PrismaPaymentRepository';

jest.mock('./prismaClient', () => ({
  prisma: { payment: { findMany: jest.fn() }, account: { findMany: jest.fn() } },
}));

it('excludes test transactions from investor periods and revenue totals', async () => {
  const findMany = jest.mocked(prisma.payment.findMany).mockResolvedValue([]);
  const payments = new PrismaPaymentRepository();
  await payments.getPaidSubscriptionPaymentsBetween(1, 2);
  await payments.getSubscriptionPaymentStats();
  expect(findMany).toHaveBeenCalledTimes(2);
  for (const [query] of findMany.mock.calls) {
    expect(query?.where).toMatchObject({ isSandbox: false, isPaid: true, purpose: 'subscription' });
  }
});

it('counts test users as accounts without inflating paid, active or expired plan counts', async () => {
  const account = { tier: 'premium', created: Date.now(), expires: Date.now() + 60000 };
  const sandbox = { ...account, subscription: { isSandbox: true, billingCycle: 'monthly' } };
  (prisma.account.findMany as jest.Mock).mockResolvedValue([
    { ...account, subscription: { billingCycle: 'yearly' } }, sandbox, { ...sandbox, expires: 1 },
  ]);
  const stats = await new PrismaAccountRepository().getAccountStats();
  expect(stats).toMatchObject({ total: 3, paid: 1, free: 2, activeSubscriptions: 1, expiredSubscriptions: 0 });
  expect(stats.tierCounts).toEqual({ premium: 1, free: 2 });
  expect(stats.billingCycleCounts).not.toHaveProperty('monthly');
});
