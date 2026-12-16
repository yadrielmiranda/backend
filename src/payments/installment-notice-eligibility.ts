import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { PaymentType, Prisma } from '@prisma/client';
import { getAgreementPaymentRequirement } from '@/contracts/agreement-payment';
import { billingAccountId, canAccessOwner, networkSnapshot, type NetworkSnapshot } from '@/dealer-network/dealer-network';
import { accountNetworkBlocked, estimateNewBusinessBlocked } from '@/dealer-network/network-access';
import { assertClientDeliveryDecision } from '@/deliveries/client-delivery-decision';
import { calculateEstimateDiscount } from '@/estimates/discounts/estimate-discount';
import { assertCompleteEstimateCustomer } from '@/estimates/estimate-customer-details';
import { CANCELED_ESTIMATE } from '@/estimates/estimate-lifecycle-policy';
import { checkoutEstimateInclude, getCheckoutPaymentContext } from '@/installation/checkout-payment-context';
import { hasStartedInstallationPayment } from '@/installation/installation-flow-policy';
import { buildPaymentSchedule, scheduleInclude, withCurrentPaymentPlan } from '@/payment-plans/payment-schedule';
import { checkoutPromotionExpiry } from '@/promotions/promotion-pricing';
import { publicPaymentTitle, resolveNextPaymentRequest } from './legacy-payment-option';
import { canCollectInstallmentBalance, hasRefundHistory, paymentIsCovered, remainingRefundBalance } from './payment-accounting';

const include = {
  ...checkoutEstimateInclude,
  materialRevisions: scheduleInclude.materialRevisions,
  installationJob: scheduleInclude.installationJob,
  order: { include: { ...checkoutEstimateInclude.order.include, extraCharges: true } },
} satisfies Prisma.EstimateInclude;

type NoticeEstimate = Prisma.EstimateGetPayload<{ include: typeof include }>;
type PaymentItem = { type: PaymentType; sequence: number };
export type InstallmentNoticeRow = {
  key: string;
  sequence: number;
  title: string;
  amount: string;
  actionUrl?: string;
  actionLabel?: string;
  confirmationOnly?: boolean;
};
export type InstallmentNoticeEligibility = {
  estimateId: number;
  estimateNumber: string;
  orderId: number | null;
  orderNumber: string | null;
  ownerId: number;
  recipientId: number;
  shareWithCustomer: boolean;
  actionUrl: string;
  installments: InstallmentNoticeRow[];
};

function expectedCheckoutBlock(error: unknown) {
  return error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException;
}

function verifiedBillingSnapshot(estimate: NoticeEstimate, network: NetworkSnapshot) {
  const { nodes, billingIndex, payerType } = network;
  if (nodes.some(node => !node || !Number.isSafeInteger(node.id) || node.id <= 0 || !['INTERNAL', 'EXTERNAL'].includes(node.mode)) ||
      new Set(nodes.map(node => node.id)).size !== nodes.length || nodes.at(-1)?.id !== estimate.idUser ||
      nodes.at(-1)?.mode !== (estimate.dealerModeSnapshot ?? 'EXTERNAL') ||
      (nodes[1].mode === 'INTERNAL' && nodes[0].mode !== 'INTERNAL') ||
      (nodes.length === 3 && nodes[2].mode !== 'EXTERNAL')) return false;
  const firstExternal = nodes.findIndex(node => node.mode === 'EXTERNAL');
  if (billingIndex !== (firstExternal < 0 ? nodes.length : firstExternal) ||
      payerType !== (firstExternal < 0 ? 'CUSTOMER' : 'ACCOUNT_OWNER')) return false;
  if (payerType === 'ACCOUNT_OWNER' && (!network.payer || typeof network.payer !== 'object' || Array.isArray(network.payer) ||
      !['string', 'number'].includes(typeof network.billingTaxRate))) return false;
  const taxRate = payerType === 'CUSTOMER' ? estimate.customerTaxRate : network.billingTaxRate;
  if (estimate.networkBillingPriceT == null || taxRate == null) return false;
  try {
    const rate = new Prisma.Decimal(String(taxRate));
    const price = new Prisma.Decimal(String(estimate.networkBillingPriceT));
    return rate.isFinite() && rate.gte(0) && rate.lte(1) && price.isFinite() && !price.isNegative();
  } catch {
    return false;
  }
}

async function recipientForEstimate(tx: Prisma.TransactionClient, estimate: NoticeEstimate) {
  let network: ReturnType<typeof networkSnapshot>;
  try {
    network = networkSnapshot(estimate);
  } catch (error) {
    if (error instanceof BadRequestException) return null;
    throw error;
  }
  if (network && !verifiedBillingSnapshot(estimate, network)) return null;
  const recipientId = billingAccountId(estimate);
  if (!Number.isSafeInteger(recipientId) || recipientId < 1) return null;
  const shareWithCustomer = network ? network.payerType === 'CUSTOMER' : estimate.dealerModeSnapshot === 'INTERNAL';
  if (shareWithCustomer && (estimate.user?.role?.name !== 'dealer' || recipientId !== estimate.idUser)) return null;
  // The public route is available for internal estimates only. The signed-in checkout rejects them.
  if (shareWithCustomer !== (estimate.dealerModeSnapshot === 'INTERNAL')) return null;
  const account = recipientId === estimate.idUser ? estimate.user : await tx.user.findUnique({
    where: { id: recipientId },
    select: { id: true, parentDealerId: true, isActive: true, deletedAt: true, role: { select: { name: true } } },
  });
  if (!account || await accountNetworkBlocked(tx, account)) return null;
  if (recipientId !== estimate.idUser && (account.role.name !== 'dealer' ||
    !await canAccessOwner(tx, estimate.idUser, { id: recipientId, role: { name: 'dealer' } }))) return null;
  return { recipientId, shareWithCustomer };
}

type Candidate = { type: PaymentType; sequence?: number; title?: string; amount?: string; confirmationOnly?: boolean };

function candidatePayments(estimate: NoticeEstimate, schedule: ReturnType<typeof buildPaymentSchedule>, afterRemeasurement: boolean) {
  if (afterRemeasurement) {
    // Only the first order submission after an unchanged remeasurement can require a $0 confirmation.
    if (estimate.order || !estimate.installationJob || estimate.installationJob.status === 'CANCELED') return [];
    if (!schedule) {
      const next = resolveNextPaymentRequest(estimate);
      return next?.type === 'MATERIAL' ? [next as Candidate] : [];
    }
    const row = schedule.next;
    if (!row || row.sequence !== schedule.initialSequence || row.milestone !== 'ORDER' || schedule.orderReviewPending) return [];
    const confirmationOnly = Number(row.balance) === 0 && Number(row.credit) > 0 && Number(schedule.depositPaid) > 0;
    if (!confirmationOnly && (row.status !== 'DUE' || !(Number(row.balance) > 0))) return [];
    return [{ type: PaymentType.INSTALLMENT, sequence: row.sequence, title: row.title, amount: row.balance, confirmationOnly }];
  }
  const candidates: Candidate[] = [];
  if (estimate.installationJob?.status === 'DEPOSIT_PAYMENT_PENDING') {
    candidates.push({ type: PaymentType.INSTALLATION_DEPOSIT });
  } else if (schedule) {
    // Both payment cards offer a single next installment; the full-balance option also includes advances.
    const row = schedule.next;
    if (row?.status === 'DUE' && Number(row.balance) > 0) {
      candidates.push({ type: PaymentType.INSTALLMENT, sequence: row.sequence, title: row.title, amount: row.balance });
    }
  } else {
    const next = resolveNextPaymentRequest(estimate);
    if (next && next.type !== 'DELIVERY' && next.type !== 'EXTRA') candidates.push(next);
  }
  for (const delivery of estimate.order?.deliveries ?? []) {
    if (delivery.status === 'PAYMENT_DUE') candidates.push({ type: PaymentType.DELIVERY, sequence: delivery.sequence });
  }
  for (const extra of estimate.order?.extraCharges ?? []) {
    if (extra.status === 'PAYMENT_DUE') candidates.push({ type: PaymentType.EXTRA, sequence: extra.sequence });
  }
  for (const payment of estimate.payments) {
    if (payment.type !== 'INSTALLMENT' && hasRefundHistory(payment) && remainingRefundBalance(payment).gt(0) &&
      (!schedule || payment.type === 'DELIVERY' || payment.type === 'EXTRA')) {
      candidates.push({ type: payment.type, sequence: payment.sequence });
    }
  }
  return candidates;
}

// This legacy editor prices the material from the displayed owner pieces. A distinct billing
// account can have a different price in checkout. Only announce an amount the payer will see.
async function legacyMaterialDisplayMatches(tx: Prisma.TransactionClient, estimate: NoticeEstimate, due: string) {
  const discount = calculateEstimateDiscount(estimate, estimate.installationJob);
  const round = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
  let material: number;
  if (discount) {
    material = Number(discount.material.total);
  } else {
    const pieces = await tx.piece.findMany({ where: { idEst: estimate.id, idProd: { gt: 0 } }, select: { price: true, qty: true } });
    if (!pieces.length || estimate.taxRate == null) return false;
    const subtotal = pieces.reduce((sum, piece) => round(sum + round(round(Number(piece.price)) * piece.qty)), 0);
    material = round(subtotal + round(subtotal * Number(estimate.taxRate)));
  }
  const city = Number(discount?.city.total ?? estimate.installationJob?.permit?.cityFee ?? 0);
  return round(material + city).toFixed(2) === due;
}

/** Read-only. Completing rows represent the immediately preceding state of the very checkout being confirmed. */
export async function readInstallmentNoticeEligibility(
  tx: Prisma.TransactionClient,
  estimateId: number,
  completing: readonly PaymentItem[] = [],
  options: { includePreOrder?: boolean; afterRemeasurement?: boolean } = {},
): Promise<InstallmentNoticeEligibility | null> {
  const includePreOrder = options.includePreOrder || options.afterRemeasurement;
  const estimate = await tx.estimate.findUnique({
    where: { id: estimateId, ...(!includePreOrder && { order: { isNot: null } }) }, include,
  });
  if (!estimate || (!estimate.order && !includePreOrder)) return null;
  const recipient = await recipientForEstimate(tx, estimate);
  if (!recipient) return null;
  const order = estimate.order;
  const result: InstallmentNoticeEligibility = {
    estimateId, estimateNumber: estimate.number, orderId: order?.id ?? null, orderNumber: order?.number ?? null,
    ownerId: estimate.idUser, ...recipient, installments: [],
    actionUrl: order ? `/orders/${order.id}#estimate-payment` : `/estimates/${estimateId}/edit#estimate-payment`,
  };
  if (estimate.status?.name === CANCELED_ESTIMATE || await estimateNewBusinessBlocked(tx, estimate)) return result;
  if (recipient.shareWithCustomer && estimate.publicTokenEnabled === false) return result;
  try {
    checkoutPromotionExpiry(estimate);
  } catch (error) {
    if (expectedCheckoutBlock(error)) return result;
    throw error;
  }

  const schedule = buildPaymentSchedule(await withCurrentPaymentPlan(tx, estimate));
  const job = estimate.installationJob?.status === 'CANCELED' ? null : estimate.installationJob;
  const token = estimate.publicToken || estimate.publicTotalToken;
  let contractAllowsPayment: boolean | undefined;
  const candidates = candidatePayments(estimate, schedule, Boolean(options.afterRemeasurement));

  for (const candidate of candidates) {
    const { type } = candidate;
    try {
      if (estimate.materialRevisions?.length && (type === 'MATERIAL' || type === 'PERMIT' || type === 'INSTALLATION' || type === 'INSTALLMENT')) continue;
      if (type === 'INSTALLATION_DEPOSIT') {
        if (job?.installationAddressConfirmedAt === null && !hasStartedInstallationPayment(estimate.payments)) continue;
        assertCompleteEstimateCustomer(estimate, 'deposit');
      } else {
        if (job && (job.dealerMeasurementsAcceptedAt || type === 'INSTALLMENT')) assertCompleteEstimateCustomer(estimate, 'installation-payment');
        if (recipient.shareWithCustomer) {
          if (contractAllowsPayment === undefined) {
            contractAllowsPayment = token
              ? (await getAgreementPaymentRequirement(tx, estimateId, token)).satisfied
              : !(await tx.estimateAgreement.findFirst({ where: { estimateId }, select: { id: true } }));
          }
          if (!contractAllowsPayment) continue;
        }
      }
      if (!job && !order && !estimate.fulfillment && estimate.user.role.name === 'client' && (type === 'MATERIAL' || type === 'INSTALLMENT')) {
        await assertClientDeliveryDecision(estimateId, tx);
      }
      const preview = candidate.amount === undefined ? await getCheckoutPaymentContext(
        estimateId, type, candidate.sequence, undefined, { id: recipient.recipientId }, tx, { preview: true }, estimate,
      ) : null;
      const sequence = preview?.paymentSequence ?? candidate.sequence!;
      const amount = preview?.baseAmount.toFixed(2) ?? candidate.amount!;
      if (!(Number(amount) > 0) && !candidate.confirmationOnly) continue;
      if (options.afterRemeasurement && type === 'MATERIAL' && recipient.recipientId !== estimate.idUser &&
        !await legacyMaterialDisplayMatches(tx, estimate, amount)) continue;
      const payment = estimate.payments.find(p => p.type === type && p.sequence === sequence);
      if (payment?.refundReviewPending) continue;
      if (payment?.status === 'PENDING' && !completing.some(p => p.type === type && p.sequence === sequence)) continue;
      if (payment && (payment.status === 'PAID' || payment.status === 'REFUNDED')) {
        if (type !== 'INSTALLMENT' && paymentIsCovered(payment)) continue;
        if (!hasRefundHistory(payment) && !(type === 'INSTALLMENT' &&
            canCollectInstallmentBalance(payment, Boolean(schedule?.installationCanceled)))) continue;
      }
      const key = `${type.toLowerCase()}:${sequence}`;
      if (result.installments.some(row => row.key === key)) continue;
      result.installments.push({
        key, sequence, title: candidate.title ?? publicPaymentTitle(type, sequence), amount,
        ...(candidate.confirmationOnly && { confirmationOnly: true }),
        ...((type === 'DELIVERY' || type === 'EXTRA' || (type === 'INSTALLATION' && !(recipient.shareWithCustomer && estimate.dealerNetworkSnapshot))) && order ? { actionUrl: `/orders/${order.id}#order-additional-payments` } : {}),
      });
    } catch (error) {
      if (!expectedCheckoutBlock(error)) throw error;
    }
  }
  return result;
}
