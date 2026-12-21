import { CreditRefundRequest, Prisma } from '@prisma/client';

// The caller holds the source estimate row lock. Only a successful refund
// reduces the original cash receipt. Reverse the corresponding transfer then,
// so the project stays settled throughout Stripe retries and bank reversals.
export async function transitionCreditRefund(
  tx: Prisma.TransactionClient, request: CreditRefundRequest, status: string, stripeRefundId?: string,
) {
  if (request.status === status && (!stripeRefundId || request.stripeRefundId === stripeRefundId)) return;
  const changed = await tx.creditRefundRequest.updateMany({
    where: { id: request.id, status: request.status },
    data: { status, ...(stripeRefundId && { stripeRefundId }) },
  });
  if (!changed.count || !request.lotId) return;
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
  if (request.status === 'FAILED' && status !== 'FAILED') {
    // Late bank correction after release. Do not allow any further use of disputed funds.
    await tx.creditLot.update({ where: { id: lotId }, data: { frozen: true } });
  }
  await tx.creditLot.update({ where: { id: lotId }, data: {
    ...(completed && { returned: { increment: amount } }),
    ...(reversed && { returned: { decrement: amount } }),
    ...(status === 'FAILED' && { available: { increment: amount } }),
  } });
}
