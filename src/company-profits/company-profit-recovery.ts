import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { readCompanyProfitEnrollment, reconcileCompanyProfit } from './company-profit-ledger';
import { inspectProfitReceiptGroup } from './company-profit-receipt-identity';

type ReceiptCandidate = { id: number; estimateId: number; stripeChargeId: string | null; paidAt: Date };

export async function automaticProfitCutoff(db: Prisma.TransactionClient): Promise<Date | null> {
  return (await readCompanyProfitEnrollment(db))?.cutoffAt ?? null;
}

async function recoverCharge(tx: Prisma.TransactionClient, candidate: ReceiptCandidate, cutoff: Date) {
  const { stripeChargeId, estimateId } = candidate;
  await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
  const group = await inspectProfitReceiptGroup(tx, candidate, cutoff);
  if (group.state === 'verified' && group.effectiveAt >= cutoff)
    await reconcileCompanyProfit(tx, estimateId, { stripeChargeId, effectiveAt: group.effectiveAt });
}

// Payment rows can be reused after a refund. Keep the observed Stripe reference even if
// the installment later points to a different checkout. This is a review case only.
async function rememberMissingReceipts(prisma: PrismaService, cutoff: Date, pageSize: number) {
  const { _max } = await prisma.payment.aggregate({ _max: { id: true } });
  let cursor = 0;
  while (cursor < (_max.id ?? 0)) {
    const rows = await prisma.$queryRaw<{ paymentId: number; estimateId: number; recordedPaidAt: Date; stripeReference: string }[]>`
      SELECT p.id AS paymentId, p.idEst AS estimateId, p.paidAt AS recordedPaidAt,
        COALESCE(NULLIF(p.stripePaymentIntentId, ''), NULLIF(p.stripeSessionId, '')) AS stripeReference
      FROM payments p WHERE p.id > ${cursor} AND p.id <= ${_max.id} AND p.paidAt >= ${cutoff}
        AND p.status IN ('PAID', 'REFUNDED') AND (NULLIF(p.stripePaymentIntentId, '') IS NOT NULL OR NULLIF(p.stripeSessionId, '') IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM payment_receipts r WHERE r.paymentId = p.id AND r.stripeChargeId IS NOT NULL
          AND (r.stripePaymentIntentId = p.stripePaymentIntentId OR (NULLIF(p.stripePaymentIntentId, '') IS NULL AND r.stripeSessionId = p.stripeSessionId)))
        AND NOT EXISTS (SELECT 1 FROM company_profit_unverified_payments v WHERE v.paymentId = p.id
          AND v.stripeReference = COALESCE(NULLIF(p.stripePaymentIntentId, ''), p.stripeSessionId))
      ORDER BY p.id LIMIT ${pageSize}`;
    if (!rows.length) return;
    await prisma.companyProfitUnverifiedPayment.createMany({ data: rows, skipDuplicates: true });
    cursor = rows[rows.length - 1].paymentId;
    if (rows.length < pageSize) return;
  }
}

/** Discover committed Stripe receipts, including those written by a previous application process.
 * No durable high-water cursor: a late commit can expose a lower receipt ID after a scan. Each
 * run restarts at the indexed cutoff and excludes IDs already pending, accounted for or reviewed.
 * The journal/queue and their unique keys are the durable checkpoint, even across restarts. */
export async function recoverCompanyProfitReceipts(prisma: PrismaService, pageSize = 100): Promise<void> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw new Error('Invalid recovery page size.');
  const cutoff = await automaticProfitCutoff(prisma);
  if (!cutoff) return;
  await rememberMissingReceipts(prisma, cutoff, pageSize);
  const { _max } = await prisma.paymentReceipt.aggregate({ _max: { id: true } });
  let cursor: ReceiptCandidate | undefined;
  let firstError: unknown;
  while (_max.id) {
    const resume = cursor ? Prisma.sql`AND (r.paidAt > ${cursor.paidAt} OR (r.paidAt = ${cursor.paidAt} AND r.id > ${cursor.id}))` : Prisma.empty;
    const rows = await prisma.$queryRaw<ReceiptCandidate[]>`SELECT r.id, p.idEst AS estimateId, r.stripeChargeId, r.paidAt
      FROM payment_receipts r JOIN payments p ON p.id = r.paymentId
      WHERE r.paidAt >= ${cutoff} AND r.id <= ${_max.id} ${resume}
        AND (r.stripeChargeId IS NOT NULL OR r.stripePaymentIntentId IS NOT NULL OR r.stripeSessionId IS NOT NULL OR r.sourceKey LIKE 'stripe:%')
        AND NOT EXISTS (SELECT 1 FROM company_profit_captures c WHERE c.stripeChargeId = r.stripeChargeId)
        AND NOT EXISTS (SELECT 1 FROM company_profit_pending_captures q WHERE q.stripeChargeId = r.stripeChargeId)
        AND NOT EXISTS (SELECT 1 FROM company_profit_receipt_reviews v WHERE v.receiptId = r.id)
      ORDER BY r.paidAt, r.id LIMIT ${pageSize}`;
    if (!rows.length) break;
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.stripeChargeId && seen.has(row.stripeChargeId)) continue;
      if (row.stripeChargeId) seen.add(row.stripeChargeId);
      try {
        await prisma.$transaction(tx => recoverCharge(tx, row, cutoff), {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000,
        });
      } catch (error) { firstError ??= error; }
    }
    cursor = rows[rows.length - 1];
    if (rows.length < pageSize) break;
  }

  // Claiming pending work in the publication transaction would invert the checkout's lock order.
  // After commit, take one estimate lock per transaction. The same work is resumed after a crash.
  const plan = await prisma.companyProfitPlan.findFirst({ where: { validatedAt: { not: null } }, select: { id: true } });
  if (plan) {
    let estimateId = 0;
    for (;;) {
      const pending = await prisma.companyProfitPendingCapture.groupBy({ by: ['estimateId'], where: { estimateId: { gt: estimateId } },
        orderBy: { estimateId: 'asc' }, take: pageSize });
      if (!pending.length) break;
      for (const row of pending) {
        try {
          await prisma.$transaction(tx => reconcileCompanyProfit(tx, row.estimateId), {
            isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000,
          });
        } catch (error) { firstError ??= error; }
      }
      estimateId = pending[pending.length - 1].estimateId;
      if (pending.length < pageSize) break;
    }
  }
  if (firstError) throw firstError;
}

/** A process still running the previous checkout can change a fee, a refund or the factory
 * cost after its receipts have already been imported. Cycle through linked estimates to
 * pick up these changes without rerunning checkout or depending on another Stripe event. */
export async function refreshCompanyProfitBatch(prisma: PrismaService, pageSize = 25) {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw new Error('Invalid refresh page size.');
  const enrollment = await readCompanyProfitEnrollment(prisma);
  if (!enrollment) return;
  const { cutoffAt, reviewAfterEstimateId: cursor } = enrollment;
  const rows = await prisma.companyProfitCapture.groupBy({ by: ['estimateId'],
    where: { effectiveAt: { gte: cutoffAt }, estimateId: { gt: cursor } }, orderBy: { estimateId: 'asc' }, take: pageSize });
  let firstError: unknown;
  for (const row of rows) {
    try {
      await prisma.$transaction(tx => reconcileCompanyProfit(tx, row.estimateId), {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000,
      });
    } catch (error) { firstError ??= error; }
  }
  const next = rows.length === pageSize ? rows[rows.length - 1].estimateId : 0;
  // Concurrent workers may repeat the same verification, but cannot roll its cursor back.
  // A failure is retried on the next rotation and cannot indefinitely starve later accounts.
  if (next !== cursor) await prisma.companyProfitEnrollment.updateMany({
    where: { id: 1, reviewAfterEstimateId: cursor }, data: { reviewAfterEstimateId: next },
  });
  if (firstError) throw firstError;
}

@Injectable()
export class CompanyProfitRecovery implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CompanyProfitRecovery.name);
  private active?: Promise<void>;
  private stopping = false;
  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() { void this.resume(); }
  async onModuleDestroy() { this.stopping = true; await this.active; }

  @Interval(60000)
  resume() {
    if (this.stopping) return;
    return this.active ??= this.review().finally(() => { this.active = undefined; });
  }

  private async review() {
    try { await recoverCompanyProfitReceipts(this.prisma); }
    catch (error) { this.logger.error('Could not finish company profit recovery. Remaining receipts will be retried.', error); }
    try { await refreshCompanyProfitBatch(this.prisma); }
    catch (error) { this.logger.error('Could not finish reviewing company profits. The worker will retry.', error); }
  }
}
