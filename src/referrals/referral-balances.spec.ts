import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ReferralsService } from './referrals.service';

const owner = (id: number, parentDealerId: number | null = null, role = 'dealer') => ({
  id, parentDealerId, role: { name: role }, isActive: true, deletedAt: null,
  networkSuspended: false, networkSuspendedByAdmin: false,
});
const createdAt = new Date('2026-01-01T10:00:00Z');
const reward = (id: number, profileId: number, paid = true) => ({
  id, profileId, createdAt, terms: { version: 1, mode: 'CUSTOM_PERCENT', percent: '20' },
  earnedAmount: '9876.54', availableAmount: '9876.54',
  order: { number: 'ORD-' + id, estimate: {
    id, status: { name: 'Ordered' }, rateT: '1000.00', priceT: '1500.00', totalPayable: '1605.00', taxRate: '0.07',
    order: { id, rate: '1000.00', saleSubtotal: '1500.00', status: { name: 'Pending' } },
    payments: paid ? [{ id, sequence: 1, type: 'MATERIAL', status: 'PAID', baseAmount: '1605.00' }] : [],
  } },
});
const sum = (amount: string) => ({ _sum: { amount: new Prisma.Decimal(amount) } });
const zero = { available: '0.00', reserved: '0.00', pending: '0.00', adjustmentDebt: '0.00' };

function fixture() {
  const users = [owner(1, null, 'client'), owner(2), owner(3, 2), owner(4, 3)];
  const profiles = [{ id: 11, userId: 1 }, { id: 12, userId: 2 }, { id: 13, userId: 3 }];
  const db = {
    user: {
      findUnique: jest.fn(async ({ where }) => users.find(u => u.id === where.id)),
      findMany: jest.fn(async ({ where }) => users.filter(u => where.id.in.includes(u.id))),
    },
    referralProfile: {
      findUnique: jest.fn(async ({ where }) => profiles.find(p => p.userId === where.userId)),
      findMany: jest.fn(async ({ where }) => profiles.filter(p => where.userId.in.includes(p.userId))),
    },
    referralReward: { findMany: jest.fn().mockResolvedValue([]) },
    referralPayout: {
      aggregate: jest.fn().mockResolvedValue(sum('0')), groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const service = new ReferralsService(null as never, null as never, null as never);
  const tx = db as unknown as Prisma.TransactionClient;
  return { db, users, service, tx };
}

describe('Read-only referral balances for administrators', () => {
  it('matches the live personal balances without per-user reads or offsetting different accounts', async () => {
    const { db, users, service, tx } = fixture();
    const reversed = reward(4, 12);
    reversed.order.estimate.status.name = 'Canceled';
    const rewards = [reward(1, 11), reward(2, 11, false), reward(3, 12), reversed];
    db.referralReward.findMany.mockResolvedValueOnce(rewards);
    db.referralPayout.groupBy.mockResolvedValueOnce([
      { profileId: 11, status: 'REQUESTED', ...sum('12.34') },
      { profileId: 11, status: 'PROCESSING', ...sum('10.00') },
      { profileId: 11, status: 'PAID', ...sum('7.65') },
      { profileId: 11, status: 'CANCELED', ...sum('19.00') },
      { profileId: 12, status: 'PAID', ...sum('125.00') },
      { profileId: 13, status: 'REQUESTED', ...sum('1.00') },
    ]);
    const result = await service.personalBalances(tx, users);
    expect(result.get(1)).toEqual({ ...zero, available: '70.01', reserved: '22.34', pending: '100.00' });
    expect(result.get(2)).toEqual({ ...zero, adjustmentDebt: '25.00' });
    expect(result.get(3)).toEqual({ ...zero, reserved: '1.00', adjustmentDebt: '1.00' });
    expect(result.get(4)).toEqual(zero);
    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.referralProfile.findMany).toHaveBeenCalledTimes(1);
    expect(db.referralProfile.findUnique).not.toHaveBeenCalled();
    expect(db.referralReward.findMany).toHaveBeenCalledTimes(1);
    expect(db.referralPayout.groupBy).toHaveBeenCalledWith({
      by: ['profileId', 'status'], _sum: { amount: true },
      where: { profileId: { in: [11, 12, 13] }, status: { in: ['REQUESTED', 'PROCESSING', 'PAID'] } },
    });
    expect(db.referralPayout.aggregate).not.toHaveBeenCalled();
    db.referralReward.findMany.mockImplementation(async ({ where }) => rewards.filter(r => r.profileId === where.profileId));
    for (const amount of ['22.34', '7.65', '0', '125', '1', '0']) db.referralPayout.aggregate.mockResolvedValueOnce(sum(amount));
    for (const user of users) expect(result.get(user.id)).toEqual(await service.personalBalance(tx, user.id));
  });

  it('carries the cursor across batches of live reward calculations', async () => {
    const { db, users, service, tx } = fixture();
    db.referralReward.findMany.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => reward(i + 1, 12)))
      .mockResolvedValueOnce([reward(103, 11), reward(105, 12)]);
    const balances = await service.personalBalances(tx, users);
    expect(db.referralReward.findMany.mock.calls[1][0].where).toEqual({ profileId: { in: [11, 12, 13] }, id: { gt: 100 } });
    expect(balances.get(1)?.available).toBe('100.00');
    expect(balances.get(2)?.available).toBe('10100.00');
  });

  it.each([{ networkSuspended: true }, { networkSuspendedByAdmin: true }, { deletedAt: new Date() }, { isActive: false }])(
    'checks even filtered-out ancestors, without reading any blocked account rewards (%j)', async block => {
      const { db, users, service, tx } = fixture();
      Object.assign(users[1], block);
      const balances = await service.personalBalances(tx, [users[3], owner(5, 3)]);
      expect(balances.size).toBe(0);
      expect(db.user.findMany).toHaveBeenCalledTimes(2);
      expect(db.referralProfile.findMany).not.toHaveBeenCalled();
      expect(await service.personalBalance(tx, 4)).toBeNull();
      await expect(service.balanceHistory(tx, 4)).rejects.toThrow(ForbiddenException);
      expect(db.referralProfile.findUnique).not.toHaveBeenCalled();
    },
  );

  it('omits unavailable networks, cycles, excess depth and non-commercial roles', async () => {
    const { db, users, service, tx } = fixture();
    users.push(owner(5, 4), owner(6, 5), owner(7, 8), owner(8, 7), owner(9, 99),
      owner(10, null, 'technician'), owner(11, null, 'admin'), owner(12, null, 'operator'));
    const balances = await service.personalBalances(tx, users.slice(4));
    expect([...balances.keys()]).toEqual([5]);
    for (const user of users.slice(4)) expect(balances.get(user.id) ?? null).toEqual(await service.personalBalance(tx, user.id));
    expect(db.referralReward.findMany).not.toHaveBeenCalled();
  });

  it('pages current rewards and withdrawals with only the fields for the balance history', async () => {
    const { db, service, tx } = fixture();
    const payments = Array.from({ length: 41 }, (_, i) => ({
      id: 100 - i, amount: new Prisma.Decimal('1.30'), status: 'PAID', createdAt, bankName: 'private', encryptedDestination: 'private',
    }));
    db.referralPayout.findMany.mockResolvedValueOnce(payments);
    db.referralReward.findMany.mockResolvedValueOnce([reward(44, 11, false)]);
    const result = await service.balanceHistory(tx, 1, 2);
    expect(result.hasMore).toBe(true);
    expect(result.rewards).toEqual([{ id: 44, amount: '100.00', available: '0.00', reason: 'PENDING_PAYMENT', orderNumber: 'ORD-44', createdAt }]);
    expect(result.payouts).toHaveLength(40);
    expect(result.payouts[0]).toEqual({ id: 100, amount: '1.30', requestedAt: createdAt, status: 'PAID' });
    expect(db.referralPayout.findMany).toHaveBeenCalledWith({
      where: { profileId: 11 }, orderBy: { id: 'desc' }, select: { id: true, createdAt: true, amount: true, status: true },
      skip: 40, take: 41,
    });
    expect(db.referralReward.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { profileId: 11 }, skip: 40, take: 41 }));
    expect(await service.balanceHistory(tx, 4)).toEqual({ rewards: [], payouts: [], hasMore: false });
    expect(db.referralReward.findMany).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, 1.2, Number.NaN, 1000001])('rejects invalid page %s before reading data', async page => {
    const { db, service, tx } = fixture();
    await expect(service.balanceHistory(tx, 1, page)).rejects.toThrow(BadRequestException);
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});
