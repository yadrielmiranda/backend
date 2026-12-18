import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { Request } from 'express';
import { ROLES_KEY } from '@/auth/roles.decorator';
import { CreateOrderExtraChargeDto, PreviewOrderExtraChargeDto } from './dto/order-extra-charge.dto';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

describe('OrdersController', () => {
  const findOneForUser = jest.fn();
  let controller: OrdersController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrdersController],
      providers: [{ provide: OrdersService, useValue: { findOneForUser } }],
    }).compile();

    controller = module.get<OrdersController>(OrdersController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('looks up the order for the authenticated user', async () => {
    const user = { id: 9, role: { name: 'dealer' } };
    const request = { user } as Request;
    const order = { id: 42 };
    findOneForUser.mockResolvedValueOnce(order);

    await expect(controller.findOne(42, request)).resolves.toEqual(order);
    expect(findOneForUser).toHaveBeenCalledWith(42, user);
  });
});

describe('Extra-charge form inputs', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const controller = new OrdersController(new OrdersService({} as never, {} as never, {} as never, {} as never));

  it('restricts subtotal previews to the same staff roles as creation', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, controller.previewExtraChargeSubtotals);
    expect(roles).toEqual(['admin', 'operator']);
    expect(roles).toEqual(Reflect.getMetadata(ROLES_KEY, controller.createExtraCharge));
  });

  it('returns only ordered pre-tax results without order or customer data', async () => {
    const dto = await pipe.transform({ lines: [
      { quantity: '1.12500', unitPrice: '1.200', subtotal: '1000', taxable: true },
      { quantity: 0.1, unitPrice: 0.01 },
      { quantity: 0.5, unitPrice: 0.01 },
      { quantity: 2, unitPrice: 5_000_000_000 },
    ] }, { type: 'body', metatype: PreviewOrderExtraChargeDto });
    expect(dto.lines[0]).toEqual({ quantity: 1.125, unitPrice: 1.2 });
    expect(controller.previewExtraChargeSubtotals(dto)).toEqual({ lines: [
      { subtotal: '1.35' }, { error: 'ZERO_SUBTOTAL' },
      { subtotal: '0.01' }, { error: 'AMOUNT_TOO_LARGE' },
    ] });
  });

  it('retains the original fields on submission and ignores supplied totals', async () => {
    const line = { description: 'Labor', quantity: 0.0001, unitPrice: 50, taxable: true };
    const dto = await pipe.transform({ lines: [{ ...line, subtotal: 0, total: 0 }], notes: 'Notes' },
      { type: 'body', metatype: CreateOrderExtraChargeDto });
    expect(dto).toEqual({ lines: [line], notes: 'Notes' });
  });

  it.each([
    [1.00001, 100], [3, 10.005], ['1.00000000000000001', 10], [1, '1.00000000000000001'],
    [1e-7, 10], [0.1, 0], [true, 2], [1, [2]], [1, 1e10], [1e8, 1],
  ])('rejects invalid amounts %p × %p in both requests', async (quantity, unitPrice) => {
    for (const metatype of [PreviewOrderExtraChargeDto, CreateOrderExtraChargeDto]) {
      const lines = [{ description: 'Labor', quantity, unitPrice }];
      await expect(pipe.transform({ lines }, { type: 'body', metatype })).rejects.toBeInstanceOf(BadRequestException);
    }
  });
});
