import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { OrderExtraChargeStatus } from '@prisma/client';
import { readInstallmentNoticeEligibility } from '@/payments/installment-notice-eligibility';
import { OrderExtraChargeDecision } from './dto/order-extra-charge.dto';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

jest.mock('@/payments/installment-notice-eligibility', () => ({
  ...jest.requireActual('@/payments/installment-notice-eligibility'),
  readInstallmentNoticeEligibility: jest.fn(),
}));

const eligibility = jest.mocked(readInstallmentNoticeEligibility);
const { APPROVE, REJECT } = OrderExtraChargeDecision;
const { PENDING_CUSTOMER_APPROVAL, PAYMENT_DUE, PAID, REJECTED } = OrderExtraChargeStatus;

function fixture() {
  const charge = {
    id: 31, sequence: 1, orderId: 4, createdById: 90,
    order: { userId: 8, idEst: 10, number: 'ORD-40' },
    status: PENDING_CUSTOMER_APPROVAL as OrderExtraChargeStatus,
    decisionComment: null, respondedById: null, respondedAt: null, paidAt: null,
  };
  const read = async () => structuredClone(charge);
  const tx = {
    $queryRaw: jest.fn(),
    orderExtraCharge: {
      findUnique: jest.fn(read),
      updateMany: jest.fn(async ({ where, data }) => {
        if (where.id !== charge.id || where.orderId !== charge.orderId || where.status !== charge.status) {
          return { count: 0 };
        }
        Object.assign(charge, data);
        return { count: 1 };
      }),
      findUniqueOrThrow: jest.fn(read),
    },
    eventLog: { findMany: jest.fn(async () => []), createMany: jest.fn() },
  };
  const db = {
    $transaction: jest.fn(callback => callback(tx)),
    orderExtraCharge: { findUnique: jest.fn(read) },
  };
  const logs = { log: jest.fn() };
  const notifications = { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() };
  const controller = new OrdersController(new OrdersService(db as never, notifications as never, logs as never, {} as never));
  const respond = (decision: OrderExtraChargeDecision, comment?: string, id = 8) =>
    controller.respondExtraCharge(charge.id, { decision, comment }, { user: { id, role: { name: 'dealer' } } } as never);
  eligibility.mockImplementation(async () => ({
    estimateId: 10, estimateNumber: 'EST-10', orderId: 4, orderNumber: 'ORD-40',
    recipientId: 9, ownerId: 8, shareWithCustomer: false, actionUrl: '/orders/4#order-additional-payments',
    installments: charge.status === PAYMENT_DUE
      ? [{ key: 'extra:1', sequence: 1, title: 'Extra charge #1', amount: '80.00' }]
      : [],
  }));
  return { charge, db, tx, logs, notifications, respond };
}

beforeEach(() => eligibility.mockReset());

describe('extra charge approval payment notice', () => {
  it('sends the new charge to the payer and preserves the separate approval response for staff', async () => {
    const f = fixture();
    await f.respond(APPROVE);
    expect(eligibility.mock.calls).toEqual([[f.tx, 10], [f.tx, 10]]);
    expect(f.notifications.createAndSend.mock.calls.map(([notice]) => notice.recipientId)).toEqual([9, 90]);
    expect(f.notifications.createAndSend.mock.calls[0][0].message).toContain('$80.00');
    expect(f.notifications.createAndSend.mock.calls[1][0].message).toBe('The project owner approved extra charge #1 for Order #ORD-40.');
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    await expect(f.respond(APPROVE)).rejects.toBeInstanceOf(ConflictException);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(2);
  });

  it('keeps a rejection as a staff response without opening a payment obligation', async () => {
    const f = fixture();
    await f.respond(REJECT);
    expect(eligibility).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend.mock.calls[0][0].recipientId).toBe(90);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
  });
});

describe('extra charge decisions from overlapping requests', () => {
  it.each([
    [APPROVE, REJECT], [REJECT, APPROVE], [APPROVE, APPROVE], [REJECT, REJECT],
  ] as const)('keeps the first committed %s when a stale %s finishes later', async (first, late) => {
    const { charge, tx, logs, notifications, respond } = fixture();
    // The late request already read a pending charge when the other transaction finishes.
    tx.$queryRaw.mockImplementationOnce(async () => {
      await respond(first, '  first comment  ');
    });
    await expect(respond(late, 'second comment')).rejects.toBeInstanceOf(ConflictException);

    const status = first === APPROVE ? PAYMENT_DUE : REJECTED;
    expect(charge).toMatchObject({
      status, decisionComment: 'first comment', respondedById: 8, respondedAt: expect.any(Date),
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    for (const [sql, id] of tx.$queryRaw.mock.calls) {
      expect(sql.join('')).toMatch(/FROM\s+Estimate\b.*FOR UPDATE/i);
      expect(id).toBe(10);
    }
    expect(tx.orderExtraCharge.updateMany).toHaveBeenCalledTimes(1);
    expect(logs.log).toHaveBeenCalledTimes(1);
    expect(logs.log).toHaveBeenCalledWith(expect.objectContaining({
      before: { status: PENDING_CUSTOMER_APPROVAL }, after: { status },
    }), tx);
    const recipients = first === APPROVE ? [9, 90] : [90];
    expect(notifications.createAndSend.mock.calls.map(([notice]) => notice.recipientId)).toEqual(recipients);
    for (const [, client] of notifications.createAndSend.mock.calls) expect(client).toBe(tx);
    expect(notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(notifications.createAndSendToRoles).toHaveBeenCalledWith(
      ['admin'], expect.objectContaining({ dedupeKey: `order:4:extra:31:response:${status}:admin` }),
      { excludeUserIds: [90, 8], db: tx },
    );
    expect(tx.eventLog.createMany).toHaveBeenCalledTimes(first === APPROVE ? 1 : 0);
  });

  it.each([APPROVE, REJECT])('does not overwrite a payment recorded while %s waited', async decision => {
    const { charge, tx, logs, notifications, respond } = fixture();
    const payment = {
      status: PAID, decisionComment: 'approved', respondedById: 8,
      respondedAt: new Date('2026-12-01T12:00:00Z'), paidAt: new Date('2026-12-01T12:01:00Z'),
    };
    tx.$queryRaw.mockImplementationOnce(async () => Object.assign(charge, payment));
    await expect(respond(decision, 'late')).rejects.toBeInstanceOf(ConflictException);
    expect(charge).toMatchObject(payment);
    expect(tx.orderExtraCharge.updateMany).not.toHaveBeenCalled();
    expect(eligibility).not.toHaveBeenCalled();
    expect(logs.log).not.toHaveBeenCalled();
    expect(notifications.createAndSend).not.toHaveBeenCalled();
    expect(notifications.createAndSendToRoles).not.toHaveBeenCalled();
  });

  it.each([APPROVE, REJECT])('does not announce %s when the conditional write loses', async decision => {
    const { tx, logs, notifications, respond } = fixture();
    tx.orderExtraCharge.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(respond(decision)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.orderExtraCharge.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 31, orderId: 4, status: PENDING_CUSTOMER_APPROVAL },
    }));
    expect(tx.eventLog.createMany).not.toHaveBeenCalled();
    expect(logs.log).not.toHaveBeenCalled();
    expect(notifications.createAndSend).not.toHaveBeenCalled();
    expect(notifications.createAndSendToRoles).not.toHaveBeenCalled();
  });

  it('keeps the decision private even from a separate payer and rechecks ownership after waiting', async () => {
    const { charge, db, tx, respond } = fixture();
    await expect(respond(APPROVE, '', 9)).rejects.toBeInstanceOf(NotFoundException);
    expect(db.$transaction).not.toHaveBeenCalled();
    tx.$queryRaw.mockImplementationOnce(async () => {
      charge.order.userId = 9;
      charge.status = REJECTED;
    });
    await expect(respond(REJECT)).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.orderExtraCharge.updateMany).not.toHaveBeenCalled();
  });

  it.each([OrderExtraChargeStatus.DRAFT, OrderExtraChargeStatus.CANCELED])('keeps %s unavailable', async status => {
    const { charge, tx, respond } = fixture();
    charge.status = status;
    await expect(respond(APPROVE)).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.orderExtraCharge.updateMany).not.toHaveBeenCalled();
  });
});
