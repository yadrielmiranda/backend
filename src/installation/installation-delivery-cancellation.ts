import { ConflictException } from '@nestjs/common';
import { DeliveryStatus, DeliveryType, OrderFulfillmentMethod, PaymentStatus, Prisma, type Payment } from '@prisma/client';
import { estimatePaymentLockSelect, hasEstimatePaymentHistory } from '@/estimates/estimate-lifecycle-policy';
import type { CancelInstallationDto } from './dto/installation-workflow.dto';

export const cancellationOrderSelect = {
  id: true, status: { select: { name: true } },
  fulfillmentMethod: true, fulfillmentSelectedAt: true, pickupCompletedAt: true,
  deliveries: {
    select: {
      id: true, sequence: true, type: true, status: true, total: true, updatedAt: true,
      canceledAt: true, completedAt: true, paidAt: true, scheduledFor: true,
      payment: { select: { ...estimatePaymentLockSelect, stripePaymentIntentId: true } },
    },
  },
} satisfies Prisma.OrderSelect;

export type CancellationOrder = Prisma.OrderGetPayload<{ select: typeof cancellationOrderSelect }>;
export type CancellationPayment = Pick<Payment,
  'status' | 'stripeSessionId' | 'stripePaymentIntentId' | 'type' | 'sequence' | 'deliveryId'>;
type Confirmation = CancelInstallationDto['installationDeliveryCancellation'];
type DeliveryChange =
  | { action: 'keep' | 'review' }
  | { action: 'reset'; confirmation: Confirmation | null };

// The installation appointment fulfills the override. A separate pre-delivery
// has its own schedule and must survive cancellation of the installation.
export function installationDeliveryChange(
  order: CancellationOrder | null,
  payments: CancellationPayment[],
): DeliveryChange {
  if (!order) return { action: 'keep' };
  const active = order.deliveries.filter(d =>
    d.status !== DeliveryStatus.CANCELED && d.type !== DeliveryType.REDELIVERY);
  const override = active.find(d => d.type === DeliveryType.INSTALLATION_OVERRIDE);
  const usesInstallation = order.fulfillmentMethod === OrderFulfillmentMethod.INSTALLATION_DELIVERY &&
    ['Preparing for pickup', 'Ready to pick up'].includes(order.status.name) && !order.pickupCompletedAt;

  if (!override) {
    return usesInstallation && !active.length ? { action: 'reset', confirmation: null } : { action: 'keep' };
  }
  const payment = override.payment;
  // Older payments can be identified by sequence even if their delivery link is missing.
  const unmatchedPayment = payments.some(p => p.type === 'DELIVERY' &&
    p.sequence === override.sequence && p.deliveryId !== override.id);
  if (!usesInstallation || active.length !== 1 || override.status !== DeliveryStatus.PAYMENT_DUE ||
      override.paidAt || override.scheduledFor || override.completedAt || override.canceledAt || unmatchedPayment ||
      (payment && (payment.status === PaymentStatus.PENDING ||
        (payment.stripePaymentIntentId && !payment.stripeSessionId) || hasEstimatePaymentHistory([payment])))) {
    return { action: 'review' };
  }
  return {
    action: 'reset',
    confirmation: {
      deliveryId: override.id, amount: override.total.toFixed(2), updatedAt: override.updatedAt.toISOString(),
    },
  };
}

export const deliveryCancellationChanged = () => new ConflictException(
  'The delivery changed. Refresh the installation and review the cancellation again.',
);

// Called only under the estimate and order locks. The submitted values are
// evidence of the charge shown in the dialog, never the source of its price.
export async function cancelInstallationDelivery(
  tx: Prisma.TransactionClient,
  order: CancellationOrder | null,
  payments: CancellationPayment[],
  confirmed: Confirmation,
  canceledAt: Date,
) {
  const change = installationDeliveryChange(order, payments);
  if (change.action === 'review') {
    throw new ConflictException('Review the delivery charge with company staff before canceling this installation.');
  }
  const charge = change.action === 'reset' ? change.confirmation : null;
  if (confirmed?.deliveryId !== charge?.deliveryId || confirmed?.amount !== charge?.amount ||
      confirmed?.updatedAt !== charge?.updatedAt) {
    throw deliveryCancellationChanged();
  }
  if (change.action !== 'reset') return null;

  if (charge) {
    const canceled = await tx.orderDelivery.updateMany({
      where: {
        id: charge.deliveryId, orderId: order.id, type: DeliveryType.INSTALLATION_OVERRIDE,
        status: DeliveryStatus.PAYMENT_DUE, updatedAt: new Date(charge.updatedAt),
        paidAt: null, scheduledFor: null, completedAt: null, canceledAt: null,
      },
      data: { status: DeliveryStatus.CANCELED, canceledAt },
    });
    if (canceled.count !== 1) throw deliveryCancellationChanged();
  }
  const reset = await tx.order.updateMany({
    where: {
      id: order.id, fulfillmentMethod: OrderFulfillmentMethod.INSTALLATION_DELIVERY,
      fulfillmentSelectedAt: order.fulfillmentSelectedAt, pickupCompletedAt: null,
    },
    data: { fulfillmentMethod: OrderFulfillmentMethod.UNDECIDED, fulfillmentSelectedAt: null },
  });
  if (reset.count !== 1) throw deliveryCancellationChanged();
  return { orderId: order.id, charge };
}
