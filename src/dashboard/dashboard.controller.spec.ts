import type { INestApplication } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import * as request from 'supertest';
import { RolesGuard } from '@/auth/guards/roles/roles.guard';
import { ResponsePrivacyInterceptor } from '@/common/response-privacy.interceptor';
import { PrismaService } from '@/prisma/prisma.service';
import { DashboardController } from './dashboard.controller';

describe('GET /dashboard/summary', () => {
  const statuses = [' Active ', 'signed', 'APPROVED', 'Ordered', 'Expired', 'Canceled']
    .map((name, id) => ({ id, name }));
  const db = {
    $transaction: (read: (client: unknown) => unknown) => read(db),
    user: { findMany: jest.fn(async ({ where }) => {
      const parent = where.parentDealerId;
      if (parent === 1) return [{ id: 2 }];
      if (parent === 2 || parent.in?.includes(2)) return [{ id: 3 }];
      return [];
    }) },
    estimateStatus: { findMany: async () => statuses },
    estimate: {
      count: jest.fn().mockResolvedValue(1),
      aggregate: jest.fn().mockResolvedValue({ _sum: { customerTotalPayable: new Prisma.Decimal('1200.10') } }),
    },
    order: {
      count: jest.fn().mockResolvedValue(2),
      findMany: jest.fn().mockResolvedValue([
        { poNumber: null, status: { name: 'Pending' } },
        { poNumber: ' \t ', status: { name: 'In factory' } },
        { poNumber: null, status: { name: ' DELIVERED ' } },
        { poNumber: 'PO-1', status: { name: 'In factory' } },
      ]),
    },
  };
  let app: INestApplication;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [DashboardController],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_INTERCEPTOR, useClass: ResponsePrivacyInterceptor },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.use((req, _res, next) => {
      req.user = { id: Number(req.headers.actor), role: { name: req.headers.role } };
      next();
    });
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => { jest.clearAllMocks(); });
  const get = (role: string, id = 1) =>
    request(app.getHttpServer()).get('/dashboard/summary').set({ role, actor: String(id) });

  it.each(['admin', 'operator'])('keeps factory counts private and sums each eligible estimate once for %s', async role => {
    await get(role).expect(200).expect('Cache-Control', 'private, no-store').expect({
      activeEstimatesCount: 1, ordersCount: 4, pendingPoCount: 2, estimatesValue: '1200.10',
    });
    expect(db.estimate.count).toHaveBeenCalledWith({ where: { statusId: { in: [0] } } });
    expect(db.estimate.aggregate).toHaveBeenCalledWith({
      where: { OR: [{ statusId: { in: [0, 1, 2, 3] } }, { order: { isNot: null } }] },
      _sum: { customerTotalPayable: true },
    });
    expect(db.user.findMany).not.toHaveBeenCalled();
  });

  it.each([[1, [1, 2, 3]], [2, [2, 3]], [3, [3]]] as const)(
    'scopes counts and value to the network below account %i', async (id, ids) => {
      await get('dealer', id).expect(200).expect({ activeEstimatesCount: 1, ordersCount: 2, estimatesValue: '1200.10' });
      for (const method of [db.estimate.count, db.estimate.aggregate]) {
        expect(method.mock.calls[0][0].where.idUser).toEqual({ in: ids });
      }
      expect(db.order.count).toHaveBeenCalledWith({ where: { userId: { in: ids } } });
      expect(db.order.findMany).not.toHaveBeenCalled();
    },
  );

  it('never queries private money or factory POs for a direct client', async () => {
    await get('client', 9).expect(200).expect({ activeEstimatesCount: 1, ordersCount: 2 });
    expect(db.estimate.count.mock.calls[0][0].where.idUser).toEqual({ in: [9] });
    expect(db.order.count).toHaveBeenCalledWith({ where: { userId: { in: [9] } } });
    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(db.order.findMany).not.toHaveBeenCalled();
    expect(db.estimate.aggregate).not.toHaveBeenCalled();
  });

  it('distinguishes an empty result from a failed read', async () => {
    db.estimate.aggregate.mockResolvedValueOnce({ _sum: { customerTotalPayable: null } });
    expect((await get('dealer').expect(200)).body.estimatesValue).toBe('0.00');
    db.estimate.aggregate.mockRejectedValueOnce(new Error('read failed'));
    await get('dealer').expect(500);
  });
  it.each(['technician', 'unknown'])('denies %s before reading any data', async role => {
    await get(role).expect(403);
    expect(db.estimate.count).not.toHaveBeenCalled();
  });
});
