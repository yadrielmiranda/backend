import { ConflictException } from '@nestjs/common';
import type { Payment, PaymentType } from '@prisma/client';
import { createHash } from 'node:crypto';
import { decimalAmount } from './payment-accounting';

type Amount = { toString(): string };
type Charge = {
  creditReserved?: Amount;
  accountCreditApplied?: Amount;
  baseAmount: Amount;
  surchargePercent?: Amount;
  surchargeAmount?: Amount;
  amount?: Amount;
};
type QuoteContext = Omit<Charge, 'amount'> & {
  accountCreditAvailable?: Amount;
  type: PaymentType;
  paymentSequence: number;
  totalAmount?: Amount;
  installmentBalance?: Amount;
  requiresCityFeeAcceptance?: boolean;
  cityFeeAmount?: string;
};
type CheckoutRow = Pick<Payment, 'status' | 'stripeSessionId' | 'type' | 'sequence'> & Charge;

export type PaymentQuote = {
  accountCreditAvailable?: string;
  accountCreditApplied?: string;
  amountBeforeCredit?: string;
  baseAmount: string;
  surchargePercent: string;
  surchargeAmount: string;
  totalAmount: string;
  cityFeeAmount?: string;
  checkoutStarted: boolean;
  confirmation: string;
  items: Array<{
    type: PaymentType;
    sequence: number;
    baseAmount: string;
    remaining: string;
    cityFeeAmount?: string;
  }>;
};

// Callers supply payments for one authorized estimate. Never expose session identifiers.
function pendingGroups(rows: readonly CheckoutRow[]) {
  const groups = new Map<string, CheckoutRow[]>();
  for (const row of rows) {
    if (!row.stripeSessionId) continue;
    const group = groups.get(row.stripeSessionId) ?? [];
    group.push(row);
    groups.set(row.stripeSessionId, group);
  }
  return [...groups.values()].filter(group => group.every(row => row.status === 'PENDING'));
}

// Sum the actual allocations. Rounding each installment again would lose the checkout's penny distribution.
function totals(rows: readonly Charge[]) {
  const sum = (field: 'baseAmount' | 'surchargeAmount' | 'amount') => rows.reduce(
    (total, row) => total.add(decimalAmount(field === 'amount' ? row.amount ?? row.baseAmount : row[field])),
    decimalAmount(0),
  ).toFixed(2);
  return {
    baseAmount: sum('baseAmount'),
    surchargePercent: decimalAmount(rows[0].surchargePercent).toFixed(4),
    surchargeAmount: sum('surchargeAmount'),
    totalAmount: sum('amount'),
  };
}

export const grossBase = (row: Charge) =>
  decimalAmount(row.baseAmount).add(decimalAmount(row.creditReserved ?? row.accountCreditApplied));

export function paymentCheckoutGroups(rows: readonly CheckoutRow[]) {
  return pendingGroups(rows).map(group => ({
    items: group.map(({ type, sequence }) => ({ type, sequence })),
    ...totals(group),
    baseAmount: group.reduce((sum, row) => sum.add(grossBase(row)), decimalAmount(0)).toFixed(2),
  }));
}

export function buildPaymentQuote(
  contexts: readonly QuoteContext[],
  checkoutRows: readonly CheckoutRow[] = [],
  manual = false,
  allowSingleResume = false,
): PaymentQuote {
  // Only the private, non-installment checkout can resume a single prior charge with a different base.
  const useSavedBase = allowSingleResume && contexts.length === 1 && contexts[0].type !== 'INSTALLMENT';
  const saved = manual ? undefined : pendingGroups(checkoutRows).find(group =>
    group.length === contexts.length && contexts.every(context => group.some(row =>
      row.type === context.type && row.sequence === context.paymentSequence &&
      (useSavedBase || grossBase(row).eq(grossBase(context))))));

  const zero = decimalAmount(0);
  const charges: Charge[] = contexts.map(context => {
    const prior = saved?.find(row => row.type === context.type && row.sequence === context.paymentSequence);
    return prior ?? {
      baseAmount: context.baseAmount,
      accountCreditApplied: context.accountCreditApplied,
      surchargePercent: manual ? zero : context.surchargePercent,
      surchargeAmount: manual ? zero : context.surchargeAmount,
      amount: manual ? context.baseAmount : context.totalAmount,
    };
  });
  const items = contexts.map((context, index) => {
    const baseAmount = grossBase(charges[index]).toFixed(2);
    return {
      type: context.type,
      sequence: context.paymentSequence,
      baseAmount,
      remaining: context.installmentBalance != null
        ? decimalAmount(context.installmentBalance).minus(baseAmount).toFixed(2)
        : '0.00',
      ...(context.requiresCityFeeAcceptance ? { cityFeeAmount: decimalAmount(context.cityFeeAmount).toFixed(2) } : {}),
    };
  });
  const cityFees = items.filter(item => item.cityFeeAmount != null);
  const applied = charges.reduce((sum, c) => sum.add(decimalAmount(c.creditReserved ?? c.accountCreditApplied)), zero);
  const amounts = {
    ...totals(charges),
    ...(applied.gt(0) && { accountCreditApplied: applied.toFixed(2),
      amountBeforeCredit: items.reduce((sum, item) => sum.add(item.baseAmount), zero).toFixed(2) }),
    ...(cityFees.length ? {
      cityFeeAmount: cityFees.reduce((sum, item) => sum.add(item.cityFeeAmount), zero).toFixed(2),
    } : {}),
  };
  // Fresh and resumed sessions with the same money are interchangeable. Bind each fee to its item.
  const allocation = items.map((item, index) => ({
    ...item,
    ...(applied.gt(0) && { cash: decimalAmount(charges[index].baseAmount).toFixed(2) }),
    surchargeAmount: decimalAmount(charges[index].surchargeAmount).toFixed(2),
  })).sort((a, b) => a.type.localeCompare(b.type) || a.sequence - b.sequence);
  const confirmation = createHash('sha256').update(JSON.stringify({ ...amounts, allocation })).digest('hex');
  return { ...amounts, checkoutStarted: Boolean(saved), confirmation, items,
    ...(!saved && contexts[0].accountCreditAvailable && {
      accountCreditAvailable: decimalAmount(contexts[0].accountCreditAvailable).toFixed(2),
    }) };
}

export function assertPaymentQuote(confirmation: string | undefined, quote: PaymentQuote): void {
  if (confirmation !== undefined && confirmation !== quote.confirmation) {
    throw new ConflictException({
      code: 'PAYMENT_QUOTE_CHANGED',
      message: 'The selected balance changed. Refresh and review the updated amount before payment.',
    });
  }
}
