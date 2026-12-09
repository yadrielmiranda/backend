import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { NotificationsService } from '@/notifications/notifications.service';
import type { readInstallmentNoticeEligibility } from './installment-notice-eligibility';

type Snapshot = Awaited<ReturnType<typeof readInstallmentNoticeEligibility>>;
type Payable = NonNullable<Snapshot>;
type Charge = Payable['installments'][number];
export type InstallmentStatusNotice = {
  recipientId: number;
  actorId?: number;
  message: string;
  changedMessage: string;
  actionUrl: string;
  actionLabel: string;
  dedupeKey: string;
};
type Options = {
  status?: InstallmentStatusNotice;
  remeasurement?: InstallmentStatusNotice;
  excludeKeys?: string[];
};

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const messageLimit = 191; // Notification.message is VARCHAR(191) in the existing schema.

function paymentNotice(project: Payable, charges: Charge[], status?: InstallmentStatusNotice) {
  const reference = `Order #${project.orderNumber}`;
  const pickup = status?.actionUrl.endsWith('#pickup-delivery');
  const prefix = status ? status.changedMessage : `${reference}.`;
  const instruction = project.shareWithCustomer
    ? 'Share the payment link with your customer.'
    : 'Review and pay in the portal.';
  const nextAction = pickup ? `Choose Pickup or Delivery. ${instruction}` : instruction;
  // Use the row's complete title whenever it fits. Long schedule titles also contain
  // percentages and bases after the milestone name; the portal retains that detail.
  const price = (charge: Charge) => usd.format(Number(charge.amount));
  const format = (detail: string) => `${prefix} Now due: ${detail}. ${nextAction}`;
  let message = format(charges.map(c => `${c.title} (${price(c)})`).join(', '));
  if (Array.from(message).length > messageLimit) {
    message = format(charges.map(c => `${c.title.split(/\s+[\u2013\u2014]\s+/)[0]} (${price(c)})`).join(', '));
  }
  if (Array.from(message).length > messageLimit) {
    const amount = charges.reduce((sum, c) => sum.plus(c.amount), new Decimal(0));
    const total = usd.format(amount.toNumber());
    const title = charges.length > 1 ? `${charges.length} project payments` : charges[0].title.split(/\s+[–—]\s+/)[0];
    const room = messageLimit - Array.from(format(` ${total}`)).length;
    const subject = Array.from(title);
    const shortTitle = subject.length <= room ? title : subject.slice(0, Math.max(0, room - 1)).join('') + '…';
    message = format(`${shortTitle} ${total}`);
  }
  // Pickup/delivery selection has its own required action on the same order page.
  const first = charges[0];
  const sharedTarget = charges.every(c => c.actionUrl === first.actionUrl);
  return {
    message,
    actionUrl: pickup ? status.actionUrl : sharedTarget && first.actionUrl ? first.actionUrl : project.actionUrl,
    actionLabel: pickup ? status.actionLabel : project.shareWithCustomer
      ? 'Open order'
      : (sharedTarget && first.actionLabel ? first.actionLabel : 'Review and pay'),
  };
}

function remeasurementPaymentNotice(
  project: Payable,
  charge: Charge,
  ownerNotice: InstallmentStatusNotice,
  combined: boolean,
) {
  const amount = usd.format(Number(charge.amount));
  const confirmation = charge.confirmationOnly;
  const payment = project.shareWithCustomer
    ? confirmation
      ? `First order payment: ${amount}. Share the link so your customer can confirm.`
      : `First order payment now available: ${amount}. Share the link with your customer.`
    : confirmation
      ? `Your deposit covers the first order payment. Confirm the ${amount} balance.`
      : `Your first order payment of ${amount} is now available.`;
  const reference = `Estimate #${project.estimateNumber}`;
  const intro = combined ? ownerNotice.message : `Remeasurement for ${reference} is complete.`;
  let message = `${intro} ${payment}`;
  if (Array.from(message).length > messageLimit) {
    message = `${reference} remeasured. Measurements and prices unchanged; no approval needed. ${payment}`;
  }
  return {
    message,
    actionLabel: project.shareWithCustomer ? 'Open estimate' : confirmation ? 'Review and confirm' : 'Review and pay',
    actionUrl: charge.actionUrl ?? project.actionUrl,
  };
}

export async function sendNewInstallmentNotices(
  tx: Prisma.TransactionClient,
  notifications: NotificationsService,
  before: Snapshot,
  after: Snapshot,
  { status, remeasurement, excludeKeys = [] }: Options = {},
) {
  const ownerNotice = remeasurement ?? status;
  const existing = new Set([...(before?.installments ?? []).map(row => row.key), ...excludeKeys]);
  // Only the unchanged remeasurement can announce a first payment before order creation.
  const canAnnounce = after && (after.orderId || remeasurement);
  let charges = canAnnounce ? after.installments.filter(row => !existing.has(row.key)) : [];
  if (after && charges.length) {
    // Project mutations hold the estimate lock. Keep one durable marker per charge:
    // people can clear their inbox, and one combined notice can cover several rows.
    const prior = await tx.eventLog.findMany({
      where: { entityType: 'InstallmentNotice', entityId: after.estimateId, action: 'NOTIFY',
        message: { in: charges.map(row => row.key) } },
      select: { message: true },
    });
    const announced = new Set(prior.map(entry => entry.message));
    charges = charges.filter(row => !announced.has(row.key));
  }
  const combined = Boolean(after && charges.length && ownerNotice?.recipientId === after.recipientId);
  if (ownerNotice && !combined) {
    const { changedMessage, ...original } = ownerNotice;
    await notifications.createAndSend(original, tx);
  }
  if (!after || !charges.length) return;
  await notifications.createAndSend({
    recipientId: after.recipientId,
    notifyActor: true,
    ...(remeasurement ? remeasurementPaymentNotice(after, charges[0], remeasurement, combined)
      : paymentNotice(after, charges, combined ? status : undefined)),
    dedupeKey: combined ? ownerNotice!.dedupeKey : `estimate:${after.estimateId}:due:${charges[0].key}`,
  }, tx);
  await tx.eventLog.createMany({
    data: charges.map(row => ({
      action: 'NOTIFY', entityType: 'InstallmentNotice', entityId: after.estimateId, message: row.key,
    })),
  });
}
