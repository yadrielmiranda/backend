import { DeliveryStatus, DeliveryType, type OrderFulfillmentMethod, PaymentStatus, type InstallationJob } from '@prisma/client';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { isPrivileged } from '@/auth/utils/is-privileged';
import { isInstallationCanceled } from '@/installation/installation-flow-policy';
import { paidPrincipal, type AccountedPayment } from '@/payments/payment-accounting';

export type DeliveryToPickupBlockReason =
  | 'NOT_STANDARD'
  | 'NOT_AWAITING_PAYMENT'
  | 'ACTIVE_CHECKOUT'
  | 'ALREADY_PAID';

type DeliveryPaymentState = {
  type: DeliveryType;
  status: DeliveryStatus;
  paidAt?: Date | null;
  scheduledFor?: Date | null;
  payment?: AccountedPayment & {
    status: PaymentStatus;
    stripeSessionId?: string | null;
  } | null;
};

type PickupOrder<T extends DeliveryPaymentState = DeliveryPaymentState> = {
  userId: number;
  status: { name: string };
  fulfillmentMethod: OrderFulfillmentMethod;
  estimate: { installationJob: Pick<InstallationJob, 'status' | 'canceledAt'> | null };
  estimateFulfillment?: unknown;
  deliveries: T[];
};

export function pickupSelectionBlockReason(
  order: PickupOrder,
  actor: AuthUser,
  method: 'CUSTOMER_PICKUP' | 'FACTORY_PICKUP',
) {
  const staff = isPrivileged(actor);
  if (!staff && actor.id !== order.userId) return 'NOT_OWNER';
  if (!['Preparing for pickup', 'Ready to pick up'].includes(order.status?.name)) return 'STAGE';
  if (method === 'FACTORY_PICKUP' && actor.role?.name !== 'admin') return 'FACTORY_ONLY';
  if (method === 'CUSTOMER_PICKUP' && order.fulfillmentMethod === 'FACTORY_PICKUP' && !staff) return 'STAFF_ONLY';
  const job = order.estimate.installationJob;
  if (job && !isInstallationCanceled(job)) return 'INSTALLATION';
  if (order.deliveries.filter(item => item.status !== DeliveryStatus.CANCELED).length > 1) return 'MULTIPLE';
  return null;
}

// Orders created before fulfillment selection keep their original pickup policy.
export function acceptedDeliveryProtection(delivery: DeliveryPaymentState, managed: boolean) {
  if (!managed) return null;
  if (delivery.payment && paidPrincipal(delivery.payment).gt(0)) return 'PARTIALLY_PAID';
  if (delivery.scheduledFor) return 'SCHEDULED';
  return null;
}

/**
 * A standard delivery may be replaced by pickup only before funds are paid and
 * while no Stripe checkout is active. Canceled, expired and failed attempts do
 * not lock the fulfillment choice.
 */
export function deliveryToPickupBlockReason(
  delivery: DeliveryPaymentState,
): DeliveryToPickupBlockReason | null {
  if (delivery.type !== DeliveryType.STANDARD) return 'NOT_STANDARD';

  if (delivery.paidAt || delivery.payment?.status === PaymentStatus.PAID) {
    return 'ALREADY_PAID';
  }

  if (delivery.payment?.status === PaymentStatus.REFUNDED) {
    return 'ALREADY_PAID';
  }

  if (delivery.status !== DeliveryStatus.PAYMENT_DUE) {
    return 'NOT_AWAITING_PAYMENT';
  }

  if (
    delivery.payment?.status === PaymentStatus.PENDING &&
    Boolean(delivery.payment.stripeSessionId)
  ) {
    return 'ACTIVE_CHECKOUT';
  }

  return null;
}

// Only expose a permitted action, never the amount paid or the saved selection.
export function deliveryPickupActions<T extends DeliveryPaymentState>(
  order: PickupOrder<T>,
  actor: AuthUser,
  canSeeSelection: boolean,
) {
  if (!order.deliveries?.length) return [];
  const blocked = pickupSelectionBlockReason(order, actor, 'CUSTOMER_PICKUP');
  const managed = Boolean(order.estimateFulfillment);
  return order.deliveries.map(delivery => {
    if (delivery.status === DeliveryStatus.CANCELED || delivery.type !== DeliveryType.STANDARD)
      return { ...delivery, pickupAction: null };
    const reason = deliveryToPickupBlockReason(delivery);
    const protection = acceptedDeliveryProtection(delivery, managed);
    const review = canSeeSelection && managed && (protection || reason === 'ALREADY_PAID' ||
      reason === 'NOT_AWAITING_PAYMENT');
    const pickupAction = review ? 'TEAM_REVIEW' as const : blocked || protection ? null
      : reason === 'ACTIVE_CHECKOUT' ? 'CANCEL_CHECKOUT' as const
      : reason === null ? 'AVAILABLE' as const : null;
    return { ...delivery, pickupAction };
  });
}
