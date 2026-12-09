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

function fixture() {
  const charge = {
    id: 31, sequence: 1, orderId: 4, createdById: 90,
    order: { userId: 8, idEst: 10, number: 'ORD-40' },
    status: OrderExtraChargeStatus.PENDING_CUSTOMER_APPROVAL as OrderExtraChargeStatus,
  };
  const db = {
    $transaction: callback => callback(db),
    $queryRaw: jest.fn(),
    orderExtraCharge: {
      findUnique: jest.fn(async () => charge),
      update: jest.fn(async ({ data }) => Object.assign(charge, data)),
    },
    eventLog: { findMany: jest.fn(async () => []), createMany: jest.fn() },
  };
  const notifications = { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() };
  const controller = new OrdersController(new OrdersService(db as never, notifications as never, { log: jest.fn() } as never, {} as never));
  const respond = (decision: OrderExtraChargeDecision) =>
    controller.respondExtraCharge(charge.id, { decision }, { user: { id: 8, role: { name: 'dealer' } } } as never);
  return { charge, db, notifications, respond };
}

beforeEach(() => eligibility.mockReset());

describe('extra charge approval payment notice', () => {
  it('sends the new charge to the payer and preserves the separate approval response for staff', async () => {
    const f = fixture();
    const context = {
      estimateId: 10, estimateNumber: 'EST-10', orderId: 4, orderNumber: 'ORD-40',
      recipientId: 9, ownerId: 8, shareWithCustomer: false, actionUrl: '/orders/4#order-additional-payments',
    };
    eligibility.mockImplementation(async () => ({
      ...context,
      installments: f.charge.status === OrderExtraChargeStatus.PAYMENT_DUE
        ? [{ key: 'extra:1', sequence: 1, title: 'Extra charge #1', amount: '80.00' }]
        : [],
    }));
    await f.respond(OrderExtraChargeDecision.APPROVE);
    expect(eligibility.mock.calls).toEqual([[f.db, 10], [f.db, 10]]);
    expect(f.notifications.createAndSend.mock.calls.map(([notice]) => notice.recipientId)).toEqual([9, 90]);
    expect(f.notifications.createAndSend.mock.calls[0][0].message).toContain('$80.00');
    expect(f.notifications.createAndSend.mock.calls[1][0].message).toBe('The project owner approved extra charge #1 for Order #ORD-40.');
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    await expect(f.respond(OrderExtraChargeDecision.APPROVE)).rejects.toThrow('not awaiting customer approval');
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(2);
  });

  it('keeps a rejection as a staff response without opening a payment obligation', async () => {
    const f = fixture();
    await f.respond(OrderExtraChargeDecision.REJECT);
    expect(eligibility).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend.mock.calls[0][0].recipientId).toBe(90);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
  });
});
