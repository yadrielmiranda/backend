import { BadRequestException, ValidationPipe } from '@nestjs/common';
import type { DeliveryType } from '@prisma/client';
import { DeliveriesController } from './deliveries.controller';
import { DeliveriesService } from './deliveries.service';
import { ScheduleDeliveryDto } from './dto/delivery.dto';

const completed = 'This delivery has already been completed.';
const canceled = 'This delivery has been canceled.';
const changed = 'This delivery changed. Refresh the order and try again.';
const tomorrow = new Date(Date.now() + 86400000);
const later = new Date(Date.now() + 172800000);

function fixture(type: DeliveryType = 'STANDARD') {
  const order = {
    id: 40,
    idEst: 7,
    number: 'ORD-40',
    userId: 2,
    status: { name: type === 'REDELIVERY' ? 'Installed' : 'Ready to pick up' },
    fulfillmentMethod: 'COMPANY_DELIVERY',
    estimate: { installationJob: null, paymentPlanSnapshot: null },
  };
  const delivery = {
    id: 9,
    orderId: order.id,
    type,
    sequence: type === 'REDELIVERY' ? 2 : 1,
    status: 'SCHEDULED',
    scheduledFor: new Date(),
    updatedAt: new Date(),
    completedAt: null,
    canceledAt: null,
    payment: { status: 'PAID', refundReviewPending: false },
  };
  // Each read returns an independent snapshot, like Prisma.
  const read = async () => ({
    ...delivery,
    payment: { ...delivery.payment },
    order: structuredClone(order),
  });
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    estimate: { findUnique: jest.fn(async () => order.estimate) },
    payment: { findMany: jest.fn().mockResolvedValue([]) },
    orderStatus: {
      findUnique: jest.fn().mockResolvedValue({ id: 12, name: 'Delivered' }),
    },
    order: {
      update: jest.fn(async () => {
        order.status.name = 'Delivered';
      }),
    },
    orderDelivery: {
      findUnique: jest.fn(read),
      updateMany: jest.fn(async ({ data }) => {
        Object.assign(delivery, { updatedAt: new Date() }, data);
        return { count: 1 };
      }),
    },
  };
  const db = {
    orderDelivery: { findUnique: jest.fn(read) },
    $transaction: jest.fn(async (run) => run(tx)),
  };
  const log = jest.fn();
  const notify = jest.fn();
  const controller = new DeliveriesController(
    new DeliveriesService(
      db as never,
      {} as never,
      {} as never,
      { createAndSend: notify } as never,
      { log } as never,
      {} as never,
    ),
  );
  const operator = { user: { id: 3, role: { name: 'operator' } } };
  const admin = { user: { id: 1, role: { name: 'admin' } } };
  const schedule = (date = tomorrow, expectedUpdatedAt?: string) => {
    const dto = { scheduledFor: date.toISOString(), expectedUpdatedAt };
    return controller.scheduleDelivery(delivery.id, dto, operator as never);
  };
  const complete = () =>
    controller.completeDelivery(delivery.id, admin as never);

  // Let a second request finish after the first read, before the lock is granted.
  function beforeLock(action: () => unknown) {
    tx.$queryRaw.mockImplementationOnce(async () => {
      await action();
      return [{ id: order.idEst }];
    });
  }
  function expectEffects(writes: number, orderUpdates = 0) {
    expect(tx.orderDelivery.updateMany).toHaveBeenCalledTimes(writes);
    expect(tx.order.update).toHaveBeenCalledTimes(orderUpdates);
    expect(log).toHaveBeenCalledTimes(writes);
    expect(notify).toHaveBeenCalledTimes(writes);
    for (const [, transaction] of [...log.mock.calls, ...notify.mock.calls]) {
      expect(transaction).toBe(tx);
    }
  }
  return {
    delivery,
    order,
    tx,
    log,
    notify,
    beforeLock,
    expectEffects,
    schedule,
    complete,
  };
}

describe.each(['schedule', 'complete'] as const)('%s delivery', (action) => {
  it('cannot overwrite a concurrent completion or notify the owner twice', async () => {
    const f = fixture();
    const originalDate = f.delivery.scheduledFor;
    f.beforeLock(f.complete);
    await expect(f[action]()).rejects.toMatchObject({
      status: 409,
      message: completed,
    });
    expect(f.delivery).toMatchObject({
      status: 'COMPLETED',
      completedAt: expect.any(Date),
      scheduledFor: originalDate,
    });
    expect(f.order.status.name).toBe('Delivered');
    f.expectEffects(1, 1);
    expect(f.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientId: f.order.userId,
        dedupeKey: 'order:40:delivery:9:completed:owner',
      }),
      f.tx,
    );
  });

  it.each([
    [{ status: 'COMPLETED' }, completed],
    [{ status: 'CANCELED' }, canceled],
    [{ canceledAt: new Date() }, canceled],
    [{ completedAt: new Date() }, completed],
  ] as const)(
    'rejects a terminal record even with stale fields %j',
    async (patch, message) => {
      const f = fixture();
      f.beforeLock(() => Object.assign(f.delivery, patch));
      await expect(f[action]()).rejects.toMatchObject({ status: 409, message });
      f.expectEffects(0);
    },
  );

  it('checks payment coverage again after waiting', async () => {
    const f = fixture();
    f.beforeLock(() => {
      f.delivery.payment.refundReviewPending = true;
    });
    await expect(f[action]()).rejects.toBeInstanceOf(BadRequestException);
    f.expectEffects(0);
  });

  it('leaves installation overrides to the installation workflow', async () => {
    const f = fixture('INSTALLATION_OVERRIDE');
    await expect(f[action]()).rejects.toThrow(/installation/i);
    f.expectEffects(0);
  });

  it('does not update the order, log or notify when the guarded write misses', async () => {
    const f = fixture();
    f.tx.orderDelivery.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(f[action]()).rejects.toMatchObject({
      status: 409,
      message: changed,
    });
    expect(f.tx.orderDelivery.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 9,
          orderId: 40,
          status: 'SCHEDULED',
          type: 'STANDARD',
          scheduledFor: f.delivery.scheduledFor,
          completedAt: null,
          canceledAt: null,
          updatedAt: f.delivery.updatedAt,
        }),
      }),
    );
    expect(f.tx.order.update).not.toHaveBeenCalled();
    expect(f.log).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  });
});

describe('Delivery scheduling and completion', () => {
  it('serializes changes under the estimate and order locks before reading the delivery', async () => {
    const f = fixture();
    await f.schedule();
    const locks = f.tx.$queryRaw.mock.calls.map(([sql, id]) => [
      sql.join(''),
      id,
    ]);
    expect(locks.slice(0, 2)).toEqual([
      [expect.stringMatching(/FROM Estimate .*FOR UPDATE/i), f.order.idEst],
      [expect.stringMatching(/FROM .?Order.? .*FOR UPDATE/i), f.order.id],
    ]);
    expect(
      f.tx.orderDelivery.findUnique.mock.invocationCallOrder[0],
    ).toBeGreaterThan(f.tx.$queryRaw.mock.invocationCallOrder[1]);
    f.expectEffects(1);
  });

  it('rejects a stale form but allows deliberate rescheduling with the current version', async () => {
    const f = fixture();
    // Simulate a database timestamp ahead of the server clock.
    f.delivery.updatedAt = new Date(Date.now() + 60000);
    const previous = f.delivery.updatedAt.toISOString();
    await f.schedule(tomorrow, previous);
    expect(f.delivery.updatedAt.getTime()).toBeGreaterThan(
      Date.parse(previous),
    );
    await expect(f.schedule(later, previous)).rejects.toMatchObject({
      status: 409,
      message: changed,
    });
    expect(f.delivery.scheduledFor).toEqual(tomorrow);
    await f.schedule(later, f.delivery.updatedAt.toISOString());
    expect(f.delivery.scheduledFor).toEqual(later);
    const keys = f.notify.mock.calls.map(([notice]) => notice.dedupeKey);
    expect(new Set(keys).size).toBe(2);
    f.expectEffects(2);
  });

  it('detects two changes in the same millisecond even without a client version', async () => {
    const f = fixture();
    f.beforeLock(() => {
      f.delivery.scheduledFor = later;
    });
    await expect(f.schedule()).rejects.toMatchObject({
      status: 409,
      message: changed,
    });
    expect(f.delivery.scheduledFor).toEqual(later);
    f.expectEffects(0);
  });

  it('keeps the first of two overlapping schedules from unversioned clients', async () => {
    const f = fixture();
    f.beforeLock(() => f.schedule(later));
    await expect(f.schedule()).rejects.toMatchObject({
      status: 409,
      message: changed,
    });
    expect(f.delivery.scheduledFor).toEqual(later);
    f.expectEffects(1);
  });

  it('preserves the new schedule when the completion commits last', async () => {
    const f = fixture();
    f.beforeLock(f.schedule);
    await f.complete();
    expect(f.delivery).toMatchObject({
      status: 'COMPLETED',
      scheduledFor: tomorrow,
    });
    f.expectEffects(2, 1);
  });

  it('rechecks installation coverage for a separate pre-delivery', async () => {
    const f = fixture('PRE_DELIVERY');
    const payment = { type: 'INSTALLATION', status: 'PAID', baseAmount: '500' };
    f.order.estimate.installationJob = {
      status: 'INSTALLATION_PAID',
      quotes: [{ status: 'APPROVED', total: '500', lines: [] }],
      payments: [payment],
    };
    f.beforeLock(() => {
      payment.baseAmount = '400';
    });
    await expect(f.complete()).rejects.toThrow('Installation must be paid');
    f.expectEffects(0);
  });

  it('allows direct completion of a paid delivery without a scheduled date', async () => {
    const f = fixture();
    Object.assign(f.delivery, {
      status: 'READY_TO_SCHEDULE',
      scheduledFor: null,
    });
    await f.complete();
    expect(f.delivery).toMatchObject({
      status: 'COMPLETED',
      scheduledFor: null,
    });
    f.expectEffects(1, 1);
  });

  it('schedules and completes a separate redelivery without reverting the installed order', async () => {
    const f = fixture('REDELIVERY');
    await f.schedule();
    await f.complete();
    expect(f.delivery.status).toBe('COMPLETED');
    expect(f.order.status.name).toBe('Installed');
    f.expectEffects(2);
  });

  it('validates the optional version from the scheduling form', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const dto = {
      scheduledFor: tomorrow.toISOString(),
      expectedUpdatedAt: new Date().toISOString(),
    };
    const validate = (value: unknown) =>
      pipe.transform(value, { type: 'body', metatype: ScheduleDeliveryDto });
    await expect(validate(dto)).resolves.toMatchObject(dto);
    await expect(
      validate({ ...dto, expectedUpdatedAt: 'invalid' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      validate({ scheduledFor: dto.scheduledFor }),
    ).resolves.toMatchObject({ scheduledFor: dto.scheduledFor });
  });
});
