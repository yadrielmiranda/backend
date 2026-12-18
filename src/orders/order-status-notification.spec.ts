import { ConfigService } from '@nestjs/config';
import type { InstallationJobStatus, OrderFulfillmentMethod } from '@prisma/client';
import { getPaymentSchedule } from '@/payment-plans/payment-schedule';
import { PaymentsService } from '@/payments/payments.service';
import { OrdersService } from './orders.service';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import { OrdersController } from './orders.controller';
import { readInstallmentNoticeEligibility } from '@/payments/installment-notice-eligibility';
import { sendNewInstallmentNotices } from '@/payments/installment-notices';
import { orderStatusNotification } from './order-status-notification';
import { isOwnerProjectNotification } from '@/notifications/notification-delivery-policy';

jest.mock('@/payment-plans/payment-schedule', () => ({
  ...jest.requireActual('@/payment-plans/payment-schedule'),
  getPaymentSchedule: jest.fn(),
}));

jest.mock('@/payments/installment-notice-eligibility', () => ({
  ...jest.requireActual('@/payments/installment-notice-eligibility'),
  readInstallmentNoticeEligibility: jest.fn(),
}));

const schedule = jest.mocked(getPaymentSchedule);
const eligibility = jest.mocked(readInstallmentNoticeEligibility);
const statuses = ['Pending', 'In production', 'Awaiting release', 'Preparing for pickup', 'Ready to pick up']
  .map((name, index) => ({ id: index + 1, name }));
const actor = { id: 2, role: { name: 'admin' } } as const;

function fixture(statusName = 'In production', installationStatus?: InstallationJobStatus) {
  const status = statuses.find(item => item.name === statusName)!;
  const order: any = {
    id: 1, number: 'ORD-1003', idEst: 10, userId: 99, statusId: status.id, status,
    poNumber: '293930', fulfillmentMethod: 'UNDECIDED',
    deliveries: [], extraCharges: [],
    estimate: { idUser: 7, installationJob: installationStatus ? { id: 4, status: installationStatus } : null },
    user: { role: { name: 'dealer' } },
    updateStatus: new Date('2026-11-12T12:00:00Z'), updatedAt: new Date('2026-11-12T12:00:00Z'),
  };
  const db: any = {
    $queryRaw: jest.fn(async () => [{ id: order.idEst }]),
    estimate: { findUnique: jest.fn(async () => ({ materialRevisions: [], installationJob: null })) },
    order: {
      findUnique: jest.fn(async () => order),
      update: jest.fn(async ({ data }) => {
        Object.assign(order, data);
        order.status = statuses.find(item => item.id === order.statusId);
        return order;
      }),
    },
    orderStatus: { findUnique: jest.fn(async ({ where }) => statuses.find(item => item.id === where.id || item.name === where.name)) },
    installationJob: { findUnique: jest.fn(async () => null) },
    eventLog: {
      create: jest.fn(async () => ({})),
      findMany: jest.fn(async () => []),
      createMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  db.$transaction = jest.fn(async (work) => work(db));
  const notifications: any = { createAndSend: jest.fn(async () => null) };
  const logs: any = { log: jest.fn() };
  const workflow: any = { markOrderReady: jest.fn() };
  const orders = new OrdersService(db, notifications, logs, workflow);
  const payments = new PaymentsService(db, { get: () => 'sk_test_fixture' } as unknown as ConfigService, workflow, notifications);
  const controller = new OrdersController(orders);
  const advance = async () => {
    const change = await (payments as any).advanceAwaitingReleaseOrder(db, order.idEst, actor.id);
    if (change) await sendNewInstallmentNotices(db, notifications, change.beforeChange, null, { status: change.status });
    return Boolean(change);
  };
  return { order, db, notifications, orders, controller, workflow, advance };
}

beforeEach(() => {
  schedule.mockReset().mockResolvedValue(null);
  eligibility.mockReset().mockResolvedValue(null);
});

describe('Pickup and delivery choice notification', () => {
  it.each([undefined, 'CANCELED'] as const)('asks the estimate owner to choose when staff advances an order with installation %s', async (installation) => {
    const f = fixture('In production', installation);
    await f.orders.update(1, { statusId: 4 }, actor);

    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith({
      recipientId: 7, actorId: 2,
      message: 'Your order #ORD-1003 is preparing for pickup. Please choose Pickup or Delivery to let us know how you will receive it.',
      actionUrl: '/orders/1#pickup-delivery', actionLabel: 'Choose pickup or delivery',
      dedupeKey: `order:1:status:4:${f.order.updateStatus.toISOString()}`,
    }, f.db);
    expect(f.order.fulfillmentMethod).toBe('UNDECIDED');
    expect(isOwnerProjectNotification(f.notifications.createAndSend.mock.calls[0][0])).toBe(true);
  });

  it('uses the cancellation committed while waiting to start preparation for both selection and notification', async () => {
    const f = fixture('In production', 'INSTALLATION_PAYMENT_PENDING');
    f.db.order.findUnique.mockResolvedValueOnce(structuredClone(f.order));
    f.db.$queryRaw.mockImplementationOnce(async () => {
      f.order.estimate.installationJob = { id: 4, status: 'CANCELED', canceledAt: new Date() };
      return [{ id: f.order.idEst }];
    });
    await f.orders.update(1, { statusId: 4 }, actor);
    expect(f.order).toMatchObject({ fulfillmentMethod: 'UNDECIDED', fulfillmentSelectedAt: null });
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      actionUrl: '/orders/1#pickup-delivery',
    }), f.db);
  });

  it('keeps the normal status message for an order with active installation', async () => {
    const f = fixture('In production', 'INSTALLATION_PAYMENT_PENDING');
    await f.orders.update(1, { statusId: 4 }, actor);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      message: 'The status of your order #ORD-1003 has changed to "Preparing for pickup".',
      actionUrl: '/orders/1', actionLabel: 'Open order',
    }), f.db);
    expect(f.order.fulfillmentMethod).toBe('INSTALLATION_DELIVERY');
  });

  it.each([
    { recipientId: 7, shareWithCustomer: false },
    { recipientId: 7, shareWithCustomer: true },
    { recipientId: 13, shareWithCustomer: false },
  ])('routes a newly due release at PATCH /orders/:id ($recipientId, share=$shareWithCustomer)', async ({ recipientId, shareWithCustomer }) => {
    const f = fixture('In production');
    schedule.mockResolvedValue({ canRelease: false } as never);
    const context = {
      estimateId: 10, estimateNumber: 'EST-103', orderId: 1, orderNumber: 'ORD-1003',
      recipientId, ownerId: 7, shareWithCustomer, actionUrl: '/orders/1#estimate-payment',
    };
    eligibility.mockResolvedValueOnce({ ...context, installments: [] }).mockResolvedValueOnce({
      ...context, installments: [{ key: 'installment:2', sequence: 2, title: 'Release installment', amount: '125.00' }],
    });
    await f.controller.update(1, { statusId: 3 }, { user: actor } as never);
    const sent = f.notifications.createAndSend.mock.calls.map(([notice]) => notice);
    const changed = 'The status of your order #ORD-1003 has changed to "Awaiting release".';
    expect(eligibility.mock.calls).toEqual([[f.db, 10], [f.db, 10]]);
    expect(sent.map(notice => notice.recipientId).sort()).toEqual(recipientId === 7 ? [7] : [13, 7]);
    const ownerNotice = sent.find(notice => notice.recipientId === 7);
    expect(ownerNotice.message).toContain(changed);
    const payerNotice = sent.find(notice => notice.recipientId === recipientId);
    expect(payerNotice.message).toMatch(/release installment/i);
    expect(payerNotice.message).toContain('$125.00');
    expect(payerNotice.actionUrl).toBe(context.actionUrl);
    if (shareWithCustomer) expect(payerNotice.message).toMatch(/share/i);
    if (recipientId !== 7) expect(ownerNotice.message).toBe(changed);
    await f.controller.update(1, { statusId: 3 }, { user: actor } as never);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(sent.length);
  });

  it('uses the saved network billing tier for the external parent at the order update entry point', async () => {
    const f = fixture('In production');
    const currentOwner = { id: 7, role: { name: 'dealer' }, dealerMode: 'EXTERNAL', parentDealerId: 13, isActive: true };
    const parent = { id: 13, role: { name: 'dealer' }, dealerMode: 'EXTERNAL', parentDealerId: null, isActive: true };
    const steps = [
      { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
      { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
    ];
    f.order.userId = currentOwner.id;
    const estimate = {
      id: 10, idUser: currentOwner.id, number: 'EST-10', units: 2, status: { name: 'Ordered' },
      user: currentOwner, dealerModeSnapshot: 'EXTERNAL', networkBillingPriceT: '1000.00',
      priceT: '1600.00', totalPayable: '1600.00', customerTotalPayable: '1900.00',
      dealerNetworkSnapshot: {
        version: 1, payerType: 'ACCOUNT_OWNER', rootMode: 'EXTERNAL', billingAccountId: parent.id, billingIndex: 0, billingTaxRate: '0',
        payer: { name: 'Parent', email: null, phone: null },
        nodes: [{ id: parent.id, mode: 'EXTERNAL' }, { id: currentOwner.id, mode: 'EXTERNAL' }],
      },
      customerCharges: [], materialRevisions: [], installationJob: null, order: f.order,
      payments: [{ type: 'INSTALLMENT', sequence: 1, status: 'PAID', baseAmount: '500.00' }],
      paymentPlanSnapshot: {
        version: 1, planId: 2, name: '50% at release', definition: { withInstallation: steps, withoutInstallation: steps },
      },
    };
    f.db.estimate.findUnique.mockResolvedValue(estimate);
    f.db.user = { findUnique: jest.fn(async ({ where }) => where.id === parent.id ? parent : currentOwner) };
    schedule.mockImplementation(jest.requireActual('@/payment-plans/payment-schedule').getPaymentSchedule);
    eligibility.mockImplementation(jest.requireActual('@/payments/installment-notice-eligibility').readInstallmentNoticeEligibility);

    await f.controller.update(1, { statusId: 3 }, { user: actor } as never);

    const sent = f.notifications.createAndSend.mock.calls.map(([notice]) => notice);
    expect(sent.map(notice => notice.recipientId)).toEqual([currentOwner.id, parent.id]);
    expect(sent[0].message).toBe('The status of your order #ORD-1003 has changed to "Awaiting release".');
    expect(sent[1]).toEqual(expect.objectContaining({
      actionUrl: '/orders/1#estimate-payment',
      message: expect.stringMatching(/Release materials.*\$500\.00/i),
    }));
  });

  it('combines the newly due legacy installation balance with the Preparing for pickup change after applying deposit credit', async () => {
    const f = fixture('In production', 'MATERIAL_PAID');
    const job = f.order.estimate.installationJob;
    Object.assign(job, { quotes: [{ version: 1, status: 'APPROVED', total: '310.00', lines: [] }], permit: null });
    const estimate = {
      id: 10, number: 'EST-10', idUser: 7, units: 1, status: { name: 'Ordered' },
      user: { id: 7, role: { name: 'client' }, isActive: true },
      priceT: '1200.00', totalPayable: '1200.00', customerCharges: [],
      materialRevisions: [], installationJob: job, order: f.order,
      payments: [{ type: 'INSTALLATION_DEPOSIT', sequence: 1, installationJobId: job.id, status: 'PAID', baseAmount: '100.00' }],
    };
    f.db.estimate.findUnique.mockResolvedValue(estimate);
    f.db.installationJob.findUnique.mockResolvedValue({ ...job, estimate, payments: estimate.payments });
    f.db.installationJob.update = jest.fn(async ({ data }) => Object.assign(job, data));
    f.db.globalParameter = { findUnique: jest.fn().mockResolvedValue(null) };
    f.workflow.markOrderReady.mockImplementation(InstallationWorkflowService.prototype.markOrderReady);
    eligibility.mockImplementation(jest.requireActual('@/payments/installment-notice-eligibility').readInstallmentNoticeEligibility);
    await f.controller.update(1, { statusId: 4 }, { user: actor } as never);

    expect(job.status).toBe('INSTALLATION_PAYMENT_PENDING');
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    const notice = f.notifications.createAndSend.mock.calls[0][0];
    expect(notice.recipientId).toBe(7);
    expect(notice.message).toContain('The status of your order #ORD-1003 has changed to "Preparing for pickup".');
    expect(notice.message).toMatch(/Installation balance.*\$210\.00/);
    expect(notice.actionUrl).toBe('/orders/1#order-additional-payments');
  });

  it('does not send another choice notification when the status stays unchanged', async () => {
    const f = fixture('Preparing for pickup');
    await f.orders.update(1, { statusId: 4 }, actor);
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });

  it.each([undefined, 'CANCELED'] as const)('asks once after a release payment automatically advances an order with installation %s', async (installation) => {
    const f = fixture('Awaiting release', installation);
    schedule.mockResolvedValue({ canRelease: true } as any);
    expect(await f.advance()).toBe(true);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith({
      recipientId: 7,
      message: 'Your order #ORD-1003 is preparing for pickup. Please choose Pickup or Delivery to let us know how you will receive it.',
      actionUrl: '/orders/1#pickup-delivery', actionLabel: 'Choose pickup or delivery',
      dedupeKey: `order:1:status:4:${f.order.updateStatus.toISOString()}`,
    }, f.db);
    expect(await f.advance()).toBe(false);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(isOwnerProjectNotification(f.notifications.createAndSend.mock.calls[0][0])).toBe(true);
  });

  it('does not restore a canceled installation on automatic advancement when an older status is inconsistent', async () => {
    const f = fixture('Awaiting release', 'INSTALLATION_PAYMENT_PENDING');
    f.order.estimate.installationJob.canceledAt = new Date();
    schedule.mockResolvedValue({ canRelease: true } as any);
    await f.advance();
    expect(f.order).toMatchObject({ fulfillmentMethod: 'UNDECIDED', fulfillmentSelectedAt: null });
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      actionUrl: '/orders/1#pickup-delivery',
    }), f.db);
  });

  it('keeps the normal automatic message and installation delivery when installation is active', async () => {
    const f = fixture('Awaiting release', 'INSTALLATION_PAYMENT_PENDING');
    schedule.mockResolvedValue({ canRelease: true } as any);
    await f.advance();
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      message: 'The status of your order #ORD-1003 has changed to "Preparing for pickup".',
      actionUrl: '/orders/1', actionLabel: 'Open order',
    }), f.db);
    expect(f.order.fulfillmentMethod).toBe('INSTALLATION_DELIVERY');
  });

  it('does not ask for delivery selection while the release payment still blocks advancement', async () => {
    const f = fixture('Awaiting release');
    schedule.mockResolvedValue({ canRelease: false } as any);
    expect(await f.advance()).toBe(false);
    expect(f.db.order.update).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });

  it.each(['CUSTOMER_PICKUP', 'FACTORY_PICKUP', 'COMPANY_DELIVERY', 'INSTALLATION_DELIVERY'] as OrderFulfillmentMethod[])(
    'does not ask to choose again for resolved mode %s', (fulfillmentMethod) => {
      expect(orderStatusNotification({ orderId: 1, orderNumber: 'ORD-1003', statusName: 'Preparing for pickup',
        fulfillmentMethod, installationActive: false })).toEqual({
        message: 'The status of your order #ORD-1003 has changed to "Preparing for pickup".',
        actionUrl: '/orders/1', actionLabel: 'Open order',
      });
    },
  );

  it('keeps the regular status message before the choice stage', () => {
    expect(orderStatusNotification({ orderId: 1, orderNumber: 'ORD-1003', statusName: 'In production',
      fulfillmentMethod: 'UNDECIDED', installationActive: false })).toEqual({
      message: 'The status of your order #ORD-1003 has changed to "In production".',
      actionUrl: '/orders/1', actionLabel: 'Open order',
    });
  });
});
