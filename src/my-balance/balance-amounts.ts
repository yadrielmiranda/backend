import { Prisma } from '@prisma/client';

// Withdrawals in progress are still owed and have already left the available
// referral balance. Credit reserved for a purchase or a refund is excluded.
export function balanceAmounts(
  credit: { available: string } | null,
  referrals: { available: string; reserved: string } | null,
  earnings: { payable: string } | null,
) {
  const rewards = new Prisma.Decimal(referrals?.available ?? 0).plus(referrals?.reserved ?? 0);
  const payable = rewards.plus(earnings?.payable ?? 0);
  return {
    credit: credit?.available ?? '0.00',
    referrals: rewards.toFixed(2),
    earnings: earnings?.payable ?? '0.00',
    payable: payable.toFixed(2),
    total: payable.plus(credit?.available ?? 0).toFixed(2),
  };
}

export type BalanceAmounts = ReturnType<typeof balanceAmounts>;

export function sumBalances(rows: readonly { amounts: BalanceAmounts }[]): BalanceAmounts {
  function sum(field: keyof BalanceAmounts) {
    return rows.reduce((total, row) => total.plus(row.amounts[field]), new Prisma.Decimal(0)).toFixed(2);
  }
  return { credit: sum('credit'), referrals: sum('referrals'), earnings: sum('earnings'),
    payable: sum('payable'), total: sum('total') };
}
