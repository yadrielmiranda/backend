import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';
import * as request from 'supertest';
import { RolesGuard } from '@/auth/guards/roles/roles.guard';
import { PrismaService } from '@/prisma/prisma.service';
import { GlobalParametersController } from './global-parameters.controller';
import { GlobalParametersService } from './global-parameters.service';

describe('GlobalParametersController', () => {
  let controller: GlobalParametersController;
  let service: any;

  beforeEach(() => {
    service = { findAll: jest.fn().mockResolvedValue([]) };
    controller = new GlobalParametersController(service);
  });

  it('allows admins to read the internal threshold', async () => {
    await controller.findAll({ user: { id: 1, role: { name: 'admin' } } } as unknown as Request);
    expect(service.findAll).toHaveBeenCalledWith(true);
  });

  it.each(['client', 'dealer', 'operator', 'technician', undefined])(
    'keeps the threshold private for %s', async (role) => {
      await controller.findAll({ user: { id: 2, role: role ? { name: role } : undefined } } as unknown as Request);
      expect(service.findAll).toHaveBeenCalledWith(false);
    },
  );
});

describe('Global percentage settings', () => {
  let app: INestApplication;
  const storage = {
    findMany: jest.fn(async () => [
      { key: 'SALES_TAX', value: new Prisma.Decimal('0.07') },
      { key: 'CARD_SURCHARGE_PERCENT', value: new Prisma.Decimal('0') },
      { key: 'ESTIMATE_VALID_DAYS', value: new Prisma.Decimal('30') },
    ]),
    findUnique: jest.fn(async ({ where }) => where),
    update: jest.fn(async ({ where, data }) => ({ ...where, ...data })),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [GlobalParametersController],
      providers: [GlobalParametersService, { provide: PrismaService, useValue: { globalParameter: storage } }],
    }).compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { id: 1, role: { name: req.headers['x-test-role'] } };
      next();
    });
    app.useGlobalGuards(new RolesGuard(new Reflector()));
    app.useGlobalPipes(new ValidationPipe({
      transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true },
    }));
    await app.init();
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => jest.clearAllMocks());

  const patch = (key: string, role = 'admin') =>
    request(app.getHttpServer()).patch('/global-parameters/' + key).set('x-test-role', role);

  it('adds display percentages only to admin rate fields, preserving raw fractions', async () => {
    const get = (role: string) => request(app.getHttpServer()).get('/global-parameters').set('x-test-role', role);
    const admin = await get('admin').expect(200);
    expect(admin.body).toEqual([
      { key: 'SALES_TAX', value: '0.07', percent: '7.00' },
      { key: 'CARD_SURCHARGE_PERCENT', value: '0', percent: '0.00' },
      { key: 'ESTIMATE_VALID_DAYS', value: '30' },
    ]);
    const dealer = await get('dealer').expect(200);
    expect(dealer.body[0]).toEqual({ key: 'SALES_TAX', value: '0.07' });
  });

  it.each([
    ['SALES_TAX', { percent: '7.14' }, '0.0714', '7.14'],
    ['CARD_SURCHARGE_PERCENT', { percent: '0' }, '0', '0.00'],
    ['CARD_SURCHARGE_PERCENT', { percent: '2.675' }, '0.0268', '2.68'],
    ['SALES_TAX', { percent: '2.674999999999999999999' }, '0.0267', '2.67'],
    ['SALES_TAX', { value: '0.07139999999999999' }, '0.0714', '7.14'],
    ['CARD_SURCHARGE_PERCENT', { value: '0.02675' }, '0.0268', '2.68'],
  ] as const)('normalizes %s %j before persistence', async (key, dto, value, percent) => {
    const result = await patch(key).send(dto).expect(200);
    expect(storage.update.mock.calls[0][0].data.value.toString()).toBe(value);
    expect(result.body).toEqual({ key, value, percent });
  });

  it.each([
    ['SALES_TAX', {}], ['SALES_TAX', { value: '0.07', percent: '7' }],
    ['SALES_TAX', { percent: null }], ['SALES_TAX', { percent: '7%' }],
    ['SALES_TAX', { percent: 7.14 }], ['CARD_SURCHARGE_PERCENT', { percent: '' }],
    ['MATERIAL_ONLY_UPFRONT_THRESHOLD', { percent: '10' }],
    ['ESTIMATE_VALID_DAYS', { percent: '10' }],
  ] as const)('rejects ambiguous or invalid input for %s %j', async (key, dto) => {
    await patch(key).send(dto).expect(400);
    expect(storage.update).not.toHaveBeenCalled();
  });

  it.each(['client', 'dealer', 'operator', 'technician'])('denies percentage updates for %s', async (role) => {
    await patch('SALES_TAX', role).send({ percent: '7' }).expect(403);
    expect(storage.update).not.toHaveBeenCalled();
  });
});
