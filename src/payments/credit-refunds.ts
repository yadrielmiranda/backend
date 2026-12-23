import { ConflictException, Logger } from '@nestjs/common';
import { CreditRefundRequest, Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import type { PrismaService } from '@/prisma/prisma.service';
import { transitionCreditRefund, type ReviewNotices } from './credit-refund-state';
import { cents } from './payment-accounting';
import { creditRefundReview, matchesCreditRefund, refreshPaymentAccounting } from './payment-ledger';

const logger = new Logger('CreditRefunds');
const receiptInclude = {
  payment: { select: { idEst: true, type: true, refundReviewPending: true } },
  allocations: { include: { refund: { select: { status: true } } } },
} satisfies Prisma.PaymentReceiptInclude;
type Receipt = Prisma.PaymentReceiptGetPayload<{ include: typeof receiptInclude }>;

// The admin operation already reserved the project's available material credit.
// Verify the actual cash receipt again, excluding any card surcharge and any
// new refunds imported during preflight, before authorizing a transfer.
function hasPrincipal(request: CreditRefundRequest, receipt: Receipt) {
  const used = receipt.allocations.reduce((total, row) =>
    ['failed', 'canceled'].includes(row.refund.status) ? total : total + cents(row.baseAmount), 0);
  return request.receiptId === receipt.id && request.estimateId === receipt.payment.idEst &&
    ['INSTALLMENT', 'MATERIAL'].includes(receipt.payment.type) && !receipt.payment.refundReviewPending &&
    cents(request.amount) > 0 && cents(request.amount) <= cents(receipt.baseAmount) - used;
}

// The admin attested to an already completed return outside Stripe. Keep this
// record and its reservation in the same transaction as the original decision.
export async function recordManualCreditRefund(
  tx: Prisma.TransactionClient,
  request: CreditRefundRequest,
): Promise<void> {
  const receipt = await tx.paymentReceipt.findUniqueOrThrow({
    where: { id: request.receiptId }, include: receiptInclude,
  });
  if (!request.manualReference?.trim() || request.status !== 'RESERVED' || request.stripeRefundId ||
      !receipt.sourceKey.startsWith('manual:') || receipt.stripeChargeId || receipt.stripePaymentIntentId ||
      receipt.stripeSessionId || !hasPrincipal(request, receipt)) {
    throw new ConflictException('The original manual receipt and refund reference must be verified.');
  }
  await tx.paymentRefund.create({
    data: {
      id: `manual:${request.id}`, amount: request.amount, currency: receipt.currency,
      status: 'succeeded', stripeCreatedAt: new Date(), ...creditRefundReview(request),
      allocations: { create: { receiptId: receipt.id, amount: request.amount, baseAmount: request.amount } },
    },
  });
  await transitionCreditRefund(tx, request, 'SUCCEEDED');
  await refreshPaymentAccounting(tx, receipt.paymentId);
}

// A worker can crash after Stripe receives the request and before we record
// the refund ID. Keep the same key and parameters on every retry. Stop before
// Stripe may prune the key (24h) and allow reconciliation only thereafter.
export const maxRetryAge = 20 * 60 * 60 * 1000;
const dispatchLease = 60 * 1000;
const lockEstimate = (tx: Prisma.TransactionClient, id: number) =>
  tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${id} FOR UPDATE`;

async function claim(prisma: PrismaService, item: CreditRefundRequest, chargeId: string, notices?: ReviewNotices) {
  return prisma.$transaction(async tx => {
    await lockEstimate(tx, item.estimateId);
    const request = await tx.creditRefundRequest.findUniqueOrThrow({
      where: { id: item.id }, include: { receipt: { include: receiptInclude }, lot: { select: { frozen: true } } },
    });
    if (request.stripeRefundId || !['RESERVED', 'PENDING'].includes(request.status)) return;
    const retry = request.status === 'PENDING';
    if (retry && Date.now() - request.updatedAt.getTime() < dispatchLease) return;
    const { receipt } = request;
    if (request.lot?.frozen || receipt.stripeChargeId !== chargeId || !receipt.stripePaymentIntentId ||
        request.manualReference || !hasPrincipal(request, receipt) ||
        Date.now() - request.createdAt.getTime() >= maxRetryAge) {
      await transitionCreditRefund(tx, request, retry ? 'REVIEW' : 'FAILED', undefined, notices);
      return;
    }
    if (retry) {
      await tx.creditRefundRequest.update({ where: { id: request.id }, data: { updatedAt: new Date() } });
    } else {
      await transitionCreditRefund(tx, request, 'PENDING');
    }
    return { ...request, status: 'PENDING', retry };
  });
}

async function dispatch(prisma: PrismaService, stripe: Stripe, item: CreditRefundRequest, chargeId: string, notices?: ReviewNotices) {
  const request = await claim(prisma, item, chargeId, notices);
  if (!request) return false;
  let refund: Stripe.Refund | undefined;
  try {
    refund = await stripe.refunds.create({
      charge: chargeId,
      amount: cents(request.amount),
      metadata: { creditRefundRequestId: request.id, creditRefundOperationId: request.operationId },
    }, { idempotencyKey: `project-credit-refund:${request.id}`, timeout: 15000, maxNetworkRetries: 0 });
  } catch (error) {
    // A timeout, a rate limit or a server error is not proof of failure. A
    // rejection after an ambiguous first attempt cannot release its funds.
    if (request.retry || !['StripeInvalidRequestError', 'StripeCardError'].includes(error?.type) ||
        ![400, 402, 404].includes(error?.statusCode) || error?.code === 'idempotency_key_in_use') {
      logger.warn(`Credit refund ${request.id} awaiting Stripe reconciliation.`);
      return true;
    }
  }
  await prisma.$transaction(async tx => {
    await lockEstimate(tx, request.estimateId);
    const current = await tx.creditRefundRequest.findUniqueOrThrow({ where: { id: request.id } });
    // An earlier webhook may already have applied the authoritative result.
    if (current.stripeRefundId || current.status !== 'PENDING') return;
    if (!refund) await transitionCreditRefund(tx, current, 'FAILED');
    else if (refund.id && matchesCreditRefund(current, refund, chargeId, request.receipt.currency)) {
      // Only ledger reconciliation may reduce the receipt or consume the
      // reservation, even when Stripe's immediate response says succeeded.
      await transitionCreditRefund(tx, current, 'PENDING', refund.id);
    } else await transitionCreditRefund(tx, current, 'REVIEW', undefined, notices);
  });
  return true;
}

// Called after the authorization transaction and by the reconciliation worker.
// No remote mutation inside a retryable database transaction.
export async function submitCreditRefunds(
  prisma: PrismaService, stripe: Stripe, operationId: string, syncCharge: (id: string) => Promise<void>,
  notices?: ReviewNotices,
): Promise<void> {
  const requests = await prisma.creditRefundRequest.findMany({
    where: { operationId, status: { in: ['RESERVED', 'PENDING', 'REVIEW'] }, receipt: { stripeChargeId: { not: null } } },
    include: { receipt: { select: { stripeChargeId: true } } },
    orderBy: { id: 'asc' },
  });
  if (!requests.length) return;
  try {
    // An unrecorded external refund on a different installment can also
    // consume the surplus. Synchronize every project source before sending.
    const sources = requests.some(item => item.status !== 'REVIEW' && !item.stripeRefundId)
      ? await prisma.paymentReceipt.findMany({
        where: {
          payment: { idEst: { in: [...new Set(requests.map(r => r.estimateId))] }, type: { in: ['INSTALLMENT', 'MATERIAL'] } },
          stripeChargeId: { not: null },
        },
        select: { stripeChargeId: true },
      }) : [];
    for (const chargeId of new Set([...sources, ...requests.map(r => r.receipt)].map(r => r.stripeChargeId))) {
      await syncCharge(chargeId);
    }
    for (const item of requests) {
      if (item.stripeRefundId || item.status === 'REVIEW') continue;
      if (await dispatch(prisma, stripe, item, item.receipt.stripeChargeId, notices)) {
        await syncCharge(item.receipt.stripeChargeId);
      }
    }
  } catch {
    // A persistent failure reading Stripe can also prevent claim() from
    // retiring an expired attempt. Move it to review without releasing it.
    for (const item of requests) {
      if (item.status !== 'PENDING' || item.stripeRefundId ||
          Date.now() - item.createdAt.getTime() < maxRetryAge) continue;
      await prisma.$transaction(async tx => {
        await lockEstimate(tx, item.estimateId);
        const current = await tx.creditRefundRequest.findUniqueOrThrow({ where: { id: item.id } });
        if (current.status === 'PENDING' && !current.stripeRefundId &&
            Date.now() - current.updatedAt.getTime() >= dispatchLease) {
          await transitionCreditRefund(tx, current, 'REVIEW', undefined, notices);
        }
      });
    }
    // Keep the durable decision. The scheduled worker will resume with fresh
    // receipt state and the identical idempotency keys.
    logger.warn(`Credit refund operation ${operationId} awaiting reconciliation.`);
  }
  // Keep long-running bank refunds from starving newer work in the worker's
  // oldest-first batch. Never change the lease of an unacknowledged dispatch.
  const acknowledged = requests.filter(r => r.stripeRefundId && r.status === 'PENDING');
  if (acknowledged.length) {
    await prisma.creditRefundRequest.updateMany({
      where: { id: { in: acknowledged.map(r => r.id) }, status: 'PENDING' },
      data: { updatedAt: new Date() },
    });
  }
}
