import { ConflictException } from '@nestjs/common';
import { Prisma, type Payment } from '@prisma/client';
import Decimal from 'decimal.js';
import { billingAccountId, networkSnapshot } from '@/dealer-network/dealer-network';
import { cents, decimalAmount } from './payment-accounting';
import { partialProcessingComponents } from './custom-payment-allocation';
import type { ProcessingComponents } from './processing-cost-snapshot';

export const creditMoney = (value: number) => new Prisma.Decimal(value).div(100);
export const activeCreditRefundStatuses = ['PENDING', 'RESERVED', 'REVIEW'];

// Same totals as accountHistory without loading orders, receipts or movements.
export async function accountCreditBalance(db: Prisma.TransactionClient, accountId: number) {
  const lots = await db.creditLot.groupBy({
    by: ['frozen'], where: { accountId }, _sum: { available: true },
  });
  if (!lots.length) return { available: '0.00', reserved: '0.00', hasHistory: false };
  const [uses, refunds] = await Promise.all([
    db.creditUse.aggregate({ where: { lot: { accountId }, status: 'RESERVED' }, _sum: { amount: true } }),
    db.creditRefundRequest.aggregate({
      where: { lot: { accountId }, status: { in: activeCreditRefundStatuses } }, _sum: { amount: true },
    }),
  ]);
  return {
    available: lots.find(lot => !lot.frozen)?._sum.available?.toFixed(2) ?? '0.00',
    reserved: new Prisma.Decimal(uses._sum.amount ?? 0).plus(refunds._sum.amount ?? 0).toFixed(2),
    hasHistory: true,
  };
}

export const creditChanged = () => new ConflictException({
  code: 'PAYMENT_QUOTE_CHANGED',
  message: 'The selected balance changed. Refresh and review the updated amount before payment.',
});

type CreditEstimate = {
  id: number; idUser: number; dealerModeSnapshot?: string | null; dealerNetworkSnapshot?: unknown;
  user: { role: { name: string } };
};
export function creditAccountId(estimate: CreditEstimate): number | null {
  const network = networkSnapshot(estimate);
  if (network) return network.payerType === 'ACCOUNT_OWNER' ? billingAccountId(estimate) : null;
  if (estimate.dealerModeSnapshot === 'INTERNAL') return null;
  if (estimate.user.role.name === 'client' ||
      (estimate.user.role.name === 'dealer' && estimate.dealerModeSnapshot === 'EXTERNAL')) return estimate.idUser;
  return null;
}

export type CreditPrice = {
  accountCreditApplied?: Decimal;
  accountCreditAvailable?: Decimal;
};
type Context = CreditPrice & {
  estimate: CreditEstimate; type: string; requiresCityFeeAcceptance?: boolean;
  baseAmount: Decimal; surchargePercent: Decimal; surchargeAmount: Decimal; totalAmount: Decimal;
  processingComponents?: ProcessingComponents;
};
const capacity = (context: Context) => {
  if (context.type === 'MATERIAL') return cents(context.processingComponents?.material ?? context.baseAmount);
  if (context.type !== 'INSTALLMENT' || context.requiresCityFeeAcceptance) return 0;
  return cents(context.baseAmount);
};

// Exclude the originating project. Its existing commercial reduction already
// settles that project, and may never be converted back to cash via a new order.
export async function priceAccountCredit(
  tx: Prisma.TransactionClient, contexts: Context[], payerId: number, apply: boolean,
) {
  const estimate = contexts[0].estimate;
  if (!contexts.some(c => capacity(c) > 0) || creditAccountId(estimate) !== payerId || !tx.creditLot) {
    if (apply) throw creditChanged();
    return [];
  }
  const lots = await tx.creditLot.findMany({
    where: { accountId: payerId, estimateId: { not: estimate.id }, available: { gt: 0 }, frozen: false },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, available: true },
  });
  const available = lots.reduce((sum, lot) => sum + cents(lot.available), 0);
  // Keep a nonzero USD card charge above the processor minimum. The
  // unused cents remain available; only the confirmed amount is reserved.
  const total = contexts.reduce((sum, c) => sum + cents(c.baseAmount), 0);
  const eligible = Math.min(available, contexts.reduce((sum, c) => sum + capacity(c), 0));
  const usable = eligible === total ? eligible : Math.max(0, Math.min(eligible, total - 50));
  if (!usable && apply) throw creditChanged();
  if (usable) contexts[0].accountCreditAvailable = new Decimal(available).div(100);
  if (!apply) return [];
  let remaining = usable;
  let cash = new Decimal(0);
  let fee = new Decimal(0);
  for (const context of contexts) {
    const used = Math.min(remaining, capacity(context));
    remaining -= used;
    if (used) {
      context.accountCreditApplied = new Decimal(used).div(100);
      context.baseAmount = context.baseAmount.minus(context.accountCreditApplied);
      if (context.processingComponents) {
        if (context.type === 'MATERIAL') {
          context.processingComponents = { ...context.processingComponents,
            material: decimalAmount(context.processingComponents.material).minus(context.accountCreditApplied).toFixed(2) };
        } else context.processingComponents = partialProcessingComponents(context.processingComponents, context.baseAmount);
      }
    }
    cash = cash.add(context.baseAmount);
    const cumulative = cash.mul(context.surchargePercent).div(100).toDecimalPlaces(2);
    context.surchargeAmount = cumulative.minus(fee);
    context.totalAmount = context.baseAmount.add(context.surchargeAmount);
    fee = cumulative;
  }
  return lots;
}

// Reserve by conditional debit before creating a remote checkout. Concurrent
// purchases on other estimates must never spend the same cent.
export async function reserveAccountCredit(
  tx: Prisma.TransactionClient, estimateId: number, payments: { id: number }[], contexts: CreditPrice[],
  lots: { id: string; available: Prisma.Decimal }[],
) {
  const ids: string[] = [];
  let cursor = 0;
  for (const [index, context] of contexts.entries()) {
    let remaining = cents(context.accountCreditApplied);
    while (remaining > 0) {
      const lot = lots[cursor];
      if (!lot) throw creditChanged();
      const part = Math.min(remaining, cents(lot.available));
      const amount = creditMoney(part);
      const updated = await tx.creditLot.updateMany({
        where: { id: lot.id, frozen: false, available: { gte: amount } }, data: { available: { decrement: amount } },
      });
      if (updated.count !== 1) throw creditChanged();
      const use = await tx.creditUse.create({
        data: { paymentId: payments[index].id, estimateId, lotId: lot.id, amount, status: 'RESERVED' },
      });
      ids.push(use.id);
      remaining -= part;
      lot.available = lot.available.minus(amount);
      if (lot.available.isZero()) cursor++;
    }
  }
  return ids;
}

export async function consumeAccountCredit(tx: Prisma.TransactionClient, payment: Payment, sessionId: string | null) {
  const amount = cents(payment.creditReserved);
  if (!amount) return;
  const where = { paymentId: payment.id, stripeSessionId: sessionId, status: 'RESERVED' };
  const uses = await tx.creditUse.findMany({ where });
  if (uses.reduce((sum, row) => sum + cents(row.amount), 0) !== amount) throw creditChanged();
  const applied = await tx.creditUse.updateMany({ where, data: { status: 'APPLIED' } });
  if (applied.count !== uses.length) throw creditChanged();
  await tx.payment.update({ where: { id: payment.id }, data: {
    creditReserved: 0, creditApplied: { increment: payment.creditReserved },
    ...(payment.type === 'MATERIAL' && payment.originalBaseAmount == null &&
      { originalBaseAmount: payment.baseAmount.add(payment.creditReserved) }),
    ...(cents(payment.baseAmount) === 0 && payment.netPaidBaseAmount == null && { netPaidBaseAmount: 0 }),
  } });
}

export async function releaseAccountCredit(tx: Prisma.TransactionClient, sessionId: string) {
  if (!tx.creditUse) return;
  const uses = await tx.creditUse.findMany({ where: { stripeSessionId: sessionId, status: 'RESERVED' } });
  for (const use of uses) {
    const released = await tx.creditUse.updateMany({
      where: { id: use.id, status: 'RESERVED' }, data: { status: 'RELEASED' },
    });
    if (released.count) {
      await tx.creditLot.update({
        where: { id: use.lotId }, data: { available: { increment: use.amount } },
      });
      await tx.payment.update({ where: { id: use.paymentId }, data: { creditReserved: 0 } });
    }
  }
}
