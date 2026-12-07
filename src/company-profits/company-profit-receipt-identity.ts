import { Prisma } from '@prisma/client';

type Source = { id?: number; estimateId: number; stripeChargeId: string | null };
type Inspection = { state: 'verified'; effectiveAt: Date } | { state: 'missing' | 'review' };
const identityFields = { id: true, sourceKey: true, paymentId: true, paidAt: true, amount: true,
  stripePaymentIntentId: true, stripeSessionId: true, payment: { select: { idEst: true } },
  companyProfitReview: { select: { receiptId: true } } } satisfies Prisma.PaymentReceiptSelect;
type IdentityReceipt = Prisma.PaymentReceiptGetPayload<{ select: typeof identityFields }>;

/** Inspect the entire immutable receipt group, including peers outside the cutoff. The
 * previous checkout wrote stripe:<charge>:<payment> after checking captured funds and copied
 * charge.created (whole UTC seconds) to paidAt on confirmation. Neither receipt creation
 * time nor the mutable payment row establishes a charge's effective time. */
export async function inspectProfitReceiptGroup(tx: Prisma.TransactionClient, source: Source, cutoff: Date,
  confirmedAt?: Date): Promise<Inspection> {
  const { stripeChargeId } = source;
  if (!stripeChargeId && source.id == null) return { state: 'missing' };
  const receipts = await tx.paymentReceipt.findMany({
    where: stripeChargeId ? { stripeChargeId } : { id: source.id },
    select: identityFields,
    orderBy: { id: 'asc' },
  });
  return inspectLoadedProfitReceiptGroup(tx, source, cutoff, receipts, confirmedAt);
}

/** Receipts must contain the entire group in receipt ID order, including peers outside the cutoff. */
export async function inspectLoadedProfitReceiptGroup(tx: Prisma.TransactionClient, source: Source, cutoff: Date,
  receipts: IdentityReceipt[], confirmedAt?: Date): Promise<Inspection> {
  const { stripeChargeId, estimateId } = source;
  const first = receipts[0];
  if (!first) return { state: 'missing' };
  let reason: string | undefined;
  if (!stripeChargeId?.trim() || !first.stripeSessionId?.trim() || !first.stripePaymentIntentId?.trim() ||
      !receipts.some(r => r.amount.gt(0)) || receipts.some(r => r.payment.idEst !== estimateId ||
        r.sourceKey !== `stripe:${stripeChargeId}:${r.paymentId}` ||
        r.stripePaymentIntentId !== first.stripePaymentIntentId || r.stripeSessionId !== first.stripeSessionId)) {
    reason = 'RECEIPT_IDENTITY';
  } else if (first.paidAt.getUTCMilliseconds() !== 0 || receipts.some(r => +r.paidAt !== +first.paidAt) ||
      (confirmedAt && +first.paidAt !== +confirmedAt)) {
    reason = 'RECEIPT_TIME_CONFLICT';
  }
  if (reason) {
    const relevant = receipts.filter(r => r.paidAt >= cutoff || (confirmedAt && confirmedAt >= cutoff));
    if (relevant.length) {
      // Preserve the first conflicting descriptor even when the original review came from
      // stored receipts before the live confirmation (or the known ledger time) arrived.
      const recordedChargeAt = confirmedAt && receipts.some(r => +r.paidAt !== +confirmedAt) ? confirmedAt : null;
      const missing = relevant.filter(row => !row.companyProfitReview);
      if (missing.length) await tx.companyProfitReceiptReview.createMany({ skipDuplicates: true,
        data: missing.map(r => ({ receiptId: r.id, stripeChargeId, reason, recordedChargeAt })),
      });
      if (recordedChargeAt && missing.length < relevant.length) await tx.companyProfitReceiptReview.updateMany({
        where: { receiptId: { in: relevant.map(r => r.id) }, recordedChargeAt: null }, data: { recordedChargeAt },
      });
    }
    return { state: 'review' };
  }
  if (receipts.some(r => r.companyProfitReview)) return { state: 'review' };
  return { state: 'verified', effectiveAt: first.paidAt };
}
