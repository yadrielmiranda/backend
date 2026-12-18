import { Prisma } from '@prisma/client';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { DeliveriesController } from './deliveries.controller';

const delivery = {
  id: 5, orderId: 7, type: 'STANDARD', sequence: 1, status: 'PAYMENT_DUE',
  basePriceSnapshot: new Prisma.Decimal('600.00'),
  additionalMiles: new Prisma.Decimal('14.56'),
  additionalMilePriceSnapshot: new Prisma.Decimal('5.00'),
  tollAmount: new Prisma.Decimal('3.00'),
  subtotal: new Prisma.Decimal('675.82'),
  taxAmount: new Prisma.Decimal('47.31'),
  total: new Prisma.Decimal('723.13'),
};

describe('saved delivery amounts in Orders', () => {
  it.each(['admin', 'operator', 'dealer', 'client'] as const)(
    'projects the accepted cents separately from tolls and tax for %s', role => {
      const order = {
        id: 7, idEst: 2, estimate: { idUser: 10 },
        deliveries: [
          delivery,
          { ...delivery, id: 6, type: 'REDELIVERY', subtotal: new Prisma.Decimal('603.00'),
            additionalMiles: new Prisma.Decimal(0), taxAmount: new Prisma.Decimal(0), total: new Prisma.Decimal('603.00') },
        ],
      };
      const result = presentApiResponse(order, { id: 10, role: { name: role } }, true);
      expect(result.deliveries[0]).toEqual({ ...delivery, additionalMileageCharge: '72.82' });
      expect(result.deliveries[1].additionalMileageCharge).toBe('0.00');
      expect(delivery).not.toHaveProperty('additionalMileageCharge');
    },
  );

  it('provides the same breakdown on creation, scheduling, completion and pickup responses', async () => {
    const request = { user: { id: 1, role: { name: 'admin' } } } as never;
    const pickup = { order: { id: 7 }, canceledDelivery: { ...delivery, status: 'CANCELED' } };
    const controller = new DeliveriesController({
      createDelivery: async () => delivery,
      scheduleDelivery: async () => ({ ...delivery, status: 'SCHEDULED' }),
      completeDelivery: async () => ({ ...delivery, status: 'COMPLETED' }),
      selectPickup: async () => pickup,
      selectFactoryPickup: async () => pickup,
    } as never);
    const amount = { additionalMileageCharge: '72.82' };
    await expect(controller.createDelivery(7, {}, request)).resolves.toMatchObject(amount);
    await expect(controller.scheduleDelivery(5, { scheduledFor: '2027-01-01T12:00:00Z' }, request))
      .resolves.toMatchObject(amount);
    await expect(controller.completeDelivery(5, request)).resolves.toMatchObject(amount);
    await expect(controller.selectPickup(7, request)).resolves.toMatchObject({ canceledDelivery: amount });
    await expect(controller.selectFactoryPickup(7, request)).resolves.toMatchObject({ canceledDelivery: amount });
    expect(pickup.canceledDelivery).not.toHaveProperty('additionalMileageCharge');
  });
});
