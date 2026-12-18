import type { Estimate, InstallationJob, Payment, Prisma } from '@prisma/client';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { networkSnapshot } from '@/dealer-network/dealer-network';
import { PENDING_ORDER_REVIEW } from '@/payment-plans/payment-plan';
import {
  buildPaymentSchedule, scheduleAmounts, withCurrentPaymentPlan, type PaymentPlanReads,
} from '@/payment-plans/payment-schedule';
import { resolveNextPaymentRequest } from '@/payments/legacy-payment-option';
import { decimalAmount, paymentIsCovered } from '@/payments/payment-accounting';
import { hasEstimatePaymentHistory } from './estimate-lifecycle-policy';

type ListEstimate = Estimate & {
  status: { name: string };
  order: { status: { name: string } } | null;
  installationJob: (Pick<InstallationJob, 'status'> & {
    quotes: { version?: number; status: string }[];
  }) | null;
  payments: Payment[];
  materialRevisions: { id: number }[];
};

// Navigation only. Checkout still validates the payer, fulfillment, agreements,
// expiry and amounts. Never publish the billing schedule to a list viewer.
export async function estimatePaymentShortcut(
  db: Prisma.TransactionClient,
  reads: PaymentPlanReads,
  estimate: ListEstimate,
  viewer: AuthUser,
): Promise<'REVIEW' | 'CHECKOUT' | 'COPY_LINK' | null> {
  const network = networkSnapshot(estimate);
  const owner = viewer.id === estimate.idUser;
  const internal = estimate.dealerModeSnapshot === 'INTERNAL';
  const copy = owner && internal && viewer.role?.name === 'dealer' &&
    (!network || network.payerType === 'CUSTOMER');
  const payer = network ? network.payerType === 'ACCOUNT_OWNER' && network.billingAccountId === viewer.id
    : owner && !internal;
  if (!copy && !payer) return null;
  const job = estimate.installationJob?.status === 'CANCELED' ? null : estimate.installationJob;
  if (estimate.order) {
    // The Estimates list has always left post-order payments in Orders,
    // except the internal dealer's existing installation link.
    if (!copy || job?.status !== 'INSTALLATION_PAYMENT_PENDING' ||
        ['Canceled', 'Cancelled'].includes(estimate.order.status?.name)) return null;
  } else if (!['Active', PENDING_ORDER_REVIEW].includes(estimate.status?.name)) return null;
  if (estimate.status?.name === 'Canceled') return null;
  const deposit = job?.status === 'DEPOSIT_PAYMENT_PENDING';
  if (!deposit && estimate.materialRevisions?.length) return null;

  if (estimate.paymentPlanSnapshot && !deposit) {
    const prepared = await withCurrentPaymentPlan(db, estimate, reads);
    const schedule = buildPaymentSchedule(prepared);
    const next = schedule?.next;
    if (!next) {
      // A voluntary advance is not a new debt. Keep access to an open checkout
      // and the existing internal installation link when an advance is available.
      const advance = schedule?.fullBalance;
      if (!advance) return null;
      const pending = estimate.payments.some(p => p.type === 'INSTALLMENT' &&
        p.status === 'PENDING' && p.stripeSessionId && advance.sequences.includes(p.sequence));
      if (pending) return copy ? 'COPY_LINK' : 'REVIEW';
      return copy && job && ['PERMIT_PAYMENT_PENDING', 'PERMIT_PROCESSING',
        'MATERIAL_PAYMENT_PENDING', 'INSTALLATION_PAYMENT_PENDING'].includes(job.status)
        ? 'COPY_LINK' : null;
    }
    // Even a zero balance can still require confirmation of the first step.
    if (estimate.payments.some(p => p.type === 'INSTALLMENT' &&
        p.sequence === next.sequence && p.refundReviewPending)) return null;
    return copy ? 'COPY_LINK' : 'REVIEW';
  }

  const next = resolveNextPaymentRequest({
    status: estimate.status, installationJob: job,
    order: estimate.order ? { deliveries: [], extraCharges: [] } : null,
  });
  if (!next || (!copy && next.type !== 'MATERIAL')) return null;
  const sequence = next.type === 'INSTALLATION' ? job?.quotes[0]?.version : 1;
  const payment = estimate.payments.find(p => p.type === next.type && (p.sequence ?? 1) === sequence);
  if (payment?.refundReviewPending || paymentIsCovered(payment)) return null;
  if (next.type === 'MATERIAL') {
    if (estimate.order || estimate.status.name !== 'Active' || !estimate.units) return null;
    const amount = scheduleAmounts(estimate).material;
    if (!decimalAmount(amount).gt(0) && !decimalAmount(estimate.discountAmount).gt(0) && !estimate.manualDiscount)
      return null;
  }
  if (copy) return 'COPY_LINK';
  return viewer.role?.name === 'client' || !hasEstimatePaymentHistory(estimate.payments) ||
    estimate.payments.some(p => p.type === 'INSTALLMENT') ? 'REVIEW' : 'CHECKOUT';
}
