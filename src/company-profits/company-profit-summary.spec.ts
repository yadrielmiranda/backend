import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import * as request from 'supertest';
import { RolesGuard } from '@/auth/guards/roles/roles.guard';
import { ResponsePrivacyInterceptor } from '@/common/response-privacy.interceptor';
import { CompanyProfitsController, CompanyProfitsService } from './company-profits.module';

describe('Company profit statement totals', () => {
  let app: INestApplication;
  const query = jest.fn();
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
      } : null },
      user: { findUnique: async ({ where: { id } }) => ({
        id, role: { name: 'dealer' }, dealerMode: id === 9 ? 'EXTERNAL' : 'INTERNAL',
        parentDealerId: [8, 10].includes(id) ? 7 : null, parentDealer: { parentDealerId: id === 10 ? 6 : null },
      }) },
      companyProfitPlan: emptyHistory(), companyProfitCapture: emptyHistory(), companyProfitEntry: emptyHistory(),
      companyProfitExpense: emptyHistory(), companyProfitPayout: payouts, companyProfitExpenseAllocation: allocations,
    };
    const module = await Test.createTestingModule({
      controllers: [CompanyProfitsController],
      providers: [
        { provide: CompanyProfitsService, useValue: new CompanyProfitsService(db) },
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
    query.mockReset().mockImplementation(async sql => Array.isArray(sql) ? [{ total: 2 }] : []);
    payouts.groupBy.mockReset().mockResolvedValue([]);
    allocations.groupBy.mockReset().mockResolvedValue([]);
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
