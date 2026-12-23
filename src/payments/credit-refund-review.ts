import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { CreditRefundRequest, Prisma } from '@prisma/client';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type Stripe from 'stripe';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { activeCreditRefundStatuses } from './account-credit';
import { transitionCreditRefund } from './credit-refund-state';
import { maxRetryAge } from './credit-refunds';
import type { ResolveCreditRefundDto } from './dto/order-credit.dto';
import { cents } from './payment-accounting';
import { matchesCreditRefund } from './payment-ledger';
import { loadProject, projectDecision, unlockReviewedCredit } from './project-credit';

type Project = Awaited<ReturnType<typeof loadProject>>;
const ttl = 10 * 60 * 1000;
const readOptions = { timeout: 5000, maxNetworkRetries: 0 };
const conflict = { outcome: 'CONFLICT' } as const;
const stale = () => new ConflictException('Check this refund again before resolving the review.');
const stripeId = (value: string | { id: string } | null) => typeof value === 'string' ? value : value?.id;

export async function listChargeRefunds(stripe: Stripe, chargeId: string, options?: Stripe.RequestOptions) {
  const refunds: Stripe.Refund[] = [];
  const ids = new Set<string>();
  let after: string | undefined;
  do {
    const page = await stripe.refunds.list({
      charge: chargeId, limit: 100, ...(after ? { starting_after: after } : {}),
    }, options);
    for (const refund of page.data) {
      if (!refund.id || ids.has(refund.id)) throw new Error('Invalid Stripe refund page.');
      ids.add(refund.id);
      refunds.push(refund);
    }
    after = page.has_more ? page.data.at(-1)?.id : undefined;
    if ((page.has_more && !after) || (options && typeof page.has_more !== 'boolean'))
      throw new Error('Incomplete Stripe refund page.');
  } while (after);
  return refunds;
}

// Inspect the original charge, including all receipts in a combined checkout.
// No creation, retry or cancellation of Stripe refunds from the review actions.
async function inspect(stripe: Stripe, project: Project, chargeId: string) {
  const receipts = project.payments.flatMap(p => p.receipts).filter(r => r.stripeChargeId === chargeId);
  let charge: Stripe.Charge, refunds: Stripe.Refund[];
  try {
    charge = await stripe.charges.retrieve(chargeId, {}, readOptions);
    refunds = await listChargeRefunds(stripe, chargeId, readOptions);
  } catch {
    throw new ServiceUnavailableException('Stripe verification incomplete. Check again later.');
  }
  const intent = stripeId(charge.payment_intent);
  if (charge.id !== chargeId || !charge.paid || !charge.captured || charge.disputed || !intent ||
      charge.currency !== 'usd' || charge.amount_captured !== receipts.reduce((sum, r) => sum + cents(r.amount), 0) ||
      receipts.some(r => r.stripePaymentIntentId !== intent || r.currency !== charge.currency ||
        r.allocations.some(a => !refunds.some(refund => refund.id === a.refundId))) ||
      refunds.some(r => stripeId(r.charge) !== chargeId || r.currency !== charge.currency ||
        (r.payment_intent && stripeId(r.payment_intent) !== intent) || !Number.isSafeInteger(r.amount) || r.amount <= 0 ||
        !['pending', 'requires_action', 'succeeded', 'failed', 'canceled'].includes(r.status))) return null;
  const successful = refunds.reduce((sum, r) => sum + (r.status === 'succeeded' ? r.amount : 0), 0);
  const active = refunds.reduce((sum, r) => sum + (['failed', 'canceled'].includes(r.status) ? 0 : r.amount), 0);
  if (!Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < successful ||
      charge.amount_refunded > active || active > charge.amount_captured ||
      (charge.refunded && active !== charge.amount_captured)) return null;
  return { charge, refunds };
}

async function canRelease(tx: Prisma.TransactionClient, project: Project, request: CreditRefundRequest) {
  // Evaluate the other project guards independently of the holds themselves.
  // No lot is unfrozen here. Only unlockReviewedCredit may do so once all
  // requests are settled and the credit is still backed by the original payment.
  const decision = projectDecision({
    ...project,
    creditRefundRequests: project.creditRefundRequests.map(r => r.status === 'REVIEW' ? { ...r, status: 'PENDING' } : r),
    payments: project.payments.map(p => ({ ...p, receipts: p.receipts.map(r => ({
      ...r, creditLots: r.creditLots.map(lot => ({ ...lot, frozen: false })),
    })) })),
  });
  if (!decision || decision.review) return false;
  if (!request.lotId) {
    const pending = project.creditRefundRequests.filter(r => !r.lotId && activeCreditRefundStatuses.includes(r.status));
    const source = decision.sources.find(s => !s.lotId && s.receiptId === request.receiptId);
    return source && !source.manual && cents(source.available) >= cents(request.amount) &&
      decision.excess >= pending.reduce((sum, r) => sum + cents(r.amount), 0);
  }
  const lot = await tx.creditLot.findUnique({ where: { id: request.lotId }, include: {
    uses: { where: { status: { in: ['RESERVED', 'APPLIED'] } }, include: { restorations: true } },
    refunds: { where: { status: { in: activeCreditRefundStatuses } } },
  } });
  if (!lot || lot.accountId !== decision.accountId || lot.estimateId !== project.id ||
      lot.receiptId !== request.receiptId || !lot.refunds.some(r => r.id === request.id)) return false;
  const payment = project.payments.find(p => p.receipts.some(r => r.id === request.receiptId));
  if (!payment || payment.receipts.flatMap(r => r.creditLots).reduce((sum, l) =>
    sum + cents(l.amount) - cents(l.returned), 0) !== cents(payment.creditTransferred)) return false;
  const used = lot.uses.reduce((sum, use) => sum + cents(use.amount) -
    use.restorations.reduce((n, r) => n + cents(r.amount), 0), 0);
  const held = lot.refunds.reduce((sum, r) => sum + cents(r.amount), 0);
  return used >= 0 && used + held + cents(lot.returned) + cents(lot.available) === cents(lot.amount);
}

export async function reviewCreditRefund(
  tx: Prisma.TransactionClient, stripe: Stripe, actor: AuthUser, estimateId: number, requestId: string,
  secret: string, reconcile: (charge: Stripe.Charge, refunds: Stripe.Refund[]) => Promise<void>,
  dto?: ResolveCreditRefundDto,
) {
  if (actor.role?.name !== 'admin') throw new ForbiddenException();
  const reason = typeof dto?.reason === 'string' ? dto.reason.trim() : '';
  if (dto && (dto.confirmed !== true || reason.length < 3 || reason.length > 120))
    throw new BadRequestException('Verify the refund and explain the decision.');
  await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
  const project = await loadProject(tx, estimateId);
  const request = project.creditRefundRequests.find(r => r.id === requestId);
  if (!request || request.manualReference != null) throw new NotFoundException('Refund request not found.');
  if (request.status !== 'REVIEW') throw stale();
  const receipts = project.payments.filter(p => ['INSTALLMENT', 'MATERIAL'].includes(p.type)).flatMap(p => p.receipts);
  const receipt = receipts.find(r => r.id === request.receiptId);
  if (!project.order || !receipt?.stripeChargeId || !receipt.stripePaymentIntentId ||
      receipt.sourceKey.startsWith('manual:') || !request.amount.gt(0)) return conflict;

  const target = await inspect(stripe, project, receipt.stripeChargeId);
  if (!target) return conflict;
  const related = target.refunds.filter(r => {
    if (r.id === request.stripeRefundId || r.metadata?.creditRefundRequestId === request.id) return true;
    if (r.metadata?.creditRefundOperationId !== request.operationId) return false;
    // Another installment may share both the charge and the operation. Its
    // own exact metadata can identify it before either response was saved.
    return !project.creditRefundRequests.some(sibling => sibling.operationId === request.operationId &&
      sibling.id === r.metadata?.creditRefundRequestId && sibling.id !== request.id &&
      receipts.some(s => s.id === sibling.receiptId && s.stripeChargeId === target.charge.id) &&
      matchesCreditRefund(sibling, r, target.charge.id, target.charge.currency));
  });
  if (related.length) {
    if (related.length !== 1 || !matchesCreditRefund(request, related[0], target.charge.id, target.charge.currency) ||
        project.creditRefundRequests.some(r => r.id !== request.id && r.stripeRefundId === related[0].id)) return conflict;
    await reconcile(target.charge, target.refunds);
    const updated = await tx.creditRefundRequest.findUniqueOrThrow({ where: { id: request.id } });
    return updated.status === 'REVIEW' ? conflict : { outcome: updated.status };
  }
  if (request.stripeRefundId || Date.now() - request.createdAt.getTime() < maxRetryAge) return conflict;

  // Another card or an external refund could have consumed the same surplus.
  // Require the local ledger to agree with every source on BOTH checks.
  const evidence: Array<[string, string, number, string]> = [];
  for (const id of new Set(receipts.map(r => r.stripeChargeId).filter(Boolean))) {
    const current = id === target.charge.id ? target : await inspect(stripe, project, id);
    if (!current) return conflict;
    const allocations = project.payments.flatMap(p => p.receipts).filter(r => r.stripeChargeId === id)
      .flatMap(r => r.allocations);
    for (const refund of current.refunds) {
      const known = allocations.filter(a => a.refundId === refund.id);
      const assigned = project.creditRefundRequests.some(r => r.stripeRefundId === refund.id && r.id !== request.id);
      if (refund.metadata?.creditRefundRequestId === request.id ||
          (!assigned && (refund.metadata?.creditRefundOperationId === request.operationId ||
            (id === target.charge.id && refund.amount === cents(request.amount) &&
              refund.created >= Math.floor(request.createdAt.getTime() / 1000)))) ||
          known.reduce((sum, a) => sum + cents(a.amount), 0) !== refund.amount ||
          known.some(a => a.refund.status !== refund.status)) return conflict;
      evidence.push([id, refund.id, refund.amount, refund.status]);
    }
  }
  if (request.lotId) await tx.$queryRaw`SELECT id FROM credit_lots WHERE id = ${request.lotId} FOR UPDATE`;
  if (!await canRelease(tx, project, request)) return conflict;
  const issued = dto ? Number(dto.verification?.split('.')[0]) : Date.now();
  const digest = createHmac('sha256', secret).update(JSON.stringify([
    'credit-refund-review', issued, actor.id, estimateId, request.id, request.updatedAt, request.amount,
    request.receiptId, request.lotId, request.operationId, target.charge.id, receipt.stripePaymentIntentId,
    projectDecision(project).version, evidence,
  ])).digest('hex');
  const verification = `${issued}.${digest}`;
  if (!dto) return { outcome: 'NOT_FOUND', verification };
  const provided = Buffer.from(dto.verification ?? '');
  if (!Number.isSafeInteger(issued) || issued > Date.now() || Date.now() - issued > ttl ||
      provided.length !== verification.length || !timingSafeEqual(Buffer.from(verification), provided)) throw stale();
  await transitionCreditRefund(tx, request, 'RELEASED');
  await tx.eventLog.create({ data: {
    action: 'CREDIT_REFUND_RELEASED', entityType: 'PaymentReceipt', entityId: request.receiptId, userId: actor.id,
    message: `${request.id} $${request.amount.toFixed(2)} ${reason}`,
  } });
  await unlockReviewedCredit(tx, estimateId);
  return { outcome: 'RELEASED' };
}
