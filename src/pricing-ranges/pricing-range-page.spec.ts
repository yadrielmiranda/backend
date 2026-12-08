import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { RolesGuard } from '@/auth/guards/roles/roles.guard';
import { PricingRangesController } from './pricing-ranges.controller';
import { PricingRangesService } from './pricing-ranges.service';
import request = require('supertest');

describe('Pricing range page HTTP boundary', () => {
  let app: INestApplication;
  const service = {
    findPage: jest.fn().mockResolvedValue({ items: [], page: 1, total: 0 }),
    findOne: jest.fn().mockResolvedValue({ id: 21 }),
    findAll: jest.fn().mockResolvedValue([]),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [PricingRangesController],
      providers: [
        { provide: PricingRangesService, useValue: service },
        { provide: APP_GUARD, useValue: { canActivate(context) {
          const req = context.switchToHttp().getRequest();
          req.user = { role: { name: req.headers['fixture-role'] } };
          return true;
        } } },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });
  afterAll(() => app.close());

  it.each(['admin', 'operator'])('accepts the static page route for %s with validated filter arguments', async role => {
    await request(app.getHttpServer()).get('/api/pricing-ranges/page')
      .query({ page: '2', status: 'Inactive', code: 'A_B%', id: '01', pageSize: 9999 })
      .set('fixture-role', role).expect(200);
    expect(service.findPage).toHaveBeenLastCalledWith({ page: 2, status: 'Inactive', code: 'A_B%', id: '01' });
  });

  it.each(['client', 'dealer', 'technician'])('denies pricing-range list access to %s', async role => {
    await request(app.getHttpServer()).get('/api/pricing-ranges/page').set('fixture-role', role).expect(403);
  });

  it.each([{ page: 0 }, { page: 'foo' }, { page: 1.5 }, { status: 'bad' }])('rejects invalid page arguments %p', async query => {
    await request(app.getHttpServer()).get('/api/pricing-ranges/page').set('fixture-role', 'admin').query(query).expect(400);
  });

  it('continues routing the existing collection and detail independently', async () => {
    await request(app.getHttpServer()).get('/api/pricing-ranges/21').set('fixture-role', 'admin').expect(200, { id: 21 });
    expect(service.findOne).toHaveBeenLastCalledWith(21);
    await request(app.getHttpServer()).get('/api/pricing-ranges?idSystem=5').set('fixture-role', 'admin').expect(200, []);
    expect(service.findAll).toHaveBeenLastCalledWith({ idSystem: 5 });
  });
});
