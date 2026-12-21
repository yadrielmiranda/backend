import { ConflictException } from '@nestjs/common';
import { hasRetainedInstallationDeposit } from '@/payment-plans/payment-plan';
import {
  type AccountedPayment, hasRefundHistory, appliedPrincipal, paymentIsCovered,
} from '@/payments/payment-accounting';

type ProjectPayment = AccountedPayment & {
  type: string;
  installationJobId?: number | null;
  stripeSessionId?: string | null;
};

type Project = {
  status: { name: string };
  order?: unknown;
  expiresAt?: Date | null;
  promotionLockedAt?: Date | null;
  manualDiscount?: unknown;
  paymentPlanSnapshot?: unknown;
  installationJob?: { id: number; status: string; canceledAt?: Date | null; permit?: unknown } | null;
  payments: ProjectPayment[];
};

function belongsToCurrentInstallation(estimate: Project, payment: ProjectPayment) {
  const job = estimate.installationJob;
  return job != null && job.status !== 'CANCELED' && payment.installationJobId === job.id &&
    !hasRetainedInstallationDeposit(estimate);
}

function hasCoveredPrincipal(payment: ProjectPayment) {
  return appliedPrincipal(payment).gt(0) && paymentIsCovered(payment);
}

export function hasConfirmedProjectPayment(estimate: Project) {
  return estimate.payments.some(payment => {
    // An installment can be PENDING again while still carrying a confirmed partial receipt.
    if (payment.type === 'MATERIAL' || payment.type === 'INSTALLMENT')
      return !payment.refundReviewPending && appliedPrincipal(payment).gt(0);
    // Before installment plans, a separate permit could be the first payment
    // when the dealer supplied the measurements and the deposit was waived.
    const standalonePermit = payment.type === 'PERMIT' && !estimate.paymentPlanSnapshot &&
      estimate.installationJob?.permit != null && estimate.installationJob.canceledAt == null;
    return (payment.type === 'INSTALLATION_DEPOSIT' || standalonePermit) &&
      belongsToCurrentInstallation(estimate, payment) && hasCoveredPrincipal(payment);
  });
}

// Checkout can still reconcile existing charges even when they do not authorize a signature.
function hasExistingCharge(estimate: Project) {
  return estimate.payments.some(payment => {
    if (payment.type === 'MATERIAL' || payment.type === 'INSTALLMENT')
      return hasRefundHistory(payment);
    if (!['INSTALLATION_DEPOSIT', 'PERMIT'].includes(payment.type) ||
        !belongsToCurrentInstallation(estimate, payment)) return false;
    return hasRefundHistory(payment) || (payment.type === 'PERMIT' && hasCoveredPrincipal(payment));
  });
}

export function firstPaymentExpiresAt(estimate: Project): Date | null {
  if (estimate.order || estimate.status?.name !== 'Active' || !estimate.expiresAt) return null;
  const discount = estimate.manualDiscount as { lockedAt?: string } | null;
  if (estimate.promotionLockedAt || discount?.lockedAt ||
      hasConfirmedProjectPayment(estimate) || hasExistingCharge(estimate)) return null;
  return estimate.expiresAt;
}

export function firstPaymentExpired(estimate: Project, now = Date.now()) {
  if (!estimate.order && estimate.status?.name === 'Expired') return true;
  const deadline = firstPaymentExpiresAt(estimate);
  return deadline != null && +new Date(deadline) <= now;
}

export function estimateExpiredError() {
  return new ConflictException({
    code: 'ESTIMATE_EXPIRED',
    message: 'This estimate has expired. Recalculate it before starting a new payment.',
  });
}

// Keep pending sessions reachable for resumption or reconciliation, never as
// proof of payment. The actual session and selection are checked by PaymentsService.
export function hasPendingCheckout(estimate: Project) {
  return estimate.payments.some(payment => payment.status === 'PENDING' && payment.stripeSessionId);
}

export function assertNewPaymentAllowed(estimate: Project) {
  if (firstPaymentExpired(estimate)) throw estimateExpiredError();
}
