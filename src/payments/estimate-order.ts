import { ConflictException } from '@nestjs/common';
import { InstallationJobStatus, type Payment, PaymentStatus, PaymentType, Prisma } from '@prisma/client';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { reconcileCompanyProfit } from '@/company-profits/company-profit-ledger';
import { billingEstimate } from '@/dealer-network/dealer-network';
import { calculateEstimateDiscount } from '@/estimates/discounts/estimate-discount';
import type { NotificationsService } from '@/notifications/notifications.service';
import { calculateMaterialFinancials, resolveMaterialSaleSubtotal } from '@/orders/order-material-financials';
import { PENDING_ORDER_REVIEW, planSnapshot } from '@/payment-plans/payment-plan';
import { getPaymentSchedule, hasOutstandingOrderInstallments, preOrderMaterialCredits, synchronizeScheduleChanges } from '@/payment-plans/payment-schedule';
import { snapshotReferralReward } from '@/referrals/referral-terms';
import { appliedPrincipal } from './payment-accounting';

export const paymentEstimateInclude = {
  order: true, status: true, installationJob: true, user: { include: { role: true } },
  fulfillment: { select: { revision: true, choice: true } },
} satisfies Prisma.EstimateInclude;
export type PaymentWithEstimate = Prisma.PaymentGetPayload<{
  include: { estimate: { include: typeof paymentEstimateInclude } };
}>;

type Schedule = NonNullable<Awaited<ReturnType<typeof getPaymentSchedule>>>;

// Un segundo intento cancelado puede compartir la fila del abono original.
// El depósito o una cuota futura por sí solos no confirman la primera cuota.
export function initialPaymentConfirmed(payment: Payment) {
  return !payment.refundReviewPending &&
    (payment.status === PaymentStatus.PAID || payment.paidAt != null || appliedPrincipal(payment).gt(0));
}

async function loadInitialPayment(tx: Prisma.TransactionClient, idEst: number, sequence: number) {
  return tx.payment.findUnique({
    where: { idEst_type_sequence: { idEst, type: PaymentType.INSTALLMENT, sequence } },
    include: { estimate: { include: paymentEstimateInclude } },
  });
}

// Llamar solo después de aplicar la revisión, bajo el mismo bloqueo de Estimate.
// No se registra un cobro al saldar la cuota mediante una reducción.
export async function reconcileRevisedOrder(
  tx: Prisma.TransactionClient, notifications: NotificationsService, estimateId: number,
  candidate?: PaymentWithEstimate,
) {
  if (candidate && (candidate.idEst !== estimateId || candidate.estimate.order || candidate.estimate.status.name !== 'Active' ||
      !planSnapshot(candidate.estimate.paymentPlanSnapshot)?.adjustments?.some(row => row.materialRevision && Number(row.amount) < 0)))
    return false;
  const schedule = await getPaymentSchedule(tx, estimateId);
  if (!schedule || schedule.orderReviewPending || schedule.materialRevisionPending || schedule.refundReviewPending ||
      !schedule.rows.some(row => row.materialRevision && Number(row.amount) < 0)) return false;
  const initial = candidate?.sequence === schedule.initialSequence
    ? candidate : await loadInitialPayment(tx, estimateId, schedule.initialSequence);
  if (!initial || initial.estimate.order || initial.estimate.status.name !== 'Active') return false;
  return ensureEstimateOrder(tx, notifications, initial, undefined, schedule);
}

// Pagos, revisión de materiales y aprobación administrativa comparten el mismo
// control. Quien llama ya tiene el bloqueo de la fila de Estimate.
export async function ensureEstimateOrder(
  tx: Prisma.TransactionClient,
  notifications: NotificationsService,
  payment: PaymentWithEstimate,
  approvedBy?: AuthUser,
  revisedSchedule?: Schedule,
): Promise<boolean> {
  const fromRevision = Boolean(revisedSchedule);
  const estimate = payment.estimate;
  let amount = payment.creditApplied?.gt(0) ? new Prisma.Decimal(appliedPrincipal(payment).toFixed(2)) : payment.baseAmount;
  let paymentPlanSnapshot: Prisma.InputJsonValue | undefined;
  if (payment.type === PaymentType.INSTALLMENT) {
    const schedule = revisedSchedule ?? await getPaymentSchedule(tx, payment.idEst);
    if (!schedule) return false;
    const initial = schedule.rows.find(row => row.sequence === schedule.initialSequence);
    if (!initial || initial.status !== 'PAID') return false;
    if (payment.sequence !== schedule.initialSequence) {
      // Puede cerrar la etapa el último ajuste. La orden sigue vinculada al
      // primer pago y todos los recibos conservan su identidad.
      const adjustment = schedule.rows.find(row => row.sequence === payment.sequence);
      if (estimate.order || adjustment?.milestone !== 'ORDER' || adjustment.kind === 'CITY_FEE') return false;
      const first = await loadInitialPayment(tx, payment.idEst, schedule.initialSequence);
      if (!first) return false;
      payment = first;
    }
    if (!estimate.order) {
      if (schedule.materialRevisionPending || schedule.estimateCanceled || estimate.units <= 0 ||
          !initialPaymentConfirmed(payment)) return false;
      // Con instalación se puede entrar en revisión. La aprobación siempre
      // exige todos los ajustes iniciales y la cotización de instalación.
      if ((!schedule.requiresOrderReview || approvedBy) && hasOutstandingOrderInstallments(schedule.rows)) return false;
      const stored = planSnapshot(estimate.paymentPlanSnapshot);
      if (schedule.installationCanceled && !stored?.installationCanceled) {
        await synchronizeScheduleChanges(tx, payment.idEst);
      } else if (stored) {
        const revised = preOrderMaterialCredits(stored, estimate);
        if (revised !== stored) paymentPlanSnapshot = revised as unknown as Prisma.InputJsonValue;
      }
      // El abono inicial puede estar repartido entre varios recibos. No sumar
      // depósitos, créditos, City Fee ni anticipos de etapas posteriores.
      amount = new Prisma.Decimal(appliedPrincipal(payment).toFixed(2));
      for (const row of schedule.rows) {
        if (row.materialRevision && row.milestone === 'ORDER' && row.kind !== 'CITY_FEE' && row.sequence !== initial.sequence)
          amount = amount.add(row.paid);
      }
    }
  }

  if (estimate.order) {
    if (estimate.order.paymentId !== payment.id) {
      throw new Error(
        `Order #${estimate.order.number} is linked to another payment.`,
      );
    }
    if (estimate.status.name === 'Ordered') return false;
    if (!['Active', PENDING_ORDER_REVIEW].includes(estimate.status.name)) {
      throw new Error(
        `Estimate #${estimate.number} has an order but cannot be reconciled from status ${estimate.status.name}.`,
      );
    }

    const orderedStatus = await tx.estimateStatus.findUnique({
      where: { name: 'Ordered' },
    });
    if (!orderedStatus) {
      throw new Error('Estimate status "Ordered" not seeded.');
    }
    await tx.estimate.update({
      where: { id: estimate.id },
      data: { statusId: orderedStatus.id },
    });
    return true;
  }

  if (estimate.installationJob && estimate.installationJob.status !== InstallationJobStatus.CANCELED && !approvedBy) {
    if (estimate.status.name === PENDING_ORDER_REVIEW) return false;
    if (estimate.status.name !== 'Active') throw new ConflictException('This paid estimate requires administrative review.');
    const reviewStatus = await tx.estimateStatus.upsert({
      where: { name: PENDING_ORDER_REVIEW }, update: {}, create: { name: PENDING_ORDER_REVIEW },
    });
    await tx.estimate.update({ where: { id: estimate.id }, data: { statusId: reviewStatus.id } });
    estimate.status = reviewStatus;
    await tx.eventLog.create({ data: {
      action: 'UPDATE', entityType: 'Estimate', entityId: estimate.id,
      userId: payment.recordedById ?? estimate.idUser,
      message: fromRevision
        ? 'Revised initial payment covered. Pending order review; no order has been created.'
        : 'First order payment confirmed. Pending order review; no order has been created.',
    } });
    await notifications.createAndSend({
      recipientId: estimate.idUser, actorId: payment.recordedById ?? estimate.idUser, notifyActor: true,
      message: fromRevision
        ? `Revised Estimate #${estimate.number} is pending order review.`
        : `Payment confirmed for Estimate #${estimate.number}. Pending order review.`,
      actionUrl: `/estimates/${estimate.id}/edit`, actionLabel: 'View estimate',
      dedupeKey: `estimate:${estimate.id}:order-review:owner`,
    }, tx);
    return true;
  }
  // Una revisión pendiente solo puede finalizar desde la acción administrativa.
  if (estimate.status.name === PENDING_ORDER_REVIEW && !approvedBy) return false;
  if (!['Active', 'Ordered', PENDING_ORDER_REVIEW].includes(estimate.status.name)) {
    throw new Error(
      `Estimate #${estimate.number} cannot create its paid material order from status ${estimate.status.name}.`,
    );
  }

  const [pendingStatus, orderedStatus] = await Promise.all([
    tx.orderStatus.findUnique({ where: { name: 'Pending' } }),
    tx.estimateStatus.findUnique({ where: { name: 'Ordered' } }),
  ]);
  if (!pendingStatus) throw new Error('Order status "Pending" not seeded.');
  if (!orderedStatus)
    throw new Error('Estimate status "Ordered" not seeded.');

  const billing = billingEstimate(estimate);
  const manualDiscount = calculateEstimateDiscount(estimate);
  const saleSubtotal = manualDiscount
    ? new Prisma.Decimal(manualDiscount.material.subtotal)
    : resolveMaterialSaleSubtotal({
    dealerMode: billing.dealerModeSnapshot,
    priceT: billing.priceT.toString(),
    customerPriceT: billing.customerPriceT.toString(),
  });
  const materialFinancials = calculateMaterialFinancials({
    saleSubtotal,
    factoryRate: estimate.rateT.toString(),
  });

  // Reserva un número único dentro de la misma transacción que crea la orden.
  const sequence = await tx.orderSequence.create({ data: {} });

  const selection = estimate.fulfillment?.choice === 'INSTALLATION' &&
    (!estimate.installationJob || estimate.installationJob.status === InstallationJobStatus.CANCELED)
    ? null : estimate.fulfillment;
  const order = await tx.order.create({
    data: {
      number: `ORD-${1000 + sequence.id}`,
      units: estimate.units,
      amount,
      price: new Prisma.Decimal(saleSubtotal.toFixed(2)),
      saleSubtotal: new Prisma.Decimal(saleSubtotal.toFixed(2)),
      rate: estimate.rateT,
      netProfit: new Prisma.Decimal(
        materialFinancials.totalProfit.toFixed(2),
      ),
      dealerModeSnapshot: estimate.dealerModeSnapshot,
      poNumber: null,
      rateReal: null,
      netProfitReal: null,
      idEst: estimate.id,
      statusId: pendingStatus.id,
      userId: estimate.idUser,
      paymentId: payment.id,
      ...(selection ? {
        // orderId is unique. Prisma only accepts the null guard as a non-unique filter.
        estimateFulfillment: { connect: { estimateId: estimate.id, revision: selection.revision, AND: [{ orderId: null }] } },
      } : {}),
    },
    include: { status: true },
  });

  if (estimate.user.role.name === 'client') {
    await snapshotReferralReward(tx, order.id, estimate.idUser);
  }

  await tx.estimate.update({
    where: { id: estimate.id },
    data: { statusId: orderedStatus.id, ...(paymentPlanSnapshot && { paymentPlanSnapshot }) },
  });

  // A deposit may already have a receipt awaiting administrative order approval.
  await reconcileCompanyProfit(tx, estimate.id);
  await tx.eventLog.create({
    data: {
      action: 'CREATE',
      entityType: 'Order',
      entityId: order.id,
      userId: approvedBy?.id ?? estimate.idUser,
      message: approvedBy ? `Order #${order.number} created after administrative review of the paid estimate.`
        : fromRevision ? `Order #${order.number} created after the approved material revision covered the initial payment.`
        : `Order #${order.number} created from paid material checkout.`,
    },
  });
  // La orden creada sí se avisa al dueño, aunque él haya iniciado el pago.
  await notifications.createAndSend(
    {
      recipientId: estimate.idUser,
      actorId: approvedBy?.id ?? payment.recordedById ?? estimate.idUser,
      notifyActor: true,
      message: `Your order #${order.number} has been created from Estimate #${estimate.number}.`,
      actionUrl: `/orders/${order.id}`,
      actionLabel: 'Open order',
      dedupeKey: `order:${order.id}:created:owner`,
    },
    tx,
  );
  await notifications.createAndSendToRoles(['admin'], {
    message: `Order #${order.number} has been created from Estimate #${estimate.number}.`,
    actionUrl: `/orders/${order.id}`,
    actionLabel: 'Open order',
    dedupeKey: `order:${order.id}:created:admin`,
  }, { db: tx });
  return true;
}
