import { CreditRefundRequest, Prisma } from '@prisma/client';
import type { NotificationsService } from '@/notifications/notifications.service';

export type ReviewNotices = Pick<NotificationsService, 'createAndSendToRoles'>;

// The caller holds the source estimate row lock. Only a successful refund
// reduces the original cash receipt. Reverse the corresponding transfer then,
// so the project stays settled throughout Stripe retries and bank reversals.
export async function transitionCreditRefund(
  tx: Prisma.TransactionClient, request: CreditRefundRequest, status: string, stripeRefundId?: string,
  notices?: ReviewNotices,
) {
  if (request.status === status && (!stripeRefundId || request.stripeRefundId === stripeRefundId)) return;
  const changed = await tx.creditRefundRequest.updateMany({
    where: { id: request.id, status: request.status },
    data: { status, ...(stripeRefundId && { stripeRefundId }) },
  });
  if (!changed.count) return;
  if (status === 'REVIEW' && notices) {
    const estimate = await tx.estimate.findUniqueOrThrow({
      where: { id: request.estimateId }, select: { number: true, order: { select: { id: true } } },
    });
    const url = estimate.order ? `/orders/${estimate.order.id}` : `/estimates/${request.estimateId}/edit`;
    await notices.createAndSendToRoles(['admin'], {
      message: `Refund of $${request.amount.toFixed(2)} for Estimate #${estimate.number} requires review.`,
      actionLabel: 'Review refund', actionUrl: url + '#refund-review',
      inAppOnly: true, dedupeKey: 'credit-refund-review:' + request.id,
    }, { db: tx });
  }
  if (!request.lotId || request.status === status) return;
  const { amount, lotId } = request;
  const completed = status === 'SUCCEEDED' && request.status !== 'SUCCEEDED';
  const reversed = request.status === 'SUCCEEDED' && status !== 'SUCCEEDED';
  if (completed || reversed) {
    const receipt = await tx.paymentReceipt.findUniqueOrThrow({ where: { id: request.receiptId } });
    await tx.payment.update({
      where: { id: receipt.paymentId },
      data: { creditTransferred: completed ? { decrement: amount } : { increment: amount } },
    });
  }
  await tx.creditLot.update({ where: { id: lotId }, data: {
    ...(completed && { returned: { increment: amount } }),
    ...(reversed && { returned: { decrement: amount } }),
    ...((status === 'FAILED' || status === 'RELEASED') && { available: { increment: amount } }),
  } });
}
