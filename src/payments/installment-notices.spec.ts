import type { Prisma } from '@prisma/client';
import type { NotificationsService } from '@/notifications/notifications.service';
import type { InstallmentNoticeEligibility, InstallmentNoticeRow } from './installment-notice-eligibility';
import { sendNewInstallmentNotices } from './installment-notices';

const project: InstallmentNoticeEligibility = {
  estimateId: 1, estimateNumber: 'EST-1', orderId: 2, orderNumber: 'ORD-2',
  ownerId: 10, recipientId: 10, shareWithCustomer: false,
  actionUrl: '/orders/2#estimate-payment', installments: [],
};
const release = { key: 'installment:2', sequence: 2, title: 'Release materials', amount: '1250.00' };
const extra = { key: 'extra:1', sequence: 1, title: 'Extra charge #1', amount: '20.15',
  actionUrl: '/orders/2#order-additional-payments' };

function fixture() {
  const markers = new Set<string>();
  const tx = { eventLog: {
    findMany: jest.fn(async ({ where }) => (where.message.in as string[]).filter(key => markers.has(key)).map(message => ({ message }))),
    createMany: jest.fn(async ({ data }) => data.forEach(({ message }) => markers.add(message))),
  } };
  const notifications = { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() };
  const dispatch = (before: InstallmentNoticeEligibility | null, after: InstallmentNoticeEligibility, options = {}) =>
    sendNewInstallmentNotices(tx as unknown as Prisma.TransactionClient, notifications as unknown as NotificationsService, before, after, options);
  const withRows = (...installments: InstallmentNoticeRow[]) => ({ ...project, installments });
  return { tx, notifications, dispatch, withRows };
}

describe('one-time installment notices', () => {
  it('records all newly available charges together and remembers them after the inbox is cleared', async () => {
    const f = fixture();
    await f.dispatch(project, f.withRows(release, extra));
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    const notice = f.notifications.createAndSend.mock.calls[0][0];
    expect(notice.message).toContain('Release materials ($1,250.00)');
    expect(notice.message).toContain('Extra charge #1 ($20.15)');
    f.notifications.createAndSend.mockClear();
    await f.dispatch(project, f.withRows(extra));
    await f.dispatch(project, f.withRows(release));
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
  });

  describe('unchanged remeasurement before order creation', () => {
    const ownerMessage = 'Remeasurement for Estimate #1042 is complete. Measurements and prices are unchanged; no approval is required.';
    const remeasurement = {
      message: ownerMessage, changedMessage: ownerMessage, recipientId: 10, actionUrl: '/estimates/1/edit',
      actionLabel: 'Open estimate', dedupeKey: 'installation:7:remeasurement-unchanged:owner',
    };
    const first = { key: 'installment:1', sequence: 1, title: 'Place order', amount: '600.00' };
    const estimate = {
      ...project, estimateNumber: '1042', orderId: null, orderNumber: null,
      actionUrl: '/estimates/1/edit#estimate-payment', installments: [first],
    };

    it('keeps the marked-up owner out of the billing notice and directs the parent to the estimate', async () => {
      const f = fixture();
      await f.dispatch(null, { ...estimate, recipientId: 15 }, { remeasurement });
      expect(f.notifications.createAndSend.mock.calls.map(([n]) => [n.recipientId, n.message, n.actionUrl])).toEqual([
        [10, ownerMessage, '/estimates/1/edit'],
        [15, 'Remeasurement for Estimate #1042 is complete. Your first order payment of $600.00 is now available.',
          '/estimates/1/edit#estimate-payment'],
      ]);
    });

    it.each([true, false])('combines the first-payment notice for an owner; customer pays = %s', async shareWithCustomer => {
      const f = fixture();
      await f.dispatch(null, { ...estimate, shareWithCustomer }, { remeasurement });
      expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
      const [notice] = f.notifications.createAndSend.mock.calls[0];
      expect(notice.message).toContain(ownerMessage);
      expect(notice.message).toContain('$600.00');
      expect(notice.actionLabel).toBe(shareWithCustomer ? 'Open estimate' : 'Review and pay');
      expect(notice.message.includes('Share the link with your customer')).toBe(shareWithCustomer);
    });

    it.each([true, false])('describes a fully credited installment as a confirmation; customer pays = %s', async shareWithCustomer => {
      const f = fixture();
      await f.dispatch(null, { ...estimate, shareWithCustomer, installments: [{ ...first, amount: '0.00', confirmationOnly: true }] }, { remeasurement });
      const [notice] = f.notifications.createAndSend.mock.calls[0];
      expect(notice.message).toContain('$0.00');
      expect(notice.message.toLowerCase()).toContain('confirm');
      expect(notice.actionLabel).toBe(shareWithCustomer ? 'Open estimate' : 'Review and confirm');
      expect(notice.message).not.toMatch(/is now available|now due/i);
      expect(notice.message.length).toBeLessThanOrEqual(191);
    });

    it('preserves the operational notice when checkout cannot verify an actionable first payment', async () => {
      const f = fixture();
      await f.dispatch(null, null, { remeasurement });
      expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
      expect(f.notifications.createAndSend.mock.calls[0][0]).toMatchObject({ recipientId: 10, message: ownerMessage });
      expect(f.tx.eventLog.createMany).not.toHaveBeenCalled();
    });
  });

  it('skips pre-order, already due, repriced and explicitly excluded installments', async () => {
    const f = fixture();
    await f.dispatch(null, { ...f.withRows(release), orderId: null, orderNumber: null });
    await f.dispatch(f.withRows(release), f.withRows({ ...release, amount: '750.00' }));
    await f.dispatch(project, f.withRows(release), { excludeKeys: ['installment:2'] });
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    expect(f.tx.eventLog.findMany).not.toHaveBeenCalled();
  });

  it('keeps the status, pickup choice and dealer sharing instruction within the database limit', async () => {
    const f = fixture();
    const changedMessage = 'The status of your order #ORD-2 has changed to "Preparing for pickup".';
    await f.dispatch(project, { ...f.withRows({ ...release, title: 'Release materials – ' + 'material + '.repeat(30) }),
      shareWithCustomer: true }, { status: {
      changedMessage, message: 'Please choose Pickup or Delivery.', recipientId: project.ownerId,
      actionUrl: '/orders/2#pickup-delivery', actionLabel: 'Choose pickup or delivery', dedupeKey: 'status-fixture',
    } });
    const { message, actionUrl, actionLabel } = f.notifications.createAndSend.mock.calls[0][0];
    expect(message.startsWith(changedMessage)).toBe(true);
    for (const phrase of ['Release materials', '$1,250.00', 'Choose Pickup or Delivery', 'Share the payment link with your customer']) {
      expect(message).toContain(phrase);
    }
    expect(Array.from(message).length).toBeLessThanOrEqual(191);
    expect([actionUrl, actionLabel]).toEqual(['/orders/2#pickup-delivery', 'Choose pickup or delivery']);
  });
});
