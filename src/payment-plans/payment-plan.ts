import { AccountedPayment, decimalAmount, appliedPrincipal, paidPrincipal } from '@/payments/payment-accounting';
import Decimal from 'decimal.js';
import { BadRequestException } from '@nestjs/common';

export const PENDING_ORDER_REVIEW = 'Pending order review';

export const milestones = ['ORDER', 'RELEASE', 'INSTALL', 'COMPLETE'] as const;
export type Milestone = (typeof milestones)[number];
export type Basis = 'PROJECT' | 'MATERIAL' | 'INSTALLATION';
export type PlanStep = { milestone: Milestone; basis: Basis; percent: number };
export type PlanDefinition = {
  withInstallation: PlanStep[];
  withoutInstallation: PlanStep[];
};
export const milestoneLabels: Record<Milestone, string> = {
  ORDER: 'Place order',
  RELEASE: 'Release materials',
  INSTALL: 'Before installation',
  COMPLETE: 'After installation',
};
export const milestoneDescriptions: Record<Milestone, string> = {
  ORDER: 'Required to place the order with the manufacturer.',
  RELEASE: 'Required before the materials can be picked up or delivered.',
  INSTALL: 'Required before installation can be scheduled or started.',
  COMPLETE: 'Due after installation is completed.',
};
export const defaultPlan: PlanDefinition = {
  withInstallation: [
    { milestone: 'ORDER', basis: 'MATERIAL', percent: 100 },
    { milestone: 'INSTALL', basis: 'INSTALLATION', percent: 100 },
  ],
  withoutInstallation: [
    { milestone: 'ORDER', basis: 'MATERIAL', percent: 100 },
  ],
};

// Cada base suma exactamente 100%; evita cuotas huérfanas o posteriores a una instalación inexistente.
export function validatePlan(input: unknown): PlanDefinition {
  const definition = input as PlanDefinition;
  for (const variant of ['withInstallation', 'withoutInstallation'] as const) {
    const rows = definition?.[variant];
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 8)
      throw new BadRequestException(
        'Each payment plan variant needs between 1 and 8 installments.',
      );
    const totals = new Map<string, Decimal>();
    const keys = new Set<string>();
    for (const row of rows) {
      if (
        !milestones.includes(row?.milestone) ||
        !['PROJECT', 'MATERIAL', 'INSTALLATION'].includes(row?.basis) ||
        typeof row.percent !== 'number' ||
        !Number.isFinite(row.percent) ||
        row.percent <= 0 ||
        row.percent > 100 ||
        new Decimal(row.percent).decimalPlaces() > 2
      )
        throw new BadRequestException(
          'Invalid installment: select a milestone, a basis and a percentage from 0.01 to 100.',
        );
      if (
        variant === 'withoutInstallation' &&
        (row.basis !== 'MATERIAL' ||
          !['ORDER', 'RELEASE'].includes(row.milestone))
      )
        throw new BadRequestException(
          'Material-only plans can charge materials at order placement or release.',
        );
      if (
        row.basis === 'MATERIAL' &&
        !['ORDER', 'RELEASE'].includes(row.milestone)
      )
        throw new BadRequestException(
          'Materials must be covered by the release milestone.',
        );
      const key = `${row.milestone}:${row.basis}`;
      if (keys.has(key))
        throw new BadRequestException(
          'Combine duplicate installments for the same basis and milestone.',
        );
      keys.add(key);
      totals.set(
        row.basis,
        (totals.get(row.basis) ?? new Decimal(0)).add(row.percent),
      );
    }
    if (!rows.some((row) => row.milestone === 'ORDER'))
      throw new BadRequestException(
        'An initial order installment is required.',
      );
    if (totals.has('PROJECT') && totals.size > 1)
      throw new BadRequestException(
        'Use project percentages or separate material and installation percentages.',
      );
    if (
      variant === 'withInstallation' &&
      !totals.has('PROJECT') &&
      (!totals.has('MATERIAL') || !totals.has('INSTALLATION'))
    )
      throw new BadRequestException(
        'Separate plans must include both materials and installation.',
      );
    if ([...totals.values()].some((value) => !value.eq(100)))
      throw new BadRequestException(
        'Percentages must total 100% for each basis.',
      );
  }
  return Object.fromEntries(
    ['withInstallation', 'withoutInstallation'].map((key) => [
      key,
      definition[key as keyof PlanDefinition]
        .map((row) => ({
          milestone: row.milestone,
          basis: row.basis,
          percent: row.percent,
        }))
        .sort(
          (a, b) =>
            milestones.indexOf(a.milestone) - milestones.indexOf(b.milestone),
        ),
    ]),
  ) as PlanDefinition;
}

export type ScheduleRow = {
  // Ajuste distribuido por el plan guardado, distinto de ajustes históricos de etapa única.
  planAdjustment?: boolean;
  // Identifica cuotas adicionales sin cambiar su tipo de cobro.
  materialRevision?: boolean;
  materialRevisionId?: number;
  // Conserva el reparto de las reducciones previas a la creación de la orden.
  creditByMilestone?: boolean;
  kind?: 'CITY_FEE';
  sequence: number;
  milestone: Milestone;
  title: string;
  description: string;
  amount: string;
};
export type ScheduleAmounts = {
  material: string;
  installation: string;
  permit: string;
  city: string;
};
export type PlanSnapshot = {
  version: 1;
  planId: number | null;
  name: string;
  definition: PlanDefinition;
  // Se conserva al convertir el estimado en orden. Los planes de órdenes anteriores no se reinterpretan.
  installationCanceled?: true;
  // Regla vigente al calcular las cuotas; el primer pago conserva su resultado en locked.
  materialOnlyUpfront?: { version: 1; threshold: string };
  locked?: {
    amounts: ScheduleAmounts; rows: ScheduleRow[]; at: string;
    effectiveDefinition?: PlanDefinition;
    materialOnlyUpfrontApplied?: boolean;
    withInstallation?: boolean;
  };
  adjustments?: Array<ScheduleRow & { amounts: ScheduleAmounts }>;
  // Solo para una revisión aprobada de una orden anterior a los planes.
  // Referencias a recibos originales; los importes se leen del pago, no se duplican.
  legacyPaymentCredits?: Array<{ paymentId: number; type: 'MATERIAL' | 'INSTALLATION'; sequence: number }>;
};
export function planSnapshot(value: unknown): PlanSnapshot | null {
  const snapshot = value as PlanSnapshot;
  return snapshot?.version === 1 && snapshot.definition ? snapshot : null;
}

export function hasSeparateInstallation(snapshot: PlanSnapshot | null): boolean {
  if (!snapshot || snapshot.installationCanceled || snapshot.legacyPaymentCredits?.length) return false;
  const steps = (snapshot.locked?.effectiveDefinition ?? snapshot.definition).withInstallation;
  return steps?.some(step => step.basis === 'INSTALLATION') &&
    steps.some(step => step.basis === 'MATERIAL') && !steps.some(step => step.basis === 'PROJECT');
}

export function hasRetainedInstallationDeposit(estimate: {
  installationJob?: { status: string } | null;
  status?: { name: string } | null;
  order?: unknown;
  paymentPlanSnapshot?: unknown;
}): boolean {
  return planSnapshot(estimate.paymentPlanSnapshot)?.installationCanceled === true ||
    (estimate.installationJob?.status === 'CANCELED' &&
      ((!estimate.order && estimate.status?.name !== 'Ordered') || !estimate.paymentPlanSnapshot));
}
export const money = (value: Decimal.Value) =>
  new Decimal(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
export const sumAmounts = (a: ScheduleAmounts) =>
  new Decimal(a.material).add(a.installation).add(a.permit).add(a.city);

export function materialOnlyUpfrontStatus(
  snapshot: PlanSnapshot,
  amounts: ScheduleAmounts,
  installation: boolean,
): { threshold: string; applied: boolean } | undefined {
  const rule = snapshot.materialOnlyUpfront;
  if (rule?.version !== 1 || typeof rule.threshold !== 'string') return undefined;
  let threshold: Decimal;
  try { threshold = new Decimal(rule.threshold); } catch { return undefined; }
  if (!threshold.isFinite() || threshold.lt(0) || threshold.decimalPlaces() > 2) return undefined;
  return {
    threshold: money(threshold),
    applied: snapshot.locked
      ? snapshot.locked.materialOnlyUpfrontApplied === true
      : !installation && threshold.gt(0) && new Decimal(amounts.material).lte(threshold),
  };
}

// Evaluar con el importe completo del estimado, nunca con una diferencia de revisión.
export function effectivePlanDefinition(
  snapshot: PlanSnapshot,
  amounts: ScheduleAmounts,
  installation: boolean,
): PlanDefinition {
  if (snapshot.locked) return snapshot.locked.effectiveDefinition ?? snapshot.definition;
  return materialOnlyUpfrontStatus(snapshot, amounts, installation)?.applied
    ? { ...snapshot.definition, withoutInstallation: [{ milestone: 'ORDER', basis: 'MATERIAL', percent: 100 }] }
    : snapshot.definition;
}

export function planRows(
  snapshot: PlanSnapshot,
  amounts: ScheduleAmounts,
  installation: boolean,
): ScheduleRow[] {
  const steps =
    (snapshot.locked?.effectiveDefinition ?? snapshot.definition)[
      installation ? 'withInstallation' : 'withoutInstallation'
    ];
  const allocated: Partial<Record<Basis, Decimal>> = {};
  const rows: ScheduleRow[] = [];
  steps.forEach((step, index) => {
    const base =
      step.basis === 'PROJECT'
        ? sumAmounts(amounts)
        : new Decimal(
            step.basis === 'MATERIAL' ? amounts.material : amounts.installation,
          );
    const last = !steps
      .slice(index + 1)
      .some((next) => next.basis === step.basis);
    // El residuo de centavos se asigna a la última cuota de cada base.
    let amount = last
      ? base.minus(allocated[step.basis] ?? 0)
      : new Decimal(money(base.mul(step.percent).div(100)));
    amount = Decimal.max(
      0,
      Decimal.min(amount, base.minus(allocated[step.basis] ?? 0)),
    );
    allocated[step.basis] = (allocated[step.basis] ?? new Decimal(0)).add(
      amount,
    );
    let label = `${step.percent}% ${step.basis.toLowerCase()}`;
    if (index === 0 && !steps.some((row) => row.basis === 'PROJECT')) {
      amount = amount.add(amounts.permit).add(amounts.city);
      if (new Decimal(amounts.permit).add(amounts.city).gt(0))
        label += ' + permit / City Fee';
    }
    rows.push({
      sequence: index + 1,
      milestone: step.milestone,
      title: `${milestoneLabels[step.milestone]} · ${label}`,
      description: milestoneDescriptions[step.milestone],
      amount: money(amount),
    });
  });
  // Un solo cobro por hito: no se crea una orden pagando solo una de sus bases.
  return milestones
    .flatMap((milestone) => {
      const sameMilestone = rows.filter((row) => row.milestone === milestone);
      if (!sameMilestone.length) return [];
      return [
        {
          ...sameMilestone[0],
          title: `${milestoneLabels[milestone]} · ${sameMilestone.map((row) => row.title.split(' · ')[1]).join(' + ')}`,
          amount: money(
            sameMilestone.reduce(
              (sum, row) => sum.add(row.amount),
              new Decimal(0),
            ),
          ),
        },
      ];
    })
    .map((row, index) => ({ ...row, sequence: index + 1 }));
}

// Separate plans can bill several bases at the same milestone. Reuse the
// contracted rounding for each change's delta, once per revision, even
// when the change created several rows with the same cumulative amounts.
export function installmentComponentAmounts(
  snapshot: PlanSnapshot, amounts: ScheduleAmounts, key: keyof ScheduleAmounts,
) {
  const original = snapshot.locked?.amounts ?? amounts;
  const portions = new Map<Milestone, Decimal>();
  let previous = new Decimal(0);
  for (const current of [original, ...(snapshot.adjustments ?? []).filter(row => row.kind !== 'CITY_FEE').map(row => row.amounts)]) {
    const value = new Decimal(key === 'city' ? original.city : current[key]);
    const delta = value.minus(previous);
    previous = value;
    if (delta.isZero()) continue;
    const isolated = { material: '0.00', installation: '0.00', permit: '0.00', city: '0.00', [key]: money(delta.abs()) };
    for (const row of planRows(snapshot, isolated, true)) {
      const allocated = portions.get(row.milestone) ?? new Decimal(0);
      portions.set(row.milestone, delta.isNegative() ? allocated.minus(row.amount) : allocated.add(row.amount));
    }
  }
  return portions;
}

export type SchedulePayment = AccountedPayment & {
  id?: number;
  carriedFromSequence?: number;
  type: string;
  status: string;
  sequence: number;
  baseAmount: any;
  stripeSessionId?: string | null;
  paidAt?: any;
};

// Los recibos anteriores conservan su identidad y tipo en la base de datos.
// Esta proyección permite descontarlos de la revisión sin cobrar material dos veces.
export function paymentsForSchedule(snapshot: PlanSnapshot, payments: SchedulePayment[]): SchedulePayment[] {
  if (snapshot.installationCanceled) {
    // La remedición conserva su recibo y sus devoluciones fuera del saldo de materiales.
    payments = payments.filter(payment => payment.type !== 'INSTALLATION_DEPOSIT');
    if (snapshot.locked) {
      const sequences = new Set([...snapshot.locked.rows, ...(snapshot.adjustments ?? [])].map(row => row.sequence));
      // Un abono a una cuota del proyecto que desapareció se aplica una sola vez, en orden.
      payments = payments.map(payment => payment.type === 'INSTALLMENT' && !sequences.has(payment.sequence)
        ? { ...payment, carriedFromSequence: payment.sequence, sequence: 1 } : payment);
    }
  }
  if (!snapshot.legacyPaymentCredits?.length) return payments;
  const credits = new Map(snapshot.legacyPaymentCredits.map(credit => [credit.paymentId, credit]));
  return payments.map(payment => {
    const credit = payment.id == null ? undefined : credits.get(payment.id);
    return credit && credit.type === payment.type
      ? { ...payment, type: 'INSTALLMENT', sequence: credit.sequence }
      : payment;
  });
}

// Los anticipos se aplican en orden. El recargo de tarjeta nunca cuenta como capital pagado.
export function allocateSchedule(
  rows: ScheduleRow[],
  allPayments: SchedulePayment[],
  available: Milestone[],
  hasOrder: boolean,
  installationCanceled = false,
  installationPortions?: ReadonlyMap<Milestone, Decimal>,
) {
  // Los pagos históricos vinculados ya llegan como cuotas. Delivery y extras
  // mantienen sus propios saldos y reembolsos incluso en un pago combinado.
  const payments = allPayments.filter(
    p => p.type === 'INSTALLMENT' || p.type === 'INSTALLATION_DEPOSIT' || p.type === 'PERMIT',
  );
  const paid = payments.filter((payment) => payment.status === 'PAID' || payment.netPaidBaseAmount != null);
  const deposit = paid
    .filter((p) => p.type === 'INSTALLATION_DEPOSIT')
    .reduce((sum, p) => sum.add(paidPrincipal(p)), new Decimal(0));
  const permit = paid
    .filter((p) => p.type === 'PERMIT')
    .reduce((sum, p) => sum.add(paidPrincipal(p)), new Decimal(0));
  const approvedCredits = payments.reduce((sum, p) => sum.add(decimalAmount(p.refundCreditAmount)), new Decimal(0));
  const advance = (type: 'INSTALLATION_DEPOSIT' | 'PERMIT', principal: Decimal) => {
    const entries = payments.filter(p => p.type === type);
    return {
      credit: entries.reduce((sum, p) => sum.add(decimalAmount(p.refundCreditAmount)), principal),
      review: entries.filter(p => p.refundReviewPending)
        .reduce((sum, p) => sum.add(decimalAmount(p.refundReviewBaseAmount)), new Decimal(0)),
    };
  };
  const installationAdvance = advance('INSTALLATION_DEPOSIT', deposit);
  const permitAdvance = advance('PERMIT', permit);
  let credit = installationPortions ? permitAdvance.credit : permitAdvance.credit.add(installationAdvance.credit);
  let advanceReview = installationPortions ? permitAdvance.review : permitAdvance.review.add(installationAdvance.review);
  const remainingInstallation = new Map(installationPortions);
  const ordered = [...rows].sort(
    (a, b) =>
      milestones.indexOf(a.milestone) - milestones.indexOf(b.milestone) ||
      a.sequence - b.sequence,
  );
  const installments = ordered.map((row) => {
    const matching = payments.filter(p => p.type === 'INSTALLMENT' && p.sequence === row.sequence);
    const approvedCredit = matching.reduce((sum, p) => sum.add(decimalAmount(p.refundCreditAmount)), new Decimal(0));
    const originalAmount = new Decimal(row.amount);
    const amount = originalAmount.lt(0) ? originalAmount : Decimal.max(0, originalAmount.minus(approvedCredit));
    const direct = matching.reduce((sum, p) => sum.add(appliedPrincipal(p)), new Decimal(0));
    return { row, matching, approvedCredit, originalAmount, amount, direct, reserved: new Decimal(0) };
  });
  // Reservar cada reducción para las cuotas de su etapa antes de
  // distribuir anticipos. Solo el excedente por pagos previos queda disponible para otras etapas.
  for (const adjustment of installments) {
    if (adjustment.amount.gte(0)) {
      if (installationCanceled) {
        const covered = adjustment.direct.add(adjustment.approvedCredit);
        credit = credit.add(Decimal.max(0, covered.minus(adjustment.originalAmount)));
      }
      continue;
    }
    let remaining = adjustment.amount.negated();
    if (adjustment.row.creditByMilestone) {
      for (const target of installments) {
        if (remaining.isZero()) break;
        if (target.row.milestone !== adjustment.row.milestone || target.row.kind === 'CITY_FEE' || target.amount.lte(0)) continue;
        // Un aumento posterior a la orden no redistribuye un crédito ya aplicado.
        if (target.row.sequence > adjustment.row.sequence && !target.row.creditByMilestone) continue;
        const due = target.amount.minus(target.direct).minus(target.reserved);
        if (due.lte(0)) continue;
        const reserved = Decimal.min(remaining, due);
        target.reserved = target.reserved.add(reserved);
        remaining = remaining.minus(reserved);
      }
    }
    credit = credit.add(remaining);
  }
  const result = installments.map(({ row, matching, approvedCredit, originalAmount, amount, direct, reserved }) => {
    if (amount.lt(0))
      return {
        ...row,
        paid: '0.00',
        credit: '0.00',
        balance: '0.00',
        status: 'CREDIT' as const,
      };
    if (!installationCanceled) credit = credit.add(Decimal.max(0, approvedCredit.minus(Decimal.max(0, originalAmount))));
    const due = Decimal.max(0, amount.minus(direct).minus(reserved));
    // Only the installation part of this milestone can absorb the deposit.
    // A smaller first part leaves the excess for the next installation part.
    const capacity = row.kind === 'CITY_FEE' ? new Decimal(0) :
      Decimal.max(0, remainingInstallation.get(row.milestone) ?? 0);
    const installationCredit = Decimal.min(installationAdvance.credit, capacity, due);
    installationAdvance.credit = installationAdvance.credit.minus(installationCredit);
    const appliedAdvance = Decimal.min(credit, due.minus(installationCredit));
    credit = credit.minus(appliedAdvance);
    const applied = reserved.add(installationCredit).add(appliedAdvance);
    if (!installationCanceled) credit = credit.add(Decimal.max(0, direct.minus(amount)));
    const balance = Decimal.max(0, amount.minus(direct).minus(applied));
    const directReview = matching.some(p => p.refundReviewPending && decimalAmount(p.refundReviewBaseAmount).gt(0));
    const affectedByAdvanceRefund = advanceReview.gt(0) && balance.gt(0);
    if (affectedByAdvanceRefund) advanceReview = Decimal.max(0, advanceReview.minus(balance));
    const depositReview = Decimal.min(installationAdvance.review, capacity.minus(installationCredit), balance);
    installationAdvance.review = installationAdvance.review.minus(depositReview);
    if (capacity.gt(0)) remainingInstallation.set(row.milestone, capacity.minus(installationCredit).minus(depositReview));
    const review = directReview || affectedByAdvanceRefund || depositReview.gt(0);
    const cityFeeUnconfirmed = row.kind === 'CITY_FEE' && amount.gt(0) &&
      !matching.some(p => p.paidAt || p.status === 'PAID' || p.netPaidBaseAmount != null);
    return {
      ...row,
      amount: money(amount),
      originalAmount: row.amount,
      approvedCredit: money(approvedCredit),
      paid: money(installationCanceled ? Decimal.min(direct, amount) : direct),
      credit: money(applied),
      balance: money(balance),
      status: review ? ('REVIEW' as const) : balance.eq(0) && !cityFeeUnconfirmed
        ? ('PAID' as const)
        : available.includes(row.milestone)
          ? ('DUE' as const)
          : ('UPCOMING' as const),
    };
  });
  // Aunque el anticipo cubra todo, el dueño confirma la primera cuota para crear la orden.
  const first = result[0];
  const initialUnconfirmed =
    !hasOrder &&
    first &&
    !paid.some(
      (p) => p.type === 'INSTALLMENT' && !p.carriedFromSequence && p.sequence === first.sequence && (p.status === 'PAID' || p.paidAt || p.netPaidBaseAmount != null),
    );
  const next = initialUnconfirmed
    ? available.includes('ORDER') && first.status !== 'REVIEW'
      ? first
      : null
    : (result.find((row) => row.status === 'DUE') ?? null);
  const installmentsPaid = paid
    .filter((p) => p.type === 'INSTALLMENT')
    .reduce((sum, p) => sum.add(appliedPrincipal(p)), new Decimal(0));
  const total = Decimal.max(0, rows.reduce((sum, row) => sum.add(row.amount), new Decimal(0)).minus(approvedCredits));
  const received = deposit.add(permit).add(installmentsPaid);
  return {
    rows: result,
    next,
    // La revisión bloquea el pago completo aunque afecte a un cargo independiente.
    refundReviewPending: allPayments.some(p => p.refundReviewPending),
    refunded: money(payments.reduce((sum, p) => sum.add(decimalAmount(p.refundedAmount)), new Decimal(0))),
    approvedRefundCredit: money(approvedCredits),
    total: money(total),
    paid: money(received),
    balance: money(Decimal.max(0, total.minus(received))),
    depositPaid: money(deposit),
    permitPaid: money(permit),
    creditBalance: money(Decimal.max(0, received.minus(total))),
  };
}
