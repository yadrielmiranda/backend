import { ConflictException } from '@nestjs/common';
import { CreditRefundRequest, PaymentStatus, Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import { transitionCreditRefund, type ReviewNotices } from './credit-refund-state';
import { cents, distributeCents } from './payment-accounting';
import { stripePaymentMethod } from './stripe-payment-method';

const activeRefund = (status: string) =>
  ['pending', 'requires_action', 'succeeded'].includes(status);
const money = (value: number) => new Prisma.Decimal(value).div(100);
type Payment = Prisma.PaymentGetPayload<{}>;

export async function recordStripeReceipt(
  tx: Prisma.TransactionClient,
  payment: Payment,
  charge: Stripe.Charge,
  sessionId: string,
) {
  const method = stripePaymentMethod(charge);
  const intentId =
    typeof charge.payment_intent === 'string'
      ? charge.payment_intent
      : charge.payment_intent?.id;
  if (!intentId) throw new Error('Stripe charge has no PaymentIntent.');
  await tx.paymentReceipt.upsert({
    where: { sourceKey: `stripe:${charge.id}:${payment.id}` },
    create: {
      sourceKey: `stripe:${charge.id}:${payment.id}`,
      paymentId: payment.id,
      stripeChargeId: charge.id,
      stripePaymentIntentId: intentId,
      stripeSessionId: sessionId,
      ...(payment.processingCostSnapshot != null
        ? { processingCostSnapshot: payment.processingCostSnapshot as Prisma.InputJsonValue }
        : {}),
      amount: payment.amount,
      baseAmount: payment.baseAmount,
      surchargeAmount: payment.surchargeAmount,
      currency: payment.currency,
      // A reopened installment may still carry a different payment's timestamp.
      // This new receipt belongs to the verified Stripe charge, including on a replay.
      paidAt: new Date(charge.created * 1000),
      ...method,
    },
    // Los importes del recibo original nunca se sobrescriben durante una repetición.
    update: method,
  });
  await tx.payment.update({
    where: { id: payment.id },
    data: {
      ...(payment.stripeSessionId === sessionId ? method : {}),
      originalBaseAmount: payment.originalBaseAmount ?? payment.baseAmount,
    },
  });
}

export async function recordManualReceipt(
  tx: Prisma.TransactionClient,
  payment: Payment,
  sourceKey: string,
) {
  await tx.paymentReceipt.create({
    data: {
      sourceKey,
      paymentId: payment.id,
      ...(payment.processingCostSnapshot != null
        ? { processingCostSnapshot: payment.processingCostSnapshot as Prisma.InputJsonValue }
        : {}),
      amount: payment.amount,
      baseAmount: payment.baseAmount,
      surchargeAmount: payment.surchargeAmount,
      currency: payment.currency,
      paymentMethod: payment.paymentMethod,
      paymentMethodLabel: payment.paymentMethodLabel,
      paidAt: payment.paidAt!,
      manualReference: payment.manualReference,
      manualNote: payment.manualNote,
      recordedById: payment.recordedById,
    },
  });
  if (payment.originalBaseAmount == null)
    await tx.payment.update({
      where: { id: payment.id },
      data: { originalBaseAmount: payment.baseAmount },
    });
  await refreshPaymentAccounting(tx, payment.id);
}

export async function refreshPaymentAccounting(
  tx: Prisma.TransactionClient,
  paymentId: number,
) {
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    include: {
      receipts: { include: { allocations: { include: { refund: true } } } },
    },
  });
  if (!payment.receipts.length) return payment;
  let received = 0,
    refunded = 0,
    refundedPrincipal = 0,
    credit = 0,
    reviewAmount = 0;
  let review = false;
  for (const receipt of payment.receipts) {
    received += cents(receipt.baseAmount);
    for (const allocation of receipt.allocations) {
      const refund = allocation.refund;
      if (refund.status === 'succeeded') {
        refunded += cents(allocation.amount);
        refundedPrincipal += cents(allocation.baseAmount);
      }
      // La reducción comercial aprobada no se revierte si el banco devuelve el reembolso.
      if (refund.reviewedAt) credit += cents(allocation.creditAmount);
      if (activeRefund(refund.status) && !refund.reviewedAt) {
        review = true;
        reviewAmount += cents(allocation.baseAmount);
      }
    }
  }
  if (refundedPrincipal > received)
    throw new Error('Refund principal exceeds captured principal.');
  const net = received - refundedPrincipal;
  const paid = net + cents(payment.creditApplied);
  return tx.payment.update({
    where: { id: paymentId },
    data: {
      netPaidBaseAmount: money(net),
      refundedAmount: money(refunded),
      refundCreditAmount: money(credit),
      refundReviewPending: review,
      refundReviewBaseAmount: money(reviewAmount),
      ...(refunded > 0 &&
      !review &&
      payment.status !== PaymentStatus.PENDING &&
      paid + credit < cents(payment.originalBaseAmount ?? payment.baseAmount)
        ? { stripeSessionId: null, stripePaymentIntentId: null }
        : {}),
      ...(refunded > 0 &&
      [PaymentStatus.PAID, PaymentStatus.REFUNDED].includes(
        payment.status as any,
      )
        ? { status: paid === 0 ? PaymentStatus.REFUNDED : PaymentStatus.PAID }
        : {}),
    },
  });
}

// An admin's decision only applies to this exact receipt and principal. Never
// infer it from the amount alone, even if an outside refund happens to match.
export function matchesCreditRefund(
  request: CreditRefundRequest,
  refund: Stripe.Refund,
  chargeId: string,
  currency: string,
) {
  const refundCharge = typeof refund.charge === 'string' ? refund.charge : refund.charge?.id;
  return !request.manualReference && refundCharge === chargeId &&
    refund.currency === currency && refund.amount > 0 && refund.amount === cents(request.amount) &&
    (!refund.metadata?.creditRefundRequestId || refund.metadata.creditRefundRequestId === request.id) &&
    (!refund.metadata?.creditRefundOperationId || refund.metadata.creditRefundOperationId === request.operationId) &&
    (request.stripeRefundId
      ? request.stripeRefundId === refund.id
      : ['PENDING', 'REVIEW', 'RELEASED'].includes(request.status) &&
        refund.metadata?.creditRefundRequestId === request.id &&
        refund.metadata?.creditRefundOperationId === request.operationId);
}

export function creditRefundReview(request: CreditRefundRequest) {
  return {
    reviewedAt: new Date(),
    reviewedById: request.actorId,
    reviewNote: [
      'Return of existing project credit. No additional price reduction.',
      request.manualReference,
      request.reason,
    ].filter(Boolean).join(' ').slice(0, 1000),
  };
}

async function holdExternalRefund(tx: Prisma.TransactionClient, estimateId: number, notices?: ReviewNotices) {
  const outstanding = await tx.creditRefundRequest.findMany({
    where: { estimateId, stripeRefundId: null, status: { in: ['RESERVED', 'PENDING'] } },
  });
  for (const request of outstanding) {
    // A dispatch in progress may still settle. An unsent request is safe to release.
    await transitionCreditRefund(tx, request, request.status === 'RESERVED' ? 'FAILED' : 'REVIEW', undefined, notices);
  }
  await tx.creditLot.updateMany({
    where: { estimateId, frozen: false },
    data: { frozen: true },
  });
}

// Se llama con Estimate bloqueado y con la lista completa y actual de Stripe.
export async function reconcileChargeRefunds(
  tx: Prisma.TransactionClient,
  charge: Stripe.Charge,
  refunds: Stripe.Refund[],
  notices?: ReviewNotices,
) {
  const receipts = await tx.paymentReceipt.findMany({
    where: { stripeChargeId: charge.id },
    orderBy: { id: 'asc' },
    include: {
      allocations: { include: { refund: true } },
      creditRefundRequests: true,
      payment: { select: { idEst: true, type: true } },
    },
  });
  if (!receipts.length)
    return { paymentIds: [] as number[], newRefundIds: [] as string[] };
  const captured = receipts.reduce(
    (sum, receipt) => sum + cents(receipt.amount),
    0,
  );
  if (
    captured !== charge.amount_captured ||
    receipts.some((r) => r.currency !== charge.currency) ||
    refunds.some((r) => r.currency !== charge.currency)
  ) {
    throw new Error('Refund currency or captured allocation mismatch.');
  }
  const intent =
    typeof charge.payment_intent === 'string'
      ? charge.payment_intent
      : charge.payment_intent?.id;
  if (!intent) throw new Error('Missing refund PaymentIntent.');
  const newRefundIds: string[] = [];
  let externalPrincipal = false;
  const currentStatuses = new Map(
    refunds.map((refund) => [refund.id, refund.status ?? 'pending']),
  );
  const used = receipts.map((receipt) =>
    receipt.allocations.reduce(
      (total, allocation) => {
        if (
          activeRefund(
            currentStatuses.get(allocation.refundId) ??
              allocation.refund.status,
          )
        ) {
          total.base += cents(allocation.baseAmount);
          total.fee += cents(allocation.amount) - cents(allocation.baseAmount);
        }
        return total;
      },
      { base: 0, fee: 0 },
    ),
  );
  const matches = new Map<string, CreditRefundRequest>();
  const assignedIds = new Set(receipts.flatMap(receipt => (receipt.creditRefundRequests ?? [])
    .flatMap(request => request.stripeRefundId ? [request.stripeRefundId] : [])));
  for (const receipt of receipts) {
    for (const request of receipt.creditRefundRequests ?? []) {
      if (receipt.payment.idEst !== request.estimateId || receipt.id !== request.receiptId ||
          receipt.stripePaymentIntentId !== intent ||
          !['INSTALLMENT', 'MATERIAL'].includes(receipt.payment.type)) continue;
      const candidates = refunds.filter(refund => (request.stripeRefundId || !assignedIds.has(refund.id)) &&
        matchesCreditRefund(request, refund, charge.id, charge.currency));
      if (candidates.length === 1) matches.set(candidates[0].id, request);
      else if (request.stripeRefundId && request.status === 'PENDING' &&
          refunds.some(refund => refund.id === request.stripeRefundId)) {
        await transitionCreditRefund(tx, request, 'REVIEW', undefined, notices);
      }
    }
  }
  // Allocate exact principal before distributing unrelated refunds from a
  // combined charge across its remaining receipts and surcharges.
  for (const refund of [...refunds].sort(
    (a, b) => Number(matches.has(b.id)) - Number(matches.has(a.id)) ||
      a.created - b.created || a.id.localeCompare(b.id),
  )) {
    const prior = await tx.paymentRefund.findUnique({
      where: { id: refund.id },
      include: { allocations: true },
    });
    const status = refund.status ?? 'pending';
    if (
      prior &&
      (cents(prior.amount) !== refund.amount ||
        prior.stripeChargeId !== charge.id)
    ) {
      throw new Error('Stripe refund identity changed.');
    }
    const matched = matches.get(refund.id);
    const target = matched && receipts.findIndex(receipt => receipt.id === matched.receiptId);
    const live = activeRefund(status);
    const late = matched?.status === 'RELEASED' || matched?.status === 'FAILED';
    const automaticReview = late && prior?.reviewedAt && prior.reviewedById === matched.actorId &&
      prior.reviewNote === creditRefundReview(matched).reviewNote;
    // Never retroactively turn an external review into an approved refund.
    const exact = matched && (prior?.allocations.length
      ? prior.reviewedAt && (!late || automaticReview) && matched.stripeRefundId === refund.id &&
        prior.allocations.length === 1 && prior.allocations[0].receiptId === matched.receiptId &&
        cents(prior.allocations[0].baseAmount) === refund.amount && cents(prior.allocations[0].creditAmount) === 0
      : refund.amount <= cents(receipts[target].baseAmount) - (live ? used[target].base : 0));
    // A very late bank response can follow a manual release. Reclaim only
    // unspent funds from that exact lot. Otherwise retain the external
    // refund for balance review and freeze the credit, never overdraft it.
    let verified = exact;
    if (exact && late && live) {
      externalPrincipal = true;
      if (matched.lotId) {
        const reclaimed = await tx.creditLot.updateMany({
          where: { id: matched.lotId, estimateId: matched.estimateId, receiptId: matched.receiptId, available: { gte: matched.amount } },
          data: { available: { decrement: matched.amount } },
        });
        if (!reclaimed.count) verified = false;
      } else if (matched.status === 'RELEASED') {
        // A direct surplus may already have been returned or transferred.
        // Keep the exact principal allocation but require a balance review.
        verified = false;
      }
    }
    const reopen = exact && !verified && live && automaticReview && !activeRefund(prior.status);
    if (reopen) {
      await tx.eventLog.create({ data: {
        action: 'CREDIT_REFUND_REOPENED', entityType: 'PaymentReceipt', entityId: matched.receiptId,
        message: `${matched.id} prior automatic review ${prior.reviewedAt.toISOString()} by ${prior.reviewedById}`,
      } });
    }
    await tx.paymentRefund.upsert({
      where: { id: refund.id },
      create: {
        id: refund.id,
        stripeChargeId: charge.id,
        stripePaymentIntentId: intent,
        amount: money(refund.amount),
        currency: refund.currency,
        status,
        reason: refund.reason ?? null,
        failureReason: refund.failure_reason ?? null,
        stripeCreatedAt: new Date(refund.created * 1000),
        ...(verified && creditRefundReview(matched)),
      },
      update: {
        status,
        ...(reopen ? { reviewedAt: null, reviewedById: null, reviewNote: null } : {}),
        failureReason: refund.failure_reason ?? null,
        reason: refund.reason ?? null,
      },
    });
    if (!prior?.allocations.length) {
      const capacities = receipts.flatMap((receipt, index) => [
        cents(receipt.baseAmount) - (live ? used[index].base : 0),
        cents(receipt.surchargeAmount) - (live ? used[index].fee : 0),
      ]);
      const parts = exact
        ? capacities.map((_, part) => part === target * 2 ? refund.amount : 0)
        : distributeCents(refund.amount, capacities);
      for (let index = 0; index < receipts.length; index++) {
        const base = parts[index * 2],
          fee = parts[index * 2 + 1];
        if (!base && !fee) continue;
        await tx.paymentRefundAllocation.create({
          data: {
            refundId: refund.id,
            receiptId: receipts[index].id,
            amount: money(base + fee),
            baseAmount: money(base),
          },
        });
        if (live) {
          if (!verified && base && ['INSTALLMENT', 'MATERIAL'].includes(receipts[index].payment.type)) {
            externalPrincipal = true;
          }
          used[index].base += base;
          used[index].fee += fee;
        }
      }
      if (live && !verified) newRefundIds.push(refund.id);
    } else if (live && !verified && !activeRefund(prior.status)) {
      // A previously rejected bank refund can become effective later.
      externalPrincipal ||= prior.allocations.some(row => cents(row.baseAmount) > 0 &&
        receipts.some(r => r.id === row.receiptId && ['INSTALLMENT', 'MATERIAL'].includes(r.payment.type)));
      if (!prior.reviewedAt || reopen) newRefundIds.push(refund.id);
    }
    if (verified) {
      const next = status === 'succeeded' ? 'SUCCEEDED'
        : ['failed', 'canceled'].includes(status) ? 'FAILED' : 'PENDING';
      await transitionCreditRefund(tx, matched, matched.status === 'RELEASED' && !live ? 'RELEASED' : next, refund.id);
    } else if (matched?.status === 'PENDING') {
      await transitionCreditRefund(tx, matched, 'REVIEW', undefined, notices);
    }
  }
  if (
    used.some(
      (value, index) =>
        value.base > cents(receipts[index].baseAmount) ||
        value.fee > cents(receipts[index].surchargeAmount),
    )
  ) {
    throw new ConflictException('Refund allocations require reconciliation.');
  }
  if (externalPrincipal && tx.creditRefundRequest) {
    await holdExternalRefund(tx, receipts[0].payment.idEst, notices);
  }
  const paymentIds = [...new Set(receipts.map((receipt) => receipt.paymentId))];
  for (const id of paymentIds) await refreshPaymentAccounting(tx, id);
  return { paymentIds, newRefundIds };
}
