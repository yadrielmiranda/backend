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

const decimal = (n: string) => new Prisma.Decimal(n);
const sum = (n: string) => ({ _sum: { amount: decimal(n) } });
const createdAt = new Date('2026-09-15T12:00:00Z');
const privateValue = 'never-return-this';
const zero = { credit: '0.00', referrals: '0.00', earnings: '0.00', payable: '0.00', total: '0.00' };
const example = { credit: '42.59', referrals: '100.00', earnings: '0.00', payable: '100.00', total: '142.59' };
const user = (id: number, role = 'client', dealerMode?: string, parentDealerId?: number, grandparent?: number) => ({
  id, username: 'user' + id, firstName: 'Test', lastName: 'User', companyName: null, isActive: true, deletedAt: null,
  role: { name: role }, dealerMode, parentDealerId, parentDealer: { parentDealerId: grandparent }, email: privateValue,
});
const users = [
  { ...user(5), username: 'yc.impact', firstName: 'José', lastName: 'Pérez', companyName: 'Ocean View' },
  user(7, 'dealer', 'INTERNAL'), user(8, 'dealer', 'INTERNAL', 7), user(9, 'dealer', 'EXTERNAL'),
  user(10, 'dealer', 'INTERNAL', 8, 7), user(11, 'dealer', 'EXTERNAL', 9),
  user(91, 'admin'), user(92, 'operator'), user(93, 'technician'), { ...user(94), deletedAt: createdAt },
];
const profile = { id: 17, userId: 5 };
function reward(id: number, paid: boolean) {
  const estimate = {
    id, status: { name: 'Ordered' }, rateT: '1000.00', priceT: '1500.00', totalPayable: '1605.00', taxRate: '0.07',
    order: { id, rate: '1000.00', saleSubtotal: '1500.00', status: { name: 'Pending' } },
    payments: paid ? [{ id, sequence: 1, type: 'MATERIAL', status: 'PAID', baseAmount: '1605.00' }] : [],
  };
  return { id, createdAt, profileId: 17, terms: { version: 1, mode: 'CUSTOM_PERCENT', percent: '20' },
    order: { estimate, number: 'ORD-' + id } };
}
const lot = {
  id: 'original', accountId: 5, amount: decimal('50.84'), available: decimal('42.59'), createdAt, updatedAt: createdAt,
  estimate: { number: '191229', order: { number: 'ORD-1032' } }, receiptId: privateValue, uses: [], refunds: [],
};

function fixture() {
  const allowed = ({ where }) => users.filter(u => where.id?.in ? where.id.in.includes(u.id) :
    where.role.name.in.includes(u.role.name) && u.deletedAt === where.deletedAt && (!where.id || u.id === where.id));
  const dealer = { userId: 7, beneficiary: 'DEALER' };
  const payouts = [{ ...dealer, ...sum('10') }, { ...dealer, userId: 8, ...sum('23.50') }];
  const write = jest.fn(() => { throw new Error('Unexpected write'); });
  return {
    write,
    user: { findMany: jest.fn(allowed), findFirst: jest.fn(args => allowed(args)[0]),
      findUniqueOrThrow: jest.fn(() => ({ hideBalanceInHeader: true })),
      findUnique: jest.fn(({ where }) => users.find(u => u.id === where.id)) },
    creditLot: {
      groupBy: jest.fn(({ where }) => {
        if (typeof where.accountId === 'number') return where.accountId === 5 ? [
          { frozen: false, _sum: { available: lot.available } }, { frozen: true, _sum: { available: decimal('999') } },
        ] : [];
        return where.accountId.in.filter(id => id === 5 || id >= 100).map(accountId => ({
          accountId, _sum: { available: accountId === 5 ? lot.available : decimal('1.00') },
        }));
      }),
      findMany: jest.fn(({ where }) => where.accountId === 5 ? [
        { ...lot, uses: [{ ...lot, status: 'RESERVED', id: 'use', amount: decimal('2.75'), restorations: [] }],
          refunds: [{ ...lot, status: 'PENDING', id: 'refund', amount: decimal('5.50') }] },
        { ...lot, id: 'frozen', frozen: true, available: decimal('999') },
      ] : []),
    },
    creditUse: { aggregate: async () => sum('2.75') }, creditRefundRequest: { aggregate: async () => sum('5.50') },
    referralProfile: { upsert: write, findMany: ({ where }) => where.userId.in.includes(5) ? [profile] : [],
      findUnique: ({ where }) => where.userId === 5 ? profile : null },
    referralReward: { update: write, findMany: async () => [reward(1, true), reward(2, false)] },
    referralPayout: {
      aggregate: ({ where }) => sum(where.status === 'PAID' ? '0' : '33.33'),
      groupBy: async () => [{ profileId: 17, status: 'PROCESSING', ...sum('33.33') }],
      findMany: jest.fn(async () => [{ id: 2, amount: decimal('33.33'), status: 'PROCESSING', createdAt, bankName: privateValue }]),
    },
    referralBankAccount: { findUnique: write },
    companyProfitEnrollment: { findUnique: async () => ({
      firstConfirmedPlan: { validatedAt: createdAt, yadrielUserId: 91, anthonyUserId: 92 },
    }) },
    $queryRaw: jest.fn(async q => {
      if (Array.isArray(q)) return [{ total: 2 }];
      const owner = q.values.find(value => typeof value === 'number');
      return owner && owner !== dealer.userId ? [] : [{ ...dealer, earned: decimal('51.99') }];
    }),
    companyProfitEntry: { findMany: jest.fn(async ({ where }) => where.capture.order.OR.some(row => row.dealerUserId === 7) ? [{
      id: 1, createdAt, kind: 'CAPTURE', dealer: decimal('51.99'), subdealer: decimal('500'),
      evidence: { reason: 'DEALER_SERVICES_REVIEW', secret: privateValue },
      capture: { effectiveAt: createdAt, estimateId: 13, order: { dealerUserId: 7, subdealerUserId: 13, estimate: lot.estimate } },
    }] : []) },
    companyProfitPayout: { create: write, findMany: jest.fn(async () => []),
      groupBy: ({ where }) => payouts.filter(row => !where.userId || row.userId === where.userId) },
    companyProfitExpenseAllocation: {
      groupBy: ({ where }) => where.userId && where.userId !== 7 ? [] : [{ ...dealer, ...sum('2.31') }],
      findMany: async () => [],
    },
  };
}

describe('Admin User Balances', () => {
  let app: INestApplication;
  let db: ReturnType<typeof fixture>;
  const get = (path = '', role = 'admin', id = 91) => request(app.getHttpServer())
    .get('/api/user-balances' + path).set('x-role', role).set('x-id', String(id));
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [MyBalanceModule], providers: [{ provide: APP_GUARD, useClass: RolesGuard }],
    }).overrideModule(NotificationsModule).useModule(NoNotifications)
      .overrideProvider(PrismaService).useValue({ $transaction: read => read(db) }).compile();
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
  beforeEach(() => { db = fixture(); });
  afterEach(() => { expect(db.write).not.toHaveBeenCalled(); });
  afterAll(async () => { await app.close(); });

  it.each(['operator', 'client', 'dealer', 'technician', ''])('denies %s before querying any account', async role => {
    for (const path of ['', '/5']) await get(path + '?role=ADMIN', role, 5).expect(403);
    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(db.user.findFirst).not.toHaveBeenCalled();
  });

  it('matches My Balance, separates store credit from payouts, and returns only safe history details', async () => {
    const { body: mine } = await request(app.getHttpServer()).get('/api/my-balance?userId=7')
      .set('x-role', 'client').set('x-id', '5').expect(200);
    const list = await get('?positive=true').expect('Cache-Control', 'private, no-store').expect(200);
    expect(list.body.users.map(u => u.id)).toEqual([5, 7]);
    expect(list.body.totals).toEqual({ ...example, earnings: '39.68', payable: '139.68', total: '182.27' });
    expect(list.body.users[0].amounts).toEqual(example);
    expect(db.creditLot.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ frozen: false }) }));
    expect(db.creditLot.findMany).not.toHaveBeenCalled();
    expect(db.referralPayout.findMany).not.toHaveBeenCalled();
    expect(db.companyProfitEntry.findMany).not.toHaveBeenCalled();
    const detail = await get('/5?userId=7').expect('Cache-Control', 'private, no-store').expect(200);
    expect(detail.body).toMatchObject({
      user: { id: 5 }, amounts: example, credit: { available: '42.59', reserved: '8.25' },
      referrals: { available: '66.67', reserved: '33.33', pending: '100.00' }, earningsHistory: null,
      referralHistory: { payouts: [{ amount: '33.33', status: 'PROCESSING' }], rewards: [{ orderNumber: 'ORD-1' }, { orderNumber: 'ORD-2' }] },
    });
    expect(detail.body.amounts.total).toBe(mine.total);
    expect(mine.hidden).toBe(true);
    expect(list.text + detail.text).not.toMatch(/hideBalanceInHeader|"hidden"/);
    expect(detail.body.referrals).toEqual(mine.referrals);
    expect(detail.body.creditEntries).toContainEqual(expect.objectContaining({ kind: 'TRANSFER', orderNumber: 'ORD-1032' }));
    expect(list.text + detail.text).not.toMatch(/never-return-this|bankName|receiptId|saleSubtotal|rateT|paymentPlan|password/);
    expect(db.creditLot.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { accountId: 5 } }));
  });

  it('keeps carryforward out of the total and scopes history to the selected internal dealer', async () => {
    const { body } = await get('/7').expect(200);
    expect(body.amounts.earnings).toBe('39.68');
    expect(body.earningsHistory.entries).toMatchObject([
      { amount: '51.99', beneficiary: 'DEALER', servicesUnderReview: true, orderNumber: 'ORD-1032' },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/never-return-this|evidence|subdealerUserId/);
    expect(db.companyProfitPayout.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: 7, beneficiary: 'DEALER' },
    }));
    const { body: sub } = await get('/8').expect(200);
    expect(sub).toMatchObject({ amounts: zero, earnings: { carryforward: '23.50' } });
    expect((await get('/9').expect(200)).body.earningsHistory).toBeNull();
  });

  it('searches accent-insensitive names, usernames and company names and preserves zero balances', async () => {
    for (const q of ['Perez JOSE', 'yc.IMP', 'Ocean View']) {
      const { body } = await get().query({ q }).expect(200);
      expect(body).toMatchObject({ count: 1, users: [{ id: 5 }], totals: example });
    }
    expect((await get('?q=missing').expect(200)).body).toMatchObject({ count: 0, users: [], totals: zero });
    expect((await get('?q=user9&role=DEALER_EXTERNAL').expect(200)).body.users[0].amounts).toEqual(zero);
  });

  it.each([
    ['CLIENT', 5], ['DEALER_INTERNAL', 7], ['SUBDEALER_INTERNAL', 8], ['DEALER_EXTERNAL', 9],
    ['DISTRIBUTOR', 10], ['SUBDEALER_EXTERNAL', 11], ['ADMIN', 91], ['OPERATOR', 92],
  ])('filters %s without mixing hierarchy levels', async (role, id) => {
    expect((await get('?role=' + role).expect(200)).body).toMatchObject({ count: 1, users: [{ id, role }] });
  });

  it('computes totals for every filtered page and keeps the individual history paginated', async () => {
    db.user.findMany.mockReturnValueOnce(Array.from({ length: 26 }, (_, i) => user(i + 100)));
    const { body } = await get('?positive=true&page=2').expect(200);
    expect(body).toMatchObject({ count: 26, pages: 2, page: 2, users: [{ id: 125 }], totals: { credit: '26.00', total: '26.00' } });
    db.creditLot.findMany.mockReturnValueOnce(Array.from({ length: 41 }, (_, i) => ({ ...lot, id: 'lot-' + i })));
    const detail = await get('/5?page=2').expect(200);
    expect(detail.body.creditEntries).toHaveLength(1);
    expect(detail.body.amounts).toEqual(example);
    expect(db.referralPayout.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 40, where: { profileId: 17 } }));
  });

  it('rejects invalid input and excludes technicians and deleted users', async () => {
    for (const suffix of ['?role=INVALID', '?positive=yes', '?q=a&q=b', '?page=0', '/5?page=-1', '/5?page=1&page=2', '/0', '/x']) {
      await get(suffix).expect(400);
    }
    expect(db.user.findMany).not.toHaveBeenCalled();
    for (const id of [93, 94, 999]) await get('/' + id).expect(404);
    expect(db.creditLot.findMany).not.toHaveBeenCalled();
  });
});
