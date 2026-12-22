import { Module, ValidationPipe, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import * as request from 'supertest';
import { RolesGuard } from '@/auth/guards/roles/roles.guard';
import { ResponsePrivacyInterceptor } from '@/common/response-privacy.interceptor';
import { NotificationsModule } from '@/notifications/notifications.module';
import { NotificationsService } from '@/notifications/notifications.service';
import { PrismaService } from '@/prisma/prisma.service';
import { MyBalanceModule } from './my-balance.module';

@Module({ providers: [{ provide: NotificationsService, useValue: {} }], exports: [NotificationsService] })
class NoNotifications {}

const money = (amount: string) => new Prisma.Decimal(amount);
const sum = (amount: string) => ({ _sum: { amount: money(amount) } });
const lot = (available: string, frozen = false) => ({ frozen, _sum: { available: money(available) } });
const noCredit = { available: '0.00', reserved: '0.00', hasHistory: false };
const noReferrals = { available: '0.00', reserved: '0.00', pending: '0.00', adjustmentDebt: '0.00' };
const dealer = { beneficiary: 'DEALER', userId: 7 };

function reward(id: number, paid = true) {
  const estimate = {
    id, status: { name: 'Ordered' }, rateT: '1000.00', priceT: '1500.00', totalPayable: '1605.00', taxRate: '0.07',
    order: { id, rate: '1000.00', saleSubtotal: '1500.00', status: { name: 'Pending' } },
    payments: paid ? [{ id, sequence: 1, type: 'MATERIAL', status: 'PAID', baseAmount: '1605.00' }] : [],
  };
  return { id, terms: { version: 1, mode: 'CUSTOM_PERCENT', percent: '20' }, order: { estimate } };
}

describe('GET /api/my-balance', () => {
  let app: INestApplication;
  const db = {
    $queryRaw: jest.fn(),
    companyProfitEnrollment: { findUnique: jest.fn() },
    companyProfitPayout: { groupBy: jest.fn() },
    companyProfitExpenseAllocation: { groupBy: jest.fn() },
    user: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), update: jest.fn() },
    referralProfile: { findUnique: jest.fn() },
    referralReward: { findMany: jest.fn() },
    referralPayout: { aggregate: jest.fn() },
    creditLot: { groupBy: jest.fn() },
    creditUse: { aggregate: jest.fn() },
    creditRefundRequest: { aggregate: jest.fn() },
  };
  const get = (role: string, id: number) => request(app.getHttpServer())
    .get('/api/my-balance?accountId=999&userId=999').set('x-role', role).set('x-id', String(id));

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [MyBalanceModule], providers: [{ provide: APP_GUARD, useClass: RolesGuard }],
    }).overrideModule(NotificationsModule).useModule(NoNotifications)
      .overrideProvider(PrismaService).useValue({ ...db, $transaction: (read: (tx: typeof db) => unknown) => read(db) })
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } }));
    app.useGlobalInterceptors(new ResponsePrivacyInterceptor());
    app.use((req: any, _res: unknown, next: () => void) => {
      if (req.headers['x-role']) req.user = { id: Number(req.headers['x-id']), role: { name: req.headers['x-role'] } };
      next();
    });
    await app.init();
  });
  afterAll(async () => { await app?.close(); });

  beforeEach(() => {
    jest.resetAllMocks();
    const hidden = new Map<number, boolean>();
    db.user.findUniqueOrThrow.mockImplementation(async ({ where }) => ({ hideBalanceInHeader: hidden.get(where.id) ?? false }));
    db.user.update.mockImplementation(async ({ where, data }) => {
      hidden.set(where.id, data.hideBalanceInHeader);
      return { hideBalanceInHeader: data.hideBalanceInHeader };
    });
    db.$queryRaw.mockImplementation(async query => Array.isArray(query) ? [{ total: 2 }] : []);
    db.companyProfitEnrollment.findUnique.mockResolvedValue({
      firstConfirmedPlan: { validatedAt: new Date(), yadrielUserId: 91, anthonyUserId: 92 },
    });
    db.companyProfitPayout.groupBy.mockResolvedValue([]);
    db.companyProfitExpenseAllocation.groupBy.mockResolvedValue([]);
    db.user.findUnique.mockImplementation(async ({ where: { id } }) => ({
      id, isActive: true, role: { name: [5, 92].includes(id) ? 'client' : 'dealer' },
      dealerMode: [9, 11].includes(id) ? 'EXTERNAL' : 'INTERNAL',
      parentDealerId: id === 10 ? 8 : [8, 11].includes(id) ? 7 : null,
      parentDealer: { parentDealerId: id === 10 ? 7 : null },
    }));
    db.creditLot.groupBy.mockResolvedValue([]);
    db.creditUse.aggregate.mockResolvedValue(sum('0'));
    db.creditRefundRequest.aggregate.mockResolvedValue(sum('0'));
    db.referralProfile.findUnique.mockResolvedValue(null);
    db.referralReward.findMany.mockResolvedValue([]);
    db.referralPayout.aggregate.mockResolvedValue(sum('0'));
  });

  it('returns only the signed-in account and freshly values unpaid referrals without writing or loading bank details', async () => {
    db.creditLot.groupBy.mockResolvedValue([lot('999', true), lot('42.59')]);
    db.creditUse.aggregate.mockResolvedValue(sum('2.75'));
    db.creditRefundRequest.aggregate.mockResolvedValue(sum('5.50'));
    db.referralProfile.findUnique.mockResolvedValue({ id: 17 });
    const reversed = reward(3);
    reversed.order.estimate.status.name = 'Canceled';
    db.referralReward.findMany.mockResolvedValue([reward(1), reward(2, false), reversed]);
    db.referralPayout.aggregate.mockResolvedValueOnce(sum('33.33'));
    const { body } = await get('client', 5).expect('Cache-Control', 'private, no-store').expect(200);
    expect(body).toEqual({
      visible: true, hidden: false, total: '142.59', earnings: null,
      credit: { available: '42.59', reserved: '8.25', hasHistory: true },
      referrals: { available: '66.67', reserved: '33.33', pending: '100.00', adjustmentDebt: '0.00' },
    });
    expect(db.creditLot.groupBy).toHaveBeenCalledWith({ by: ['frozen'], where: { accountId: 5 }, _sum: { available: true } });
    expect(db.creditUse.aggregate).toHaveBeenCalledWith({ where: { lot: { accountId: 5 }, status: 'RESERVED' }, _sum: { amount: true } });
    expect(db.creditRefundRequest.aggregate).toHaveBeenCalledWith({ where: { lot: { accountId: 5 },
      status: { in: ['PENDING', 'RESERVED', 'REVIEW'] } }, _sum: { amount: true } });
    expect(db.referralProfile.findUnique).toHaveBeenCalledWith({ where: { userId: 5 }, select: { id: true } });
    expect(db.referralReward.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { profileId: 17, id: { gt: 0 } } }));
    expect(db.referralPayout.aggregate).toHaveBeenCalledWith({
      where: { profileId: 17, status: { in: ['REQUESTED', 'PROCESSING'] } }, _sum: { amount: true },
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('includes every page and excludes paid withdrawals', async () => {
    db.referralProfile.findUnique.mockResolvedValue({ id: 17 });
    db.referralReward.findMany.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => reward(i + 1)))
      .mockResolvedValueOnce([reward(101)]);
    db.referralPayout.aggregate.mockResolvedValueOnce(sum('0')).mockResolvedValueOnce(sum('9999.99'));
    const { body } = await get('dealer', 9).expect(200);
    expect(body.total).toBe('100.01');
    expect(db.referralReward.findMany.mock.calls[1][0].where).toEqual({ profileId: 17, id: { gt: 100 } });
  });

  it.each([5, 9, 10, 11])('returns zero for a new client, external account or distributor (%i) without creating a profile', async id => {
    const { body } = await get(id === 5 ? 'client' : 'dealer', id).expect(200);
    expect(body).toEqual({ visible: true, hidden: false, total: '0.00', credit: noCredit, referrals: noReferrals, earnings: null });
    expect(db.referralReward.findMany).not.toHaveBeenCalled();
    expect(db.creditUse.aggregate).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.companyProfitPayout.groupBy).not.toHaveBeenCalled();
  });

  it.each([7, 8])('uses only personal internal dealer and subdealer shares (%i), net of expenses and payouts', async userId => {
    const account = { ...dealer, userId };
    db.$queryRaw.mockResolvedValueOnce([{ total: 2 }]).mockResolvedValueOnce([{ ...account, earned: money('51.99') }]);
    db.companyProfitPayout.groupBy.mockResolvedValue([{ ...account, ...sum('10') }]);
    db.companyProfitExpenseAllocation.groupBy.mockResolvedValue([{ ...account, ...sum('2.31') }]);
    db.referralProfile.findUnique.mockResolvedValue({ id: 17 });
    db.referralReward.findMany.mockResolvedValue([reward(1)]);
    const { body } = await get('dealer', userId).expect(200);
    expect(body.earnings).toEqual({ payable: '39.68', carryforward: '0.00' });
    expect(body.total).toBe('139.68');
    expect(db.companyProfitPayout.groupBy.mock.calls[0][0].where).toEqual(account);
    expect(db.companyProfitExpenseAllocation.groupBy.mock.calls[0][0].where).toEqual(account);
  });

  it('keeps carryforwards and referral debt separate from account credit', async () => {
    db.companyProfitPayout.groupBy.mockResolvedValue([{ ...dealer, ...sum('25') }]);
    db.referralProfile.findUnique.mockResolvedValue({ id: 17 });
    db.referralPayout.aggregate.mockResolvedValueOnce(sum('0')).mockResolvedValueOnce(sum('50'));
    db.creditLot.groupBy.mockResolvedValue([lot('42.59')]);
    const { body } = await get('dealer', 7).expect(200);
    expect(body.earnings).toEqual({ payable: '0.00', carryforward: '25.00' });
    expect(body.referrals).toEqual({ ...noReferrals, adjustmentDebt: '50.00' });
    expect(body.total).toBe('42.59');
  });

  it('preserves credit history and avoids evaluating referrals when the parent network is suspended', async () => {
    db.user.findUnique.mockImplementation(async ({ where: { id } }) => ({
      id, role: { name: 'dealer' }, dealerMode: 'EXTERNAL', isActive: true,
      parentDealerId: id === 11 ? 7 : null, networkSuspendedByAdmin: id === 7,
    }));
    db.creditLot.groupBy.mockResolvedValue([lot('12.34', true)]);
    const { body } = await get('dealer', 11).expect(200);
    expect(body).toEqual({ visible: true, hidden: false, total: '0.00', credit: { ...noCredit, hasHistory: true }, referrals: null, earnings: null });
    expect(db.referralProfile.findUnique).not.toHaveBeenCalled();
    expect(db.referralReward.findMany).not.toHaveBeenCalled();
    expect(db.referralPayout.aggregate).not.toHaveBeenCalled();
  });

  it.each(['admin', 'operator', 'client'])('restricts confirmed partners to personal accounts (%s)', async role => {
    const userId = role === 'client' ? 92 : 91;
    db.$queryRaw.mockResolvedValueOnce([{ total: 2 }]).mockResolvedValueOnce([
      { beneficiary: userId === 91 ? 'YADRIEL' : 'ANTHONY', userId, earned: money('33.17') },
    ]);
    const { body } = await get(role, userId).expect(200);
    expect(body).toEqual({ visible: true, hidden: false, total: '33.17', credit: role === 'client' ? noCredit : null,
      referrals: role === 'client' ? noReferrals : null, earnings: { payable: '33.17', carryforward: '0.00' } });
    expect(db.$queryRaw.mock.calls[1][0].values).not.toContain('IMPACT_PLUS');
    expect(db.companyProfitPayout.groupBy.mock.calls[0][0].where).toEqual({ userId });
  });

  it.each(['admin', 'operator'])('does not expose commercial details to other %s accounts', async role => {
    await get(role, 1).expect(200, { visible: false });
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.creditLot.groupBy).not.toHaveBeenCalled();
    expect(db.referralProfile.findUnique).not.toHaveBeenCalled();
  });

  it('rejects technicians and requests without a session role', async () => {
    await get('technician', 1).expect(403);
    await request(app.getHttpServer()).get('/api/my-balance').expect(403);
    expect(db.creditLot.groupBy).not.toHaveBeenCalled();
  });

  const save = (role: string, id: number, body: object) => request(app.getHttpServer())
    .patch('/api/my-balance/visibility?userId=999').set('x-role', role).set('x-id', String(id)).send(body);

  it.each([['dealer', 9], ['client', 5], ['admin', 91], ['operator', 92]] as const)(
    'persists only the authenticated %s header preference without affecting the amount or access', async (role, id) => {
      db.creditLot.groupBy.mockResolvedValue([lot('42.59')]);
      const before = (await get(role, id).expect(200)).body;
      expect(before.hidden).toBe(false);
      await save(role, id, { hidden: true }).expect('Cache-Control', 'private, no-store').expect(200, { hidden: true });
      expect(db.user.update).toHaveBeenCalledWith({
        where: { id, isActive: true, deletedAt: null }, data: { hideBalanceInHeader: true }, select: { hideBalanceInHeader: true },
      });
      await get(role, id).expect(200, { ...before, hidden: true });
      expect((await get('dealer', 11).expect(200)).body.hidden).toBe(false);
      await save(role, id, { hidden: false }).expect(200, { hidden: false });
      await get(role, id).expect(200, before);
    });

  it('rejects non-boolean preferences, other fields and accounts without personal balance access', async () => {
    for (const body of [{}, { hidden: 'false' }, { hidden: 1 }, { hidden: null }, { hidden: true, userId: 5 }])
      await save('dealer', 7, body).expect(400);
    for (const role of ['admin', 'operator', 'technician', ''])
      await save(role, 1, { hidden: true }).expect(403);
    expect(db.user.update).not.toHaveBeenCalled();
  });
});
