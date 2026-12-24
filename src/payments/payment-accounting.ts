import Decimal from 'decimal.js';

type Money = Decimal.Value | { toString(): string } | null | undefined;
export type AccountedPayment = {
  status?: string;
  baseAmount?: Money;
  netPaidBaseAmount?: Money;
  creditApplied?: Money;
  creditTransferred?: Money;
  creditReserved?: Money;
  originalBaseAmount?: Money;
  refundedAmount?: Money;
  refundCreditAmount?: Money;
  refundReviewPending?: boolean;
  refundReviewBaseAmount?: Money;
};

export const decimalAmount = (value: Money) =>
  new Decimal(value == null ? 0 : String(value));

export const isZeroConfirmation = (payment: AccountedPayment) =>
  payment.status === 'PAID' && payment.baseAmount != null && decimalAmount(payment.baseAmount).isZero() &&
  decimalAmount(payment.netPaidBaseAmount).isZero() && decimalAmount(payment.originalBaseAmount).isZero() &&
  decimalAmount(payment.refundedAmount).isZero() && decimalAmount(payment.refundCreditAmount).isZero() &&
  !payment.refundReviewPending;

// La confirmación por $0 cubierta por el depósito pudo no generar recibo.
export const canCollectInstallmentBalance = (payment: AccountedPayment, installationCanceled: boolean) =>
  payment.status === 'PAID' && !payment.refundReviewPending && (
    (payment.netPaidBaseAmount != null && payment.originalBaseAmount != null) ||
    (installationCanceled && isZeroConfirmation(payment))
  );

export const paidPrincipal = (payment: AccountedPayment) =>
  payment.netPaidBaseAmount != null
    ? Decimal.max(0, decimalAmount(payment.netPaidBaseAmount))
    : payment.status === 'PAID'
      ? decimalAmount(payment.baseAmount)
      : new Decimal(0);

// Only funds still assigned to this project settle its milestones. Cash
// reporting and refunds continue to use the original receipt ledger.
export const appliedPrincipal = (payment: AccountedPayment) => Decimal.max(0,
  paidPrincipal(payment).add(decimalAmount(payment.creditApplied)).minus(decimalAmount(payment.creditTransferred)));

// Remeasurement retains the net principal only, excluding fees and refund credits.
export function netInstallationDeposit(payments: readonly (AccountedPayment & { type: string })[]) {
  const net = payments.reduce((sum, payment) => payment.type === 'INSTALLATION_DEPOSIT'
    ? sum.plus(paidPrincipal(payment)) : sum, new Decimal(0));
  return Decimal.max(0, net).toDecimalPlaces(2);
}

export const hasRefundHistory = (payment?: AccountedPayment | null) =>
  Boolean(
    payment &&
      payment.netPaidBaseAmount != null &&
      decimalAmount(payment.refundedAmount).gt(0),
  );

export const remainingRefundBalance = (payment: AccountedPayment) =>
  Decimal.max(
    0,
    decimalAmount(payment.originalBaseAmount ?? payment.baseAmount)
      .minus(paidPrincipal(payment))
      .minus(decimalAmount(payment.creditApplied))
      .minus(decimalAmount(payment.refundCreditAmount)),
  );

// The payment picker needs eligibility only. The exact remainder is quoted at checkout.
export function withReviewedBalance<T extends AccountedPayment>(payment: T) {
  return hasRefundHistory(payment)
    ? { ...payment, hasReviewedBalance: !payment.refundReviewPending && remainingRefundBalance(payment).gt(0) }
    : payment;
}

export const paymentIsCovered = (payment?: AccountedPayment | null) =>
  Boolean(
    payment &&
      !payment.refundReviewPending &&
      (payment.originalBaseAmount != null || hasRefundHistory(payment)
        ? remainingRefundBalance(payment).eq(0)
          && (payment.status === 'PAID' || appliedPrincipal(payment).gt(0)
            || decimalAmount(payment.refundCreditAmount).gt(0))
        : payment.status === 'PAID'),
  );

export function cents(value: Money): number {
  const amount = decimalAmount(value).mul(100);
  if (
    !amount.isInteger() ||
    !Number.isSafeInteger(amount.toNumber()) ||
    amount.lt(0)
  ) {
    throw new Error('Invalid monetary amount.');
  }
  return amount.toNumber();
}

// Reparte centavos exactos; la suma nunca supera el importe capturado disponible.
export function distributeCents(total: number, capacities: number[]): number[] {
  const capacity = capacities.reduce((sum, value) => sum + value, 0);
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    capacities.some((n) => !Number.isSafeInteger(n) || n < 0) ||
    total > capacity
  ) {
    throw new Error('Refund exceeds the unrefunded receipt amount.');
  }
  if (!capacity) return capacities.map(() => 0);
  if (!Number.isSafeInteger(capacity))
    throw new Error('Allocation capacity is too large.');
  const denominator = BigInt(capacity);
  const products = capacities.map((value) => BigInt(total) * BigInt(value));
  const result = products.map((value) => Number(value / denominator));
  const fractions = products.map((value) => value % denominator);
  let remaining = total - result.reduce((sum, value) => sum + value, 0);
  const order = capacities
    .map((_, index) => index)
    .sort((a, b) =>
      fractions[a] === fractions[b]
        ? a - b
        : fractions[a] > fractions[b]
          ? -1
          : 1,
    );
  for (const index of order) {
    if (!remaining) break;
    if (result[index] < capacities[index]) {
      result[index]++;
      remaining--;
    }
  }
  return result;
}

// Match the ledger's material vs non-material rounding first. Subdividing the
// remainder in a second step keeps a mixed refund and its replacement exact.
export function refundedComponentSurcharge(returned: number, surcharge: number[]) {
  const [material, ...rest] = surcharge;
  const [first, remaining] = distributeCents(returned, [material, rest.reduce((sum, n) => sum + n, 0)]);
  return [first, ...distributeCents(remaining, rest)];
}
