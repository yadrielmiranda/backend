import { MaterialRefundReview, Prisma } from '@prisma/client';

type Sale = {
  status: string;
  total: Prisma.Decimal;
  paidAmount: Prisma.Decimal;
  payments: {
    refundedAmount: Prisma.Decimal;
    refundReviews: MaterialRefundReview[];
  }[];
};

const zero = new Prisma.Decimal(0);
const positive = (n: Prisma.Decimal) => Prisma.Decimal.max(zero, n);

/** Keep the original invoice, cash receipts and approved price adjustments separate.
 * A refund is already in paidAmount. Never subtract it from cash a second time. */
export function materialRefundBalance(sale: Sale) {
  if (sale.status !== 'DELIVERED') return null;
  const refunded = sale.payments.reduce((sum, p) => sum.add(p.refundedAmount), zero);
  if (refunded.isZero()) return null;

  const reviews = sale.payments.flatMap(p => p.refundReviews)
    .sort((a, b) => a.refundedAt.getTime() - b.refundedAt.getTime() || a.id - b.id);
  const reduction = reviews.reduce((sum, row) => sum.add(row.reductionAmount), zero);
  const adjusted = sale.total.minus(reduction);
  const outstanding = positive(adjusted.minus(sale.paidAmount));
  const gross = sale.paidAmount.add(refunded);
  const unmapped = refunded.minus(reviews.reduce((sum, row) => sum.add(row.amount), zero));

  // Replacement receipts cover the oldest refunds first, including those repaid
  // before delivery or before this feature existed. Only the remainder is reviewable.
  let replacement = positive(gross.minus(sale.total));
  let pending = zero;
  const entries = reviews.map(row => {
    const remaining = row.amount.minus(row.reductionAmount);
    const covered = Prisma.Decimal.min(remaining, replacement);
    replacement = replacement.minus(covered);
    const reducible = row.decision ? zero : remaining.minus(covered);
    pending = pending.add(reducible);
    return { row, reducible };
  });
  // Earlier versions stored only a cumulative amount. Until the individual
  // refunds are verified, never collect that difference or invent a decision.
  pending = Prisma.Decimal.min(outstanding, pending.add(positive(unmapped.minus(replacement))));
  const syncRequired = unmapped.gt(0);
  const reviewPending = pending.gt(0) || (syncRequired && outstanding.gt(0));
  const balance = outstanding.minus(pending);
  return {
    entries, syncRequired, balance, outstanding,
    summary: {
      grossPaidAmount: gross.toFixed(2), refundedAmount: refunded.toFixed(2),
      reductionAmount: reduction.toFixed(2), adjustedTotal: adjusted.toFixed(2),
      pendingAmount: pending.toFixed(2), reviewPending, canCollect: !reviewPending && balance.gt(0),
    },
  };
}
