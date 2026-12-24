import { billingEstimate } from '@/dealer-network/dealer-network';
import { changeOrderInstallments } from './change-order-installments';
import { CANCELED_ESTIMATE, assertEstimateNotCanceled, hasEstimatePaymentHistory } from '@/estimates/estimate-lifecycle-policy';
import { type AccountedPayment, hasRefundHistory, isZeroConfirmation, paymentIsCovered } from '@/payments/payment-accounting';
import { priorityPolicy } from '@/payments/priority-allocation';
import { SCHEDULE_DEPOSIT_TERMS } from '@/installation/installation-deposit-terms';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { GlobalParameterKey, type PaymentType, Prisma } from '@prisma/client';
import { calculateEstimateDiscount } from '@/estimates/discounts/estimate-discount';
import { internalCustomerChargeAdditionsForEstimate } from '@/estimates/estimate-customer-charges.summary';
import {
  allocateSchedule,
  paymentsForSchedule,
  defaultPlan,
  effectivePlanDefinition,
  hasRetainedInstallationDeposit,
  hasSeparateInstallation,
  installmentComponentAmounts,
  materialOnlyUpfrontStatus,
  Milestone,
  money,
  PlanSnapshot,
  PENDING_ORDER_REVIEW,
  planRows,
  planSnapshot,
  ScheduleAmounts,
  ScheduleRow,
  validatePlan,
} from './payment-plan';

export const scheduleInclude = {
  user: { select: { dealerMode: true, role: { select: { name: true } } } },
  customerCharges: true,
  status: true,
  materialRevisions: { where: { activeSlot: 1 }, select: { id: true }, take: 1 },
  payments: true,
  order: { include: { status: true } },
  installationJob: {
    include: {
      permit: true,
      appointments: {
        where: { type: 'INSTALLATION', status: 'ACCEPTED' },
        take: 1,
      },
      quotes: { orderBy: { version: 'desc' as const }, take: 1, include: { lines: true } },
    },
  },
} satisfies Prisma.EstimateInclude;

export async function resolveNewPlan(
  db: Prisma.TransactionClient,
  userId: number,
): Promise<PlanSnapshot> {
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    include: { role: true },
  });
  const id = user.paymentPlanId ?? user.role.paymentPlanId;
  const plan = id ? await db.paymentPlan.findUnique({ where: { id } }) : null;
  return {
    version: 1,
    planId: plan?.id ?? null,
    name: plan?.name ?? 'Material upfront / installation before work',
    definition: plan ? validatePlan(plan.definition) : defaultPlan,
  };
}

type PlanPayment = Parameters<typeof hasEstimatePaymentHistory>[0][number] & {
  type?: string;
  stripeSessionId?: string | null;
  stripePaymentIntentId?: string | null;
};

// Solo para elegir las cuotas de materiales. El historial completo sigue
// protegiendo la edición, los permisos y los recibos del estimado.
function hasPlanPaymentHistory(payments: PlanPayment[], installationCanceled: boolean) {
  if (!installationCanceled) return hasEstimatePaymentHistory(payments);
  return hasEstimatePaymentHistory(payments.filter(payment =>
    payment.type !== 'INSTALLATION_DEPOSIT' &&
    !(payment.type === 'INSTALLMENT' && isZeroConfirmation(payment))));
}

function hasOpenCheckout(payments: PlanPayment[]) {
  return payments.some(payment => (payment.status === 'PENDING' && payment.stripeSessionId) ||
    (payment.stripePaymentIntentId && !payment.stripeSessionId));
}

// A list may share the parameter read within a request, never the customer's plan.
export type PaymentPlanReads = { materialOnlyThreshold?: Promise<string> };

// Los estimados sin pagos usan la configuración vigente, sin depender de su fecha.
// La lectura no escribe registros; el checkout guarda las condiciones al cobrar.
export async function withCurrentPaymentPlan<T extends {
  paymentPlanSnapshot?: unknown;
  payments?: PlanPayment[];
  installationJob?: { status: string } | null;
  order?: unknown;
}>(db: Prisma.TransactionClient, estimate: T, reads: PaymentPlanReads = {}): Promise<T> {
  const snapshot = paymentPlanForEstimate(estimate);
  if (!snapshot) return estimate;
  if (snapshot !== estimate.paymentPlanSnapshot) estimate = { ...estimate, paymentPlanSnapshot: snapshot };
  if (hasPlanPaymentHistory(estimate.payments ?? [], Boolean(snapshot.installationCanceled && !estimate.order))) {
    if (snapshot.locked || !snapshot.materialOnlyUpfront) return estimate;
    const preserved = { ...snapshot };
    delete preserved.materialOnlyUpfront;
    return { ...estimate, paymentPlanSnapshot: preserved };
  }
  if (estimate.installationJob && estimate.installationJob.status !== 'CANCELED') return estimate;
  if (hasOpenCheckout(estimate.payments ?? [])) return estimate;
  reads.materialOnlyThreshold ??= db.globalParameter.findUnique({
    where: { key: GlobalParameterKey.MATERIAL_ONLY_UPFRONT_THRESHOLD },
  }).then(parameter => money(parameter?.value.toString() ?? '0'));
  const current = { ...snapshot,
    materialOnlyUpfront: { version: 1 as const, threshold: await reads.materialOnlyThreshold },
  };
  delete current.locked;
  delete current.adjustments;
  return { ...estimate, paymentPlanSnapshot: current };
}

export function scheduleAmounts(estimate: any): ScheduleAmounts {
  const additions = internalCustomerChargeAdditionsForEstimate(estimate);
  estimate = billingEstimate(estimate);
  const job =
    estimate.installationJob?.status === 'CANCELED'
      ? null
      : estimate.installationJob;
  const discount = calculateEstimateDiscount(estimate, job);
  return {
    material: money(new Prisma.Decimal(
      discount?.material.total ??
        String(
          estimate.dealerModeSnapshot === 'INTERNAL'
            ? estimate.customerTotalPayable
            : estimate.totalPayable,
        ),
    ).add(job ? 0 : additions.custom)),
    installation: money(new Prisma.Decimal(
      discount?.installation.total ?? String(job?.quotes?.[0]?.total ?? 0),
    ).add(additions.installation).add(job ? additions.custom : 0)),
    permit: money(new Prisma.Decimal(
      discount?.permit.total ?? String(job?.permit?.permitFeeSnapshot ?? 0),
    ).add(additions.permit)),
    city: money(new Prisma.Decimal(discount?.city.total ?? String(job?.permit?.cityFee ?? 0)).add(additions.city)),
  };
}

// El anticipo cubre la remedición si se cancela antes de crear la orden.
// Conservamos el plan contratado y sus abonos, pero cambian las cuotas aplicables.
export function paymentPlanForEstimate(estimate: any): PlanSnapshot | null {
  const snapshot = planSnapshot(estimate?.paymentPlanSnapshot);
  if (!snapshot || snapshot.installationCanceled || !hasRetainedInstallationDeposit(estimate) ||
      !hasEstimatePaymentHistory((estimate.payments ?? []).filter((p: any) => p.type === 'INSTALLATION_DEPOSIT')))
    return snapshot;
  const materialPlan: PlanSnapshot = { ...snapshot, installationCanceled: true };
  delete materialPlan.materialOnlyUpfront;
  delete materialPlan.locked;
  delete materialPlan.adjustments;
  if (snapshot.locked && hasPlanPaymentHistory(estimate.payments, true)) {
    const amounts = scheduleAmounts(estimate);
    materialPlan.locked = {
      amounts, rows: planRows(materialPlan, amounts, false), withInstallation: false, at: snapshot.locked.at,
    };
  }
  return materialPlan;
}

// El City Fee agregado por separado y las cuotas de etapas posteriores
// no condicionan la creación de la orden.
export function hasOutstandingOrderInstallments(rows: ReturnType<typeof allocateSchedule>['rows']) {
  return rows.some(row => row.milestone === 'ORDER' && row.kind !== 'CITY_FEE' &&
    (Number(row.balance) > 0 || row.status === 'REVIEW'));
}

// Incluye revisiones que se guardaron antes de distinguir el crédito por etapa.
// Al convertir se conserva el reparto. Las órdenes existentes y los ajustes
// históricos de etapa única mantienen sus reglas originales.
export function preOrderMaterialCredits(snapshot: PlanSnapshot, estimate: { order?: unknown; status?: { name: string } }) {
  if (estimate.order || !['Active', PENDING_ORDER_REVIEW].includes(estimate.status?.name ?? '')) return snapshot;
  const needsCredit = (row: ScheduleRow) =>
    row.materialRevision && row.planAdjustment && !row.creditByMilestone;
  if (!snapshot.adjustments?.some(needsCredit)) return snapshot;
  return {
    ...snapshot,
    adjustments: snapshot.adjustments.map(row => needsCredit(row) ? { ...row, creditByMilestone: true } : row),
  };
}

// A separate City Fee or later installment can be payable without blocking release.
function blocksMaterialRelease(row: ReturnType<typeof allocateSchedule>['rows'][number]) {
  return row.kind !== 'CITY_FEE' && ['ORDER', 'RELEASE'].includes(row.milestone) &&
    (row.status === 'REVIEW' || Number(row.balance) !== 0);
}

// A checkout opened before the new rule can already have accepted terms,
// even when its card session later expired without a successful payment.
export function honorsFirstOrderDeposit(job: { depositTermsAcceptedAt?: Date | null; depositTermsSnapshot?: string | null } | null | undefined) {
  return Boolean(job?.depositTermsAcceptedAt && job.depositTermsSnapshot === SCHEDULE_DEPOSIT_TERMS);
}

export function buildPaymentSchedule(estimate: any) {
  const stored = paymentPlanForEstimate(estimate);
  if (!stored) return null;
  const snapshot = preOrderMaterialCredits(stored, estimate);
  const job =
    estimate.installationJob?.status === 'CANCELED'
      ? null
      : estimate.installationJob;
  const quote = job?.quotes?.[0];
  const amounts = scheduleAmounts(estimate);
  const effectiveDefinition = effectivePlanDefinition(snapshot, amounts, Boolean(job));
  const installments = snapshot.locked?.rows ?? planRows({ ...snapshot, definition: effectiveDefinition }, amounts, Boolean(job));
  const rows = [...installments, ...(snapshot.adjustments ?? [])];
  // La instalación exige las cuotas originales y los ajustes previos al trabajo.
  // La etapa COMPLETE no bloquea su inicio ni se cobra antes obligatoriamente.
  const installationMilestone = installments.some(row => row.milestone === 'INSTALL')
    ? 'INSTALL'
    : installments.some(row => row.milestone === 'RELEASE') ? 'RELEASE' : 'ORDER';
  const installationSequences = new Set(
    installments.filter(row => row.milestone === installationMilestone).map(row => row.sequence),
  );
  if (job && !estimate.order && rows[0]) rows[0] = { ...rows[0], description: 'Payment submits the estimate for administrative order review. An administrator creates the order after reviewing the project.' };
  const orderStatus = estimate.order?.status?.name;
  const available: Milestone[] = [];
  if (
    !estimate.order &&
    ['Active', PENDING_ORDER_REVIEW].includes(estimate.status?.name) &&
    estimate.units > 0 &&
    (!job ||
      (quote?.status === 'APPROVED' &&
        ['MATERIAL_PAYMENT_PENDING', 'PERMIT_PAYMENT_PENDING', 'PERMIT_PROCESSING'].includes(job.status)))
  )
    available.push('ORDER');
  if (estimate.order) {
    available.push('ORDER');
    if (
      [
        'Awaiting release',
        'Preparing for pickup',
        'Ready to pick up',
        'Picked up',
        'Delivered',
        'Installation in progress',
        'Installed',
      ].includes(orderStatus)
    )
      available.push('RELEASE');
    if (
      job &&
      quote?.status === 'APPROVED' &&
      [
        'Preparing for pickup',
        'Ready to pick up',
        'Picked up',
        'Delivered',
        'Installation in progress',
        'Installed',
      ].includes(orderStatus)
    )
      available.push('INSTALL');
    if (
      job?.completedAt ||
      job?.status === 'COMPLETED' ||
      orderStatus === 'Installed'
    )
      available.push('COMPLETE');
  }
  const depositAppliesToInstallation = hasSeparateInstallation(snapshot) && !honorsFirstOrderDeposit(job) &&
    Boolean(priorityPolicy(snapshot, job?.id, estimate.payments ?? [], estimate.order));
  const allocation = allocateSchedule(
    rows,
    paymentsForSchedule(snapshot, estimate.payments ?? []),
    available,
    Boolean(estimate.order),
    snapshot.installationCanceled,
    depositAppliesToInstallation ? installmentComponentAmounts(snapshot, amounts, 'installation') : undefined,
  );
  // Una devolución pendiente sigue bloqueando el pago completo, aun fuera del plan.
  if (snapshot.installationCanceled && estimate.payments?.some((p: any) => p.refundReviewPending))
    allocation.refundReviewPending = true;
  // La cuota inicial puede volver a tener saldo después de una devolución.
  // Solo cambia su presentación; la orden y los importes permanecen intactos.
  const initialInstallment = allocation.rows.find(
    row => row.sequence === installments[0]?.sequence,
  );
  if (
    estimate.order &&
    initialInstallment?.milestone === 'ORDER' &&
    Number(initialInstallment.balance) > 0
  ) {
    initialInstallment.title = 'Outstanding balance · First installment';
    initialInstallment.description =
      'Remaining balance of the first installment for your existing order.';
  }
  const installationPending = Boolean(job && quote?.status !== 'APPROVED');
  const cityFeePending = Boolean(job?.permit && job.permit.cityFee == null);
  const provisional = cityFeePending || (!snapshot.locked && installationPending);
  const orderReviewPending = !estimate.order && estimate.status?.name === PENDING_ORDER_REVIEW;
  // Las fechas de exigibilidad no impiden adelantar voluntariamente el saldo aprobado.
  const fullBalanceRows = allocation.rows.filter(row =>
    Number(row.balance) > 0 || row.status === 'DUE' || row.sequence === allocation.next?.sequence,
  );
  const fullBalanceAmount = fullBalanceRows.reduce((total, row) => total.add(row.balance), new Prisma.Decimal(0));
  const fullBalance = fullBalanceAmount.gt(0) && !installationPending && !allocation.refundReviewPending &&
    estimate.units > 0 && (Boolean(estimate.order) || available.includes('ORDER') || orderReviewPending) &&
    ['Active', PENDING_ORDER_REVIEW, 'Ordered'].includes(estimate.status?.name) &&
    !['Canceled', 'Cancelled'].includes(orderStatus)
    ? { amount: fullBalanceAmount.toFixed(2), sequences: fullBalanceRows.map(row => row.sequence) }
    : null;
  const orderReviewBlockedReason = !orderReviewPending ? null
    : estimate.units <= 0 ? 'At least one material unit is required to create an order.'
    : installationPending ? 'The installation quote must be approved before the order can be created.'
    : hasOutstandingOrderInstallments(allocation.rows)
      ? 'Pay the outstanding order installment or approved project adjustment before creating the order.'
      : null;
  const provisionalMessage = !provisional
    ? null
    : installationPending && cityFeePending
      ? 'Amounts are preliminary until the installation quote and City Fee are finalized.'
      : installationPending
        ? 'Amounts are preliminary until the installation quote is finalized.'
        : snapshot.locked
          ? 'Project total excludes the pending City Fee. It will be added as a separate adjustment; original installments remain unchanged.'
          : 'Amounts are preliminary until the City Fee is finalized.';
  const canRelease = Boolean(estimate.order) && !allocation.rows.some(blocksMaterialRelease);
  const materialRevisionPending = Boolean(estimate.materialRevisions?.some((revision: any) => revision.activeSlot === undefined || revision.activeSlot === 1));
  const estimateCanceled = estimate.status?.name === CANCELED_ESTIMATE;
  return {
    ...allocation,
    ...(depositAppliesToInstallation && { depositAppliesToInstallation: true }),
    ...(snapshot.installationCanceled && { installationCanceled: true }),
    ...((materialRevisionPending || estimateCanceled) ? { next: null } : {}),
    estimateCanceled,
    materialRevisionPending,
    name: snapshot.name,
    requiresOrderReview: Boolean(job && !estimate.order),
    orderReviewPending,
    orderReviewBlockedReason: materialRevisionPending ? 'Finish or cancel the pending material revision before continuing.' : orderReviewBlockedReason,
    fullBalance: materialRevisionPending || estimateCanceled ? null : fullBalance,
    cityFeePending,
    provisional,
    provisionalMessage,
    canRelease: canRelease && !materialRevisionPending && !estimateCanceled,
    canInstall:
      !materialRevisionPending && !estimateCanceled &&
      // Una devolución puede reabrir cuotas anteriores después de pagar INSTALL.
      canRelease &&
      installationSequences.size > 0 &&
      allocation.rows.every(
        (row) => !(installationSequences.has(row.sequence) || ((row.materialRevision || row.planAdjustment) && row.milestone === 'INSTALL')) || (Number(row.balance) === 0 && row.status !== 'REVIEW'),
      ),
    initialSequence: rows[0]?.sequence ?? 1,
  };
}

export async function getPaymentSchedule(
  db: Prisma.TransactionClient,
  estimateId: number,
) {
  const estimate = await db.estimate.findUnique({
    where: { id: estimateId },
    include: scheduleInclude,
  });
  const schedule = estimate ? buildPaymentSchedule(await withCurrentPaymentPlan(db, estimate)) : null;
  if (!schedule) return null;
  // Presentation only. Keep persisted plan rows and signed terms unchanged.
  return {
    ...schedule,
    rows: schedule.rows.map(row => ({
      ...row, paidAndCredited: new Prisma.Decimal(row.paid).add(row.credit).toFixed(2),
    })),
  };
}

async function loadInstallmentSchedule(db: Prisma.TransactionClient, estimateId: number) {
  const persisted = await db.estimate.findUniqueOrThrow({
    where: { id: estimateId },
    include: scheduleInclude,
  });
  const estimate = await withCurrentPaymentPlan(db, persisted);
  assertEstimateNotCanceled(estimate);
  const snapshot = planSnapshot(estimate.paymentPlanSnapshot);
  if (!snapshot)
    throw new BadRequestException(
      'This estimate uses its original payment terms.',
    );
  return { persisted, estimate, snapshot, schedule: buildPaymentSchedule(estimate)! };
}

export type InstallmentPreviewReads = {
  estimateId: number;
  tx: Prisma.TransactionClient;
  plan?: Awaited<ReturnType<typeof loadInstallmentSchedule>>;
};

export async function installmentContext(
  db: Prisma.TransactionClient,
  estimateId: number,
  sequence?: number,
  preview = false,
  allowAdvance = false,
  reads?: InstallmentPreviewReads,
) {
  const shared = preview && reads?.tx === db && reads.estimateId === estimateId ? reads : undefined;
  const plan = shared?.plan ?? await loadInstallmentSchedule(db, estimateId);
  if (shared) shared.plan = plan;
  const { persisted, estimate, snapshot, schedule } = plan;
  if (!preview && schedule.materialRevisionPending)
    throw new ConflictException('Finish or cancel the pending material revision before paying an installment.');
  const row =
    sequence == null
      ? schedule.next
      : schedule.rows.find((row) => row.sequence === sequence);
  const advanceAvailable = allowAdvance && schedule.fullBalance?.sequences.includes(row?.sequence ?? -1);
  if (!row || row.status === 'REVIEW' || (!advanceAvailable && row.status !== 'DUE' && row.sequence !== schedule.next?.sequence))
    throw new ConflictException(
      'This installment is not available for payment. Refresh the payment schedule.',
    );
  const savePlan = !preview && (!snapshot.locked || snapshot !== persisted.paymentPlanSnapshot);
  if (!preview && !snapshot.locked) {
    const amounts = scheduleAmounts(estimate);
    const withInstallation = Boolean(estimate.installationJob && estimate.installationJob.status !== 'CANCELED');
    const effectiveDefinition = effectivePlanDefinition(snapshot, amounts, withInstallation);
    const upfront = materialOnlyUpfrontStatus(snapshot, amounts, withInstallation);
    snapshot.locked = {
      amounts,
      rows: planRows({ ...snapshot, definition: effectiveDefinition }, amounts, withInstallation),
      ...(upfront ? {
        effectiveDefinition, materialOnlyUpfrontApplied: upfront.applied, withInstallation,
      } : {}),
      at: new Date().toISOString(),
    };
  }
  if (savePlan) {
    await db.estimate.update({
      where: { id: estimateId },
      data: {
        paymentPlanSnapshot: snapshot as unknown as Prisma.InputJsonValue,
      },
    });
  }
  return { row, schedule, snapshot };
}

// Solo después de verificar que no hay orden, cobros de cuotas ni checkout activo.
// Descartar el cálculo de un intento abandonado conserva el plan contratado.
export async function discardUnpaidInstallmentCalculation(
  db: Prisma.TransactionClient, estimateId: number, paymentPlanSnapshot: unknown,
) {
  const stored = planSnapshot(paymentPlanSnapshot);
  if (!stored?.locked) return;
  const snapshot = { ...stored };
  delete snapshot.locked;
  delete snapshot.adjustments;
  await db.estimate.update({
    where: { id: estimateId },
    data: { paymentPlanSnapshot: snapshot as unknown as Prisma.InputJsonValue },
  });
}

// Las modificaciones aprobadas son cargos separados; las cuotas originales y sus pagos no se reescriben.
export async function synchronizeScheduleChanges(
  db: Prisma.TransactionClient,
  estimateId: number,
  options: { approvedMaterialRevision?: boolean; materialRevisionId?: number } = {},
) {
  const estimate = await db.estimate.findUnique({
    where: { id: estimateId },
    include: scheduleInclude,
  });
  const snapshot = paymentPlanForEstimate(estimate);
  if (!estimate || !snapshot) return;
  if (snapshot !== estimate.paymentPlanSnapshot) {
    if (hasOpenCheckout(estimate.payments))
      throw new ConflictException('Cancel the open checkout before changing the payment schedule.');
    const current = await withCurrentPaymentPlan(db, { ...estimate, paymentPlanSnapshot: snapshot });
    await db.estimate.update({
      where: { id: estimateId },
      data: { paymentPlanSnapshot: current.paymentPlanSnapshot as unknown as Prisma.InputJsonValue },
    });
    return;
  }
  if (!snapshot.locked) return;
  const job =
    estimate.installationJob?.status === 'CANCELED'
      ? null
      : estimate.installationJob;
  const unpaid = job
    ? !estimate.order && !estimate.payments.some(
      payment => payment.type === 'INSTALLMENT' && (payment.status === 'PAID' || payment.netPaidBaseAmount != null),
    )
    : !hasPlanPaymentHistory(estimate.payments, Boolean(snapshot.installationCanceled && !estimate.order));
  const scopeChanged = snapshot.locked.withInstallation !== undefined &&
    snapshot.locked.withInstallation !== Boolean(job);
  // Una instalación recién solicitada tiene cotización preliminar. Sin pagos,
  // cancelar el checkout permite abandonar también las cuotas del alcance anterior.
  if (job && job.quotes[0]?.status !== 'APPROVED' && !options.approvedMaterialRevision && !(unpaid && scopeChanged)) return;
  const current = scheduleAmounts(estimate);
  const previous =
    snapshot.adjustments?.at(-1)?.amounts ?? snapshot.locked.amounts;
  if (
    !scopeChanged &&
    Object.keys(current).every(
      (key) =>
        current[key as keyof ScheduleAmounts] ===
        previous[key as keyof ScheduleAmounts],
    )
  )
    return;
  if (hasOpenCheckout(estimate.payments))
    throw new ConflictException(
      'Cancel the open checkout before changing the payment schedule.',
    );
  if (unpaid) {
    return discardUnpaidInstallmentCalculation(db, estimateId, snapshot);
  }
  // El City Fee conocido después del primer pago no redistribuye las cuotas.
  // Se registra por separado incluso si también cambió otro importe del proyecto.
  const cityDelta = new Prisma.Decimal(current.city).minus(previous.city);
  const withoutCityChange = { ...current, city: previous.city };
  const adjustments = [...(snapshot.adjustments ?? [])];
  const previousSequences = snapshot.installationCanceled
    ? estimate.payments.filter(p => p.type === 'INSTALLMENT').map(p => p.sequence) : [];
  const nextSequence = () => Math.max(100, ...previousSequences, ...adjustments.map(row => row.sequence)) + 1;
  const changedBases = (['material', 'installation', 'permit'] as const)
    .some(key => current[key] !== previous[key]);
  if (changedBases) {
    // No se elige una sola etapa por el estado de la orden. Cada diferencia
    // conserva las bases, porcentajes y etapas del plan ya contratado.
    // Si se canceló la instalación, su reducción aún usa la variante original.
    const withInstallation = Boolean(job) || new Prisma.Decimal(previous.installation).gt(0);
    const firstSequence = nextSequence();
    adjustments.push(...changeOrderInstallments(
      snapshot, previous, withoutCityChange, withInstallation, firstSequence,
      firstSequence - 100,
      options.approvedMaterialRevision
        ? { materialRevision: true, materialRevisionId: options.materialRevisionId }
        : {},
    ));
  }
  if (!cityDelta.eq(0)) {
    adjustments.push({
      sequence: nextSequence(),
      kind: 'CITY_FEE', milestone: 'ORDER', title: 'City Fee adjustment',
      description: cityDelta.lt(0) ? 'City Fee reduced. The difference is credited to the project balance.' : 'City Fee added after the first installment. Review and accept this amount before payment. Original installments remain unchanged.',
      amount: money(cityDelta.toString()), amounts: current,
    });
  }
  await db.estimate.update({
    where: { id: estimateId },
    data: { paymentPlanSnapshot: preOrderMaterialCredits({ ...snapshot, adjustments }, estimate) as unknown as Prisma.InputJsonValue },
  });
}

type MilestonePaymentStatus = 'DUE' | 'REVIEW' | null;
type LegacyPayment = AccountedPayment & { type: PaymentType };

function legacyMilestoneTypes(milestone: 'RELEASE' | 'INSTALL'): PaymentType[] {
  return milestone === 'RELEASE' ? ['MATERIAL'] : ['INSTALLATION', 'INSTALLATION_DEPOSIT'];
}

// Legacy orders have no installments. Only an unresolved refund reopens this gate.
export function legacyMilestonePaymentStatus(
  payments: readonly LegacyPayment[],
  milestone: 'RELEASE' | 'INSTALL',
): MilestonePaymentStatus {
  const types = legacyMilestoneTypes(milestone);
  let status: MilestonePaymentStatus = null;
  for (const payment of payments) {
    if (!types.includes(payment.type) || !(hasRefundHistory(payment) || payment.refundReviewPending) ||
        paymentIsCovered(payment)) continue;
    if (payment.refundReviewPending) return 'REVIEW';
    status = 'DUE';
  }
  return status;
}

export function materialReleasePaymentStatus(
  schedule: ReturnType<typeof buildPaymentSchedule>,
  estimate: { status?: { name: string }; materialRevisions?: { id: number }[]; payments: readonly LegacyPayment[] },
): MilestonePaymentStatus {
  if (!schedule) {
    if (estimate.status?.name === CANCELED_ESTIMATE || estimate.materialRevisions?.length) return null;
    return legacyMilestonePaymentStatus(estimate.payments, 'RELEASE');
  }
  if (schedule.canRelease || schedule.materialRevisionPending || schedule.estimateCanceled) return null;
  const blocked = schedule.rows.filter(blocksMaterialRelease);
  if (blocked.some(row => row.status === 'REVIEW')) return 'REVIEW';
  return blocked.some(row => row.status === 'DUE') ? 'DUE' : null;
}

export async function assertScheduleMilestone(
  db: Prisma.TransactionClient,
  estimateId: number,
  milestone: 'RELEASE' | 'INSTALL',
) {
  const schedule = await getPaymentSchedule(db, estimateId);
  if (!schedule) {
    const payments = await db.payment.findMany({ where: { idEst: estimateId,
      type: { in: legacyMilestoneTypes(milestone) },
    } });
    if (legacyMilestonePaymentStatus(payments, milestone)) {
      throw new BadRequestException('The required payment has a refund or balance under review. Resolve it before continuing.');
    }
  }
  if (
    schedule &&
    !(milestone === 'RELEASE' ? schedule.canRelease : schedule.canInstall)
  )
    throw new BadRequestException(
      milestone === 'RELEASE'
        ? 'Pay the installments required for material release before pickup or delivery.'
        : 'Pay the installments required before installation.',
    );
  return schedule;
}

// Los estados operativos avanzan con las cuotas previas al trabajo; la cuota final no bloquea la instalación.
export async function refreshScheduledInstallation(
  db: Prisma.TransactionClient,
  estimateId: number,
) {
  const estimate = await db.estimate.findUnique({
    where: { id: estimateId },
    include: scheduleInclude,
  });
  const schedule = estimate ? buildPaymentSchedule(estimate) : null;
  const job = estimate?.installationJob;
  if (
    !schedule ||
    !job ||
    !estimate?.order ||
    job.status === 'CANCELED' ||
    job.quotes[0]?.status !== 'APPROVED'
  )
    return false;
  const mutable = [
    'PERMIT_PAYMENT_PENDING',
    'PERMIT_PROCESSING',
    'MATERIAL_PAYMENT_PENDING',
    'MATERIAL_PAID',
    'INSTALLATION_PAYMENT_PENDING',
    'INSTALLATION_PAID',
  ];
  if (!mutable.includes(job.status)) return false;
  const ready = [
    'Preparing for pickup',
    'Ready to pick up',
    'Delivered',
    'Picked up',
    'Installation in progress',
    'Installed',
  ].includes(estimate.order.status.name);
  const next =
    estimate.order.status.name === 'Installed' || job.completedAt
      ? 'COMPLETED'
      : estimate.order.status.name === 'Installation in progress'
        ? 'IN_PROGRESS'
        : ready
          ? schedule.canInstall
            ? job.appointments.length
              ? 'SCHEDULED'
              : 'INSTALLATION_PAID'
            : 'INSTALLATION_PAYMENT_PENDING'
          : 'MATERIAL_PAID';
  if (next === job.status) return false;
  await db.installationJob.update({
    where: { id: job.id },
    data: { status: next },
  });
  return true;
}
