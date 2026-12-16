import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { isPrivileged } from '@/auth/utils/is-privileged';
import {
  decimalAmount,
  paidPrincipal,
  type AccountedPayment,
} from '@/payments/payment-accounting';

export const CANCELED_ESTIMATE = 'Canceled';
export const CANCELED_ESTIMATE_MESSAGE =
  'This estimate is canceled. Reactivate and recalculate it before continuing.';

export function assertEstimateLifecycleAccess(
  estimate: { idUser: number } | null,
  actor: AuthUser,
) {
  if (
    !estimate ||
    (!isPrivileged(actor) &&
      !(actor.role?.name === 'dealer' && estimate.idUser === actor.id))
  )
    throw new NotFoundException('Estimate not found.');
}

export function assertEstimateNotCanceled(
  estimate: { status?: { name: string } | null } | null,
) {
  if (estimate?.status?.name === CANCELED_ESTIMATE)
    throw new ConflictException(CANCELED_ESTIMATE_MESSAGE);
}

export const paymentReceiptCount = {
  _count: { select: { receipts: true } },
} as const;

export const estimatePaymentLockSelect = {
  type: true, status: true, paidAt: true, stripeSessionId: true,
  netPaidBaseAmount: true, refundedAmount: true, refundCreditAmount: true,
  refundReviewPending: true, ...paymentReceiptCount,
} satisfies Prisma.PaymentSelect;

type PaymentHistory = AccountedPayment & {
  paidAt?: Date | string | null;
  receipts?: Array<{ id: number }>;
  _count?: { receipts: number };
};

// Una cuota puede volver a PENDING y cerrar el nuevo intento sin perder los cobros anteriores.
function hasPaymentHistory(payment: PaymentHistory): boolean {
  return Boolean(
    ['PAID', 'REFUNDED'].includes(payment.status ?? '') ||
    payment.paidAt ||
    payment.receipts?.length ||
    payment._count?.receipts ||
    paidPrincipal(payment).gt(0) ||
    decimalAmount(payment.refundedAmount).gt(0) ||
    decimalAmount(payment.refundCreditAmount).gt(0) ||
    payment.refundReviewPending,
  );
}

export function hasEstimatePaymentHistory(payments: PaymentHistory[]) {
  return payments.some(hasPaymentHistory);
}

type MaterialPayment = PaymentHistory & { type: string; stripeSessionId?: string | null };
const materialTypes = ['MATERIAL', 'INSTALLMENT'] as const;

export function isMaterialPaymentLocked(payments: MaterialPayment[]): boolean {
  return payments.some(payment =>
    materialTypes.some(type => payment.type === type) &&
    (Boolean(payment.stripeSessionId) || hasPaymentHistory(payment)),
  );
}

// El vencimiento ya protege cualquier pago confirmado o sesión abierta. Para
// materiales y cuotas también conserva el historial aunque el último intento se cierre.
export const paymentBlockingEstimateExpiry = {
  OR: [
    { status: 'PAID' },
    { stripeSessionId: { not: null } },
    {
      type: { in: [...materialTypes] },
      OR: [
        { status: 'REFUNDED' },
        { paidAt: { not: null } },
        { receipts: { some: {} } },
        { netPaidBaseAmount: { gt: 0 } },
        { refundedAmount: { gt: 0 } },
        { refundCreditAmount: { gt: 0 } },
        { refundReviewPending: true },
      ],
    },
  ],
} satisfies Prisma.PaymentWhereInput;

export function assertNoEstimatePaymentHistory(
  payments: Parameters<typeof hasEstimatePaymentHistory>[0],
) {
  if (hasEstimatePaymentHistory(payments))
    throw new ConflictException(
      'This estimate has payment or refund history and cannot be canceled or reactivated here.',
    );
}
