import { Test, TestingModule } from '@nestjs/testing';
import type { Request } from 'express';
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
