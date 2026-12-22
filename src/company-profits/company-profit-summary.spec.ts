import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import * as request from 'supertest';
import { RolesGuard } from '@/auth/guards/roles/roles.guard';
import { ResponsePrivacyInterceptor } from '@/common/response-privacy.interceptor';
import {
  CompanyProfitsController, CompanyProfitsService, personalEarningsBalance, personalEarningsHistory, userEarningsBalances,
} from './company-profits.module';
import { CompanyProfitPlanController, CompanyProfitPlanService } from './company-profit-plans';

describe('Earnings in User Balances', () => {
  const money = (n: string) => new Prisma.Decimal(n);
  const internal = { id: 7, role: { name: 'dealer' as const }, dealerMode: 'INTERNAL' as const,
    parentDealerId: null, parentDealer: null };
  const subdealer = { ...internal, id: 8, parentDealerId: 7, parentDealer: { parentDealerId: null } };
  const partner = { ...internal, id: 91, role: { name: 'admin' as const }, dealerMode: null };
  const excluded = [
    { ...internal, id: 9, dealerMode: 'EXTERNAL' as const },
    { ...subdealer, id: 10, parentDealer: { parentDealerId: 6 } },
    { ...subdealer, id: 11, dealerMode: 'EXTERNAL' as const },
    { ...partner, id: 12 }, { ...partner, id: 13, role: { name: 'operator' as const } },
    { ...partner, id: 14, role: { name: 'client' as const } },
    { ...partner, id: 15, role: { name: 'technician' as const } },
  ];
  const users = [internal, subdealer, partner, { ...partner, id: 92, role: { name: 'client' as const } }, ...excluded];
  const earned = [
    { userId: 7, beneficiary: 'DEALER', earned: money('100.10') },
    { userId: 7, beneficiary: 'DEALER', earned: money('20.20') },
    { userId: 7, beneficiary: 'YADRIEL', earned: money('700') },
    { userId: 9, beneficiary: 'DEALER', earned: money('900') },
    { userId: 91, beneficiary: 'YADRIEL', earned: money('80') },
    { userId: 91, beneficiary: 'DEALER', earned: money('21.17') },
    { userId: null, beneficiary: 'IMPACT_PLUS', earned: money('1000') },
  ];
  const expenses = [
    { userId: 7, beneficiary: 'DEALER', _sum: { amount: money('0.01') } },
    { userId: 91, beneficiary: 'YADRIEL', _sum: { amount: money('95.15') } },
  ];
  const paid = [
    { userId: 7, beneficiary: 'DEALER', _sum: { amount: money('100') } },
    { userId: 8, beneficiary: 'DEALER', _sum: { amount: money('0.30') } },
  ];
  function fixture() {
    return {
      companyProfitEnrollment: { findUnique: jest.fn().mockResolvedValue({
        firstConfirmedPlan: { validatedAt: new Date(), yadrielUserId: 91, anthonyUserId: 92 },
      }) },
      $queryRaw: jest.fn().mockImplementation(async q => Array.isArray(q) ? [{ total: 2 }] : earned),
      companyProfitPayout: { groupBy: jest.fn().mockResolvedValue(paid) },
      companyProfitExpenseAllocation: { groupBy: jest.fn().mockResolvedValue(expenses) },
    };
  }

  it('matches personal eligibility and amounts for all roles using a single grouped ledger read', async () => {
    const db = fixture();
    const results = await userEarningsBalances(db as never, users);
    expect(db.companyProfitEnrollment.findUnique).toHaveBeenCalledTimes(1);
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    expect(db.companyProfitPayout.groupBy).toHaveBeenCalledTimes(1);
    expect(db.companyProfitExpenseAllocation.groupBy).toHaveBeenCalledTimes(1);
    expect(results).toEqual(new Map([
      [7, { payable: '20.29', carryforward: '0.00' }],
      [8, { payable: '0.00', carryforward: '0.30' }],
      [91, { payable: '21.17', carryforward: '15.15' }],
      [92, { payable: '0.00', carryforward: '0.00' }],
    ]));
    for (const user of users) {
      const own = (row: { userId: number | null; beneficiary: string }) => row.userId === user.id &&
        (user.role.name !== 'dealer' || row.beneficiary === 'DEALER');
      const personal = {
        ...fixture(), user: { findUnique: async () => user },
        $queryRaw: async q => Array.isArray(q) ? [{ total: 2 }] : earned.filter(own),
        companyProfitPayout: { groupBy: async () => paid.filter(own) },
        companyProfitExpenseAllocation: { groupBy: async () => expenses.filter(own) },
      };
      expect(results.get(user.id) ?? null).toEqual(await personalEarningsBalance(personal as never, user));
    }
  });

  it('skips the ledger for unauthorized roles and distinguishes missing tables from failures', async () => {
    const db = fixture();
    expect(await userEarningsBalances(db as never, excluded)).toEqual(new Map());
    expect(db.$queryRaw).not.toHaveBeenCalled();
    db.$queryRaw.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('missing table', {
      code: 'P2021', clientVersion: 'test', meta: { table: 'company_profit_captures' },
    }));
    expect(await userEarningsBalances(db as never, users)).toEqual(new Map());
    db.$queryRaw.mockRejectedValueOnce(new Error('connection failed'));
    await expect(userEarningsBalances(db as never, users)).rejects.toThrow('connection failed');
  });

  it('returns only the requested dealer shares, even when the entry also includes a partner and another dealer', async () => {
    const entry = { id: 1, kind: 'PAYMENT', dealer: money('22.14'), subdealer: money('10.32'), yadriel: money('100'),
      capture: { estimateId: 48, order: { dealerUserId: 7, subdealerUserId: 8, yadrielUserId: 91,
        estimate: { number: '1234', order: { number: '1007' } } } } };
    const db = {
      companyProfitEntry: { findMany: jest.fn().mockResolvedValue([entry]) },
      companyProfitPayout: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const result = await personalEarningsHistory(db as never, subdealer, 2);
    expect(result.entries).toEqual([expect.objectContaining({ amount: '10.32', beneficiary: 'DEALER', orderNumber: '1007' })]);
    expect(result.entries[0]).not.toHaveProperty('capture');
    expect(db.companyProfitEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      skip: 40, where: { capture: { order: { OR: [{ dealerUserId: 8 }, { subdealerUserId: 8 }] } } },
    }));
    expect(db.companyProfitPayout.findMany).toHaveBeenCalledWith(expect.objectContaining({
      skip: 40, where: { userId: 8, beneficiary: 'DEALER' },
    }));
  });
});

describe('Company profit statement totals', () => {
  let app: INestApplication;
  const query = jest.fn();
  const plans = jest.fn();
  const initialRules = { materialImpactBps: 5000, materialAuthenticBps: 5000, authenticYadrielBps: 5000,
    authenticAnthonyBps: 5000, installationImpactBps: 10000 };
  const emptyHistory = () => ({ findMany: jest.fn(async () => []) });
  const payouts = { ...emptyHistory(), groupBy: jest.fn() };
  const allocations = { ...emptyHistory(), groupBy: jest.fn() };
  const dealer = { beneficiary: 'DEALER', userId: 7 };
  const partner = { beneficiary: 'YADRIEL', userId: 91 };
  const decimal = (amount: string) => new Prisma.Decimal(amount);
  const get = (path: string, role = 'admin', id = 1) => request(app.getHttpServer())
    .get('/company-profits/' + path).set('x-role', role).set('x-id', String(id));

  beforeAll(async () => {
    const db: any = {
      $transaction: (work: (tx: any) => unknown) => work(db),
      $queryRaw: query,
      companyProfitEnrollment: { findUnique: async ({ select }) => select ? {
        firstConfirmedPlan: { validatedAt: new Date(), yadrielUserId: 91, anthonyUserId: 92 },
      } : { firstConfirmedPlanId: null } },
      user: { ...emptyHistory(), findUnique: async ({ where: { id } }) => ({
        id, role: { name: 'dealer' }, dealerMode: id === 9 ? 'EXTERNAL' : 'INTERNAL',
        parentDealerId: [8, 10].includes(id) ? 7 : null, parentDealer: { parentDealerId: id === 10 ? 6 : null },
      }) },
      companyProfitPlan: { findMany: plans, findFirst: async () => null },
      companyProfitPlanDraft: emptyHistory(), companyProfitCapture: emptyHistory(), companyProfitEntry: emptyHistory(),
      companyProfitExpense: emptyHistory(), companyProfitPayout: payouts, companyProfitExpenseAllocation: allocations,
    };
    const module = await Test.createTestingModule({
      controllers: [CompanyProfitsController, CompanyProfitPlanController],
      providers: [
        { provide: CompanyProfitsService, useValue: new CompanyProfitsService(db) },
        { provide: CompanyProfitPlanService, useValue: new CompanyProfitPlanService(db) },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalInterceptors(new ResponsePrivacyInterceptor());
    app.use((req: any, _res: unknown, next: () => void) => {
      req.user = { id: Number(req.headers['x-id']), role: { name: req.headers['x-role'] } };
      next();
    });
    await app.init();
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(() => {
    plans.mockReset().mockResolvedValue([]);
    query.mockReset().mockImplementation(async sql => Array.isArray(sql) ? [{ total: 2 }] : []);
    payouts.groupBy.mockReset().mockResolvedValue([]);
    allocations.groupBy.mockReset().mockResolvedValue([]);
  });

  it('returns initial terms for setup and shows each published version independently to admins only', async () => {
    const editor = await get('plans/editor').expect(200);
    expect(editor.body.initialRules).toEqual(initialRules);
    plans.mockResolvedValue([
      { version: 3, materialImpactBps: 6201, authenticYadrielBps: 0, installationImpactBps: 10000 },
      { version: 2, materialImpactBps: 0, authenticYadrielBps: 10000, installationImpactBps: 10000 },
    ]);
    const { body } = await get('admin').expect(200);
    expect(body.plans.map(plan => plan.displayRules)).toEqual([
      { ...initialRules, materialImpactBps: 6201, materialAuthenticBps: 3799, authenticYadrielBps: 0, authenticAnthonyBps: 10000 },
      { ...initialRules, materialImpactBps: 0, materialAuthenticBps: 10000, authenticYadrielBps: 10000, authenticAnthonyBps: 0 },
    ]);
    for (const role of ['operator', 'dealer', 'client', 'technician']) {
      await get('plans/editor', role).expect(403);
      await get('admin', role).expect(403);
    }
    expect((await get('me', 'dealer', 7).expect(200)).body).not.toHaveProperty('plans');
  });

  it('restores the original fixed percentages only when reading a pre-editor ledger', async () => {
    plans.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('missing column', {
      code: 'P2022', clientVersion: 'test', meta: { column: 'materialImpactBps' },
    })).mockResolvedValueOnce([{ version: 1 }]);
    const { body } = await get('admin').expect(200);
    expect(body.plans).toMatchObject([{ version: 1, displayRules: initialRules }]);
  });

  it('sums full per-account balances even on an empty history page, without offsetting another account', async () => {
    query.mockResolvedValueOnce([{ total: 2 }]).mockResolvedValueOnce([
      { ...dealer, earned: decimal('100.10') }, { ...dealer, earned: decimal('20.20') },
    ]);
    payouts.groupBy.mockResolvedValue([{ ...dealer, _sum: { amount: decimal('20') } }]);
    allocations.groupBy.mockResolvedValue([{ ...partner, _sum: { amount: decimal('30') } }]);
    const { body } = await get('admin?page=2').expect(200);
    expect(body.entries).toEqual([]);
    expect(body.summary).toEqual({
      earned: '120.30', expenses: '30.00', paid: '20.00', payable: '100.30', carryforward: '30.00',
    });
    expect(payouts.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 40 }));
  });

  it.each([7, 8])('scopes the ledger of an internal dealer or subdealer (%i) to that ID', async id => {
    query.mockResolvedValueOnce([{ total: 2 }]).mockResolvedValueOnce([{ ...dealer, userId: id, earned: decimal('12.34') }]);
    const { body } = await get('me?page=2', 'dealer', id).expect(200);
    expect(body.summary.payable).toBe('12.34');
    expect(query.mock.calls[1][0].values).toEqual(['DEALER', id, 'DEALER', id]);
    for (const source of [payouts, allocations]) expect(source.groupBy)
      .toHaveBeenCalledWith(expect.objectContaining({ where: { ...dealer, userId: id } }));
    await get('admin', 'dealer', id).expect(403);
  });

  it('restricts admin account history to its beneficiary and keeps personal partner totals private', async () => {
    allocations.groupBy.mockResolvedValue([{ ...partner, _sum: { amount: decimal('7.01') } }]);
    const { body } = await get('admin/payouts?beneficiary=YADRIEL&userId=91').expect(200);
    expect(body.summary.carryforward).toBe('7.01');
    expect(query.mock.calls[1][0].values).toEqual(['YADRIEL', 91]);
    expect(allocations.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: partner }));
    const personal = await get('me', 'operator', 91).expect(200);
    expect(personal.body.summary).toEqual(body.summary);
    expect(allocations.groupBy).toHaveBeenLastCalledWith(expect.objectContaining({ where: { userId: 91 } }));
    await get('admin/payouts?beneficiary=YADRIEL&userId=91', 'operator', 91).expect(403);
  });

  it('denies external dealers, distributors and unassigned accounts before reading the ledger', async () => {
    for (const id of [9, 10]) await get('me', 'dealer', id).expect(403);
    for (const role of ['operator', 'client', 'technician', 'admin']) await get('me', role).expect(403);
    expect(query).not.toHaveBeenCalled();
  });

  it('distinguishes a legacy ledger without expenses from an unavailable ledger', async () => {
    query.mockResolvedValueOnce([{ total: 0 }]);
    const legacy = await get('me', 'dealer', 7).expect(200);
    expect(legacy.body.summary.expenses).toBe('0.00');
    expect(allocations.groupBy).not.toHaveBeenCalled();
    query.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('missing table', {
      code: 'P2021', clientVersion: 'test', meta: { table: 'company_profit_captures' },
    }));
    const missing = await get('me', 'dealer', 7).expect(200);
    expect(missing.body).toMatchObject({ schemaPending: true, summary: null });
  });
});
