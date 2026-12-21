import {
  type EstimateRevision,
  type InstallationJob,
  type InstallationMeasurementStatus,
  type InstallationPermit,
  type InstallationQuote,
  InstallationJobStatus,
  InstallationPermitStatus,
  InstallationQuoteReason,
  InstallationQuoteStatus,
  type Payment,
  PaymentStatus,
  PaymentType,
} from "@prisma/client";
import Decimal from "decimal.js";
import { hasEstimatePaymentHistory, isMaterialPaymentLocked } from "@/estimates/estimate-lifecycle-policy";
import { decimalAmount, paidPrincipal, paymentIsCovered } from "@/payments/payment-accounting";
import { installationDeliveryChange, type CancellationOrder, type CancellationPayment } from "./installation-delivery-cancellation";

export function canViewAllInstallations(
  roleName: string | null | undefined,
): boolean {
  return roleName === "admin";
}

export function installationSearchTokens(search: string | undefined): string[] {
  return (search ?? "")
    .trim()
    .replace(/\b(?:order|estimate)\s*#?/gi, " ")
    .replace(/#/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
}

function decimalOrNull(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  try {
    return new Decimal(String(value)).toString();
  } catch {
    return String(value);
  }
}

function integerOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

type InstallationMeasurementPricingInput = {
  widthIn?: unknown;
  heightIn?: unknown;
  heightLeftIn?: unknown;
  heightRightIn?: unknown;
  legHeightIn?: unknown;
  sashHeightIn?: unknown;
  windowHeightIn?: unknown;
  doorWidthIn?: unknown;
  doorHeightIn?: unknown;
  leftSideliteWidthIn?: unknown;
  rightSideliteWidthIn?: unknown;
  leftPanels?: unknown;
  rightPanels?: unknown;
  horizontalHeights?: unknown;
  panelCount?: unknown;
  lengthIn?: unknown;
};

export function didInstallationMeasurementPricingInputChange(
  current: InstallationMeasurementPricingInput,
  updates: InstallationMeasurementPricingInput,
): boolean {
  const decimalFields = [
    "widthIn",
    "heightIn",
    "heightLeftIn",
    "heightRightIn",
    "legHeightIn",
    "sashHeightIn",
    "windowHeightIn",
    "doorWidthIn",
    "doorHeightIn",
    "leftSideliteWidthIn",
    "rightSideliteWidthIn",
    "lengthIn",
  ] as const;

  if (
    decimalFields.some(
      (field) =>
        updates[field] !== undefined &&
        decimalOrNull(updates[field]) !== decimalOrNull(current[field]),
    )
  ) {
    return true;
  }

  if ((["panelCount", "leftPanels", "rightPanels"] as const).some((field) =>
    updates[field] !== undefined && integerOrNull(updates[field]) !== integerOrNull(current[field]),
  )) return true;
  const heights = (value: unknown) => Array.isArray(value) ? value.map(decimalOrNull) : [];
  return updates.horizontalHeights !== undefined &&
    JSON.stringify(heights(updates.horizontalHeights)) !== JSON.stringify(heights(current.horizontalHeights));
}

function canonicalMuntin(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const muntin = value as Record<string, unknown>;
  const panels = Array.isArray(muntin.panels)
    ? muntin.panels
        .map((value) => value as Record<string, unknown>)
        .map((panel) => ({
          panelIndex: integerOrNull(panel.panelIndex),
          panelCode: panel.panelCode == null ? null : String(panel.panelCode),
          panelLabel:
            panel.panelLabel == null ? null : String(panel.panelLabel),
          horizontalLites: integerOrNull(panel.horizontalLites),
          verticalLites: integerOrNull(panel.verticalLites),
        }))
        .sort(
          (left, right) =>
            (left.panelIndex ?? 0) - (right.panelIndex ?? 0),
        )
    : [];
  return {
    idPattern: integerOrNull(muntin.idPattern),
    idType: integerOrNull(muntin.idType),
    panels,
  };
}

/**
 * Produces a stable identity for one physical Piece proposal. Display-only
 * values such as mark and qty are intentionally excluded so equal measured
 * units can remain grouped in the Estimate.
 */
export function createEstimateRevisionPieceFingerprint(
  input: object,
  pricing?: object | null,
): string {
  const piece = input as Record<string, unknown>;
  const price = pricing as Record<string, unknown> | null | undefined;
  const energy = (price?.energy as { energySnapshot?: Record<string, unknown> | null } | undefined)?.energySnapshot;
  const dimensions = [
    "width",
    "height",
    "heightLeft",
    "heightRight",
    "legHeight",
    "sashHeight",
    "windowHeight",
    "doorWidth",
    "doorHeight",
    "leftSideliteWidth",
    "rightSideliteWidth",
  ] as const;
  const canonicalDimensions = Object.fromEntries(
    dimensions.map((key) => [key, decimalOrNull(piece[key])]),
  );

  return JSON.stringify({
    piece: {
      idProd: integerOrNull(piece.idProd),
      idBrand: integerOrNull(piece.idBrand),
      idSyst: integerOrNull(piece.idSyst),
      idConf: integerOrNull(piece.idConf),
      idFC: integerOrNull(piece.idFC),
      ...(piece.idDoorDesign ? { idDoorDesign: integerOrNull(piece.idDoorDesign) } : {}),
      ...(piece.idDesign || piece.idDesignColor ? {
        idDesign: integerOrNull(piece.idDesign),
        idDesignColor: integerOrNull(piece.idDesignColor),
      } : {}),
      ...canonicalDimensions,
      leftPanels: integerOrNull(piece.leftPanels),
      rightPanels: integerOrNull(piece.rightPanels),
      panelCount: integerOrNull(piece.panelCount),
      horizontalHeights: Array.isArray(piece.horizontalHeights)
        ? piece.horizontalHeights.map(decimalOrNull)
        : null,
      idCryst: integerOrNull(piece.idCryst),
      idTint: integerOrNull(piece.idTint),
      idCoat: integerOrNull(piece.idCoat),
      idPrivacy: integerOrNull(piece.idPrivacy),
      screen: Boolean(piece.screen),
      highBottom: Boolean(piece.highBottom),
      idActiveOption: integerOrNull(piece.idActiveOption),
      idPreparationOption: integerOrNull(piece.idPreparationOption),
      idSillOption: integerOrNull(piece.idSillOption),
      idReinforcementOption: integerOrNull(piece.idReinforcementOption),
      muntin: canonicalMuntin(piece.muntin),
      dealerMarkup: decimalOrNull(piece.dealerMarkup),
    },
    pricing: price
      ? {
          rate: decimalOrNull(price.rate),
          price: decimalOrNull(price.price),
          customerPrice: decimalOrNull(price.customerPrice),
          dealerMarkupDecimal: decimalOrNull(price.dealerMarkupDecimal),
          ...(energy ? { energy: {
            status: energy.status,
            uFactor: decimalOrNull(energy.uFactor),
            shgc: decimalOrNull(energy.shgc),
            vlt: decimalOrNull(energy.vlt),
          } } : {}),
        }
      : null,
  });
}

export function calculateInstallationBalance(
  installationTotal: Decimal.Value,
  paidCredits: Decimal.Value[],
): Decimal {
  const credits = paidCredits.reduce<Decimal>(
    (sum, credit) => sum.add(credit),
    new Decimal(0),
  );
  return Decimal.max(0, new Decimal(installationTotal).minus(credits));
}

export function canOwnerEditInstallationEstimate(
  status: InstallationJobStatus,
  depositCheckoutStarted: boolean,
): boolean {
  return (
    status === InstallationJobStatus.CANCELED ||
    (status === InstallationJobStatus.DEPOSIT_PAYMENT_PENDING &&
      !depositCheckoutStarted)
  );
}

export function hasStartedInstallationPayment(payments: Array<{
  status?: string;
  paidAt?: Date | string | null;
  stripeSessionId?: string | null;
}>): boolean {
  return payments.some((payment) =>
    payment.status === 'PAID' || payment.status === 'REFUNDED' ||
    payment.paidAt != null || Boolean(payment.stripeSessionId));
}

export function isInstallationRequestLocked(payments: Parameters<typeof isMaterialPaymentLocked>[0]): boolean {
  return isMaterialPaymentLocked(payments) || hasStartedInstallationPayment(payments);
}

type InstallationPayment = Pick<Payment, "type" | "status"> & { stripeSessionId?: string | null };

// Earlier permit edits could overwrite CANCELED without clearing the cancellation date.
export function isInstallationCanceled(job: Pick<InstallationJob, "status" | "canceledAt"> | null) {
  return job?.status === InstallationJobStatus.CANCELED || job?.canceledAt != null;
}

// A later quote edit could overwrite COMPLETED while leaving the date or order intact.
export function isInstallationCompleted(job: {
  status: InstallationJobStatus;
  completedAt?: Date | null;
  estimate: { order: { status: { name: string } } | null };
}) {
  return job.status === InstallationJobStatus.COMPLETED || job.completedAt != null ||
    job.estimate?.order?.status?.name === 'Installed';
}

type RemeasurementRevision = Pick<EstimateRevision, 'installationJobId' | 'quoteId' | 'status'>;
type RemeasurementQuote = Pick<InstallationQuote, 'id' | 'jobId' | 'status'>;

// En instalaciones antiguas la revisión podía quedar pendiente al sustituir su cotización.
export function isOpenRemeasurementRevision(
  jobId: number | undefined,
  revision: RemeasurementRevision,
  quote: RemeasurementQuote | null | undefined,
) {
  if (revision.status === 'DRAFT') return true;
  if (revision.status !== 'PENDING_ADMIN_APPROVAL' && revision.status !== 'PENDING_CUSTOMER_APPROVAL') return false;
  if (!jobId || revision.installationJobId !== jobId || !quote || quote.jobId !== jobId) return true;
  if (!revision.quoteId || quote.id !== revision.quoteId) return true;
  return quote.status !== InstallationQuoteStatus.SUPERSEDED;
}

type PermitQuote = RemeasurementQuote & Pick<InstallationQuote,
  'approvalReason' | 'submittedAt' | 'approvedAt' | 'needsRecalculation'>;

function canChangePermitDuringRemeasurement(
  status: InstallationJobStatus, quote: PermitQuote, pendingMeasurements: boolean,
) {
  if (quote.approvalReason !== InstallationQuoteReason.REMEASUREMENT || quote.approvedAt) return false;
  switch (status) {
    case InstallationJobStatus.MEASUREMENT_SCHEDULING:
    case InstallationJobStatus.MEASUREMENT_SCHEDULED:
    case InstallationJobStatus.MEASUREMENT_PENDING:
    case InstallationJobStatus.QUOTE_DRAFT:
      // El depósito congela la preliminar hasta que se modifica una pieza o servicio.
      // Un borrador puede requerir recálculo y debe conservar esa marca.
      return quote.status === InstallationQuoteStatus.DRAFT ||
        (quote.status === InstallationQuoteStatus.SUPERSEDED && !quote.submittedAt && !quote.needsRecalculation) ||
        (status === InstallationJobStatus.QUOTE_DRAFT && quote.status === InstallationQuoteStatus.REJECTED);
    case InstallationJobStatus.ADMIN_APPROVAL_PENDING:
      return quote.status === InstallationQuoteStatus.PENDING_ADMIN_APPROVAL &&
        !pendingMeasurements && !quote.needsRecalculation;
    case InstallationJobStatus.CUSTOMER_APPROVAL_PENDING:
      return quote.status === InstallationQuoteStatus.PENDING_CUSTOMER_APPROVAL &&
        !pendingMeasurements && !quote.needsRecalculation;
    default:
      return false;
  }
}

// A submission can precede the first payment. Paying the fee alone is not a submission.
export function isDealerPermitManagementLocked(
  role: string | undefined,
  permit: Pick<InstallationPermit, 'status' | 'submittedAt' | 'approvedAt'> | null,
): boolean {
  return role === 'dealer' && !!permit && (
    permit.submittedAt != null || permit.approvedAt != null ||
    permit.status === InstallationPermitStatus.SUBMITTED ||
    permit.status === InstallationPermitStatus.CHANGES_REQUIRED ||
    permit.status === InstallationPermitStatus.APPROVED ||
    permit.status === InstallationPermitStatus.REJECTED
  );
}

export function canChangePermitResponsibility(job: Pick<InstallationJob,
  'id' | 'status' | 'canceledAt' | 'completedAt' | 'dealerMeasurementsAcceptedAt'> & {
  estimate: {
    status: { name: string }; order: unknown; paymentPlanSnapshot: unknown;
    payments: Payment[];
  };
  quotes: PermitQuote[];
  revisions: RemeasurementRevision[];
  measurements: { status: InstallationMeasurementStatus }[];
  permit: InstallationPermit | null;
}) {
  const { estimate, permit } = job;
  const quote = job.quotes[0];
  if (estimate.status?.name !== 'Active' || estimate.order || isInstallationCanceled(job) ||
      job.completedAt || job.dealerMeasurementsAcceptedAt || !quote || quote.jobId !== job.id) return false;
  if (permit && (permit.status !== InstallationPermitStatus.PAYMENT_PENDING ||
      permit.paidAt || permit.submittedAt || permit.approvedAt || permit.cityFee != null)) return false;
  const pendingMeasurements = job.measurements.some(m => m.status === 'PENDING');
  if (quote.status === InstallationQuoteStatus.APPROVED) {
    if (quote.needsRecalculation || pendingMeasurements ||
        job.status !== resolveApprovedPreOrderStage(permit, Boolean(estimate.paymentPlanSnapshot))) return false;
  } else if (!canChangePermitDuringRemeasurement(job.status, quote, pendingMeasurements)) return false;

  const quotesById = new Map(job.quotes.map(q => [q.id, q]));
  // Solo la revisión de la propia cotización puede seguir abierta. El permiso
  // se calcula por separado y forma parte de la validación de cada aprobación.
  for (const revision of job.revisions) {
    if (revision.quoteId === quote.id && quote.status !== InstallationQuoteStatus.APPROVED) {
      if (revision.installationJobId !== job.id || revision.status !== quote.status) return false;
    } else if (isOpenRemeasurementRevision(job.id, revision, quotesById.get(revision.quoteId))) return false;
  }

  const payments = estimate.payments;
  if (payments.some(p => p.refundReviewPending || (p.status === PaymentStatus.PENDING && p.stripeSessionId) ||
      (p.stripePaymentIntentId && !p.stripeSessionId))) return false;
  const deposit = payments.find(p => p.installationJobId === job.id && p.type === PaymentType.INSTALLATION_DEPOSIT);
  return Boolean(deposit && deposit.status === PaymentStatus.PAID && paymentIsCovered(deposit) &&
    paidPrincipal(deposit).gt(0) && decimalAmount(deposit.refundedAmount).isZero() &&
    !hasEstimatePaymentHistory(payments.filter(p => p !== deposit)));
}

// Read the same facts from the detail and again under the estimate lock on cancellation.
export function installationCancellationState<T extends InstallationPayment>(job: {
  status: InstallationJobStatus;
  completedAt?: Date | null;
  payments: T[];
  estimate: {
    order: CancellationOrder | null;
    paymentPlanSnapshot: unknown;
    payments: CancellationPayment[];
  };
}) {
  const { status, payments, estimate } = job;
  return {
    started: isInstallationCompleted(job) ? InstallationJobStatus.COMPLETED :
      status === InstallationJobStatus.IN_PROGRESS ? status : null,
    activeCheckout: payments.find(p => p.status === PaymentStatus.PENDING && p.stripeSessionId),
    orderWithPlan: Boolean(estimate.paymentPlanSnapshot && estimate.order),
    deposit: payments.find(p => p.type === PaymentType.INSTALLATION_DEPOSIT && p.status === PaymentStatus.PAID),
    installationPaid: payments.some(p => p.type === PaymentType.INSTALLATION && p.status === PaymentStatus.PAID),
    openCheckout: estimate.payments.some(p =>
      (p.status === PaymentStatus.PENDING && p.stripeSessionId) ||
      (p.stripePaymentIntentId && !p.stripeSessionId)),
  };
}

export function paidInstallationCancellationAccess(
  job: Parameters<typeof installationCancellationState>[0],
  staff: boolean,
  materialRevisionPending: boolean,
) {
  const unavailable = {
    canCancelPaidInstallation: false, paidInstallationCancellationBlock: null, installationDeliveryCancellation: null,
  };
  if (!staff || job.status === InstallationJobStatus.CANCELED) return unavailable;
  const state = installationCancellationState(job);
  if (!state.deposit) {
    const refunded = job.payments.some(p =>
      p.type === PaymentType.INSTALLATION_DEPOSIT && p.status === PaymentStatus.REFUNDED);
    return refunded ? { ...unavailable, paidInstallationCancellationBlock: "DEPOSIT_REFUNDED" as const } : unavailable;
  }
  if (state.started) return { ...unavailable, paidInstallationCancellationBlock: state.started };
  if (state.orderWithPlan) return { ...unavailable, paidInstallationCancellationBlock: "ORDER_WITH_PLAN" as const };
  if (state.installationPaid) return { ...unavailable, paidInstallationCancellationBlock: "INSTALLATION_PAID" as const };
  if (state.activeCheckout || state.openCheckout) return { ...unavailable, paidInstallationCancellationBlock: "OPEN_CHECKOUT" as const };
  if (job.estimate.paymentPlanSnapshot && materialRevisionPending) {
    return { ...unavailable, paidInstallationCancellationBlock: "MATERIAL_REVISION" as const };
  }
  const delivery = installationDeliveryChange(job.estimate.order, job.estimate.payments);
  if (delivery.action === 'review') {
    return { ...unavailable, paidInstallationCancellationBlock: 'INSTALLATION_DELIVERY_REVIEW' as const };
  }
  return {
    canCancelPaidInstallation: true, paidInstallationCancellationBlock: null,
    installationDeliveryCancellation: delivery.action === 'reset' ? delivery.confirmation : null,
  };
}

export function canEditUnpaidWaivedInstallation(job: {
  status: InstallationJobStatus;
  dealerMeasurementsAcceptedAt: Date | null;
  estimate: { status: { name: string }; order?: unknown; payments: Parameters<typeof isInstallationRequestLocked>[0] };
  quotes: Array<{ status: InstallationQuoteStatus; approvalReason: InstallationQuoteReason; submittedAt?: Date | null }>;
}): boolean {
  const quote = job.quotes[0];
  return Boolean(job.dealerMeasurementsAcceptedAt &&
    job.estimate.status.name === 'Active' && !job.estimate.order &&
    !isInstallationRequestLocked(job.estimate.payments) &&
    (job.status === InstallationJobStatus.MATERIAL_PAYMENT_PENDING ||
      job.status === InstallationJobStatus.PERMIT_PAYMENT_PENDING) &&
    quote?.status === InstallationQuoteStatus.APPROVED &&
    quote.approvalReason === InstallationQuoteReason.DEALER_MEASUREMENTS &&
    !quote.submittedAt);
}

export function resolveApprovedPreOrderStage(
  permit: {
    status: InstallationPermitStatus;
    cityFee: unknown | null;
  } | null,
  usesPaymentPlan = false,
): InstallationJobStatus {
  if (usesPaymentPlan || !permit) return InstallationJobStatus.MATERIAL_PAYMENT_PENDING;
  if (permit.status === InstallationPermitStatus.PAYMENT_PENDING) {
    return InstallationJobStatus.PERMIT_PAYMENT_PENDING;
  }
  if (
    permit.status === InstallationPermitStatus.APPROVED &&
    permit.cityFee != null
  ) {
    return InstallationJobStatus.MATERIAL_PAYMENT_PENDING;
  }
  return InstallationJobStatus.PERMIT_PROCESSING;
}

export function nextManualOrderStatus(
  currentStatus: string,
  options?: {
    releaseCovered?: boolean;
    fulfillmentMethod?: string | null;
  },
): string | null {
  if (currentStatus === "Pending") return "In production";
  if (currentStatus === "In production") {
    return options?.releaseCovered ? "Preparing for pickup" : "Awaiting release";
  }
  if (currentStatus === "Awaiting release") {
    return options?.releaseCovered ? "Preparing for pickup" : null;
  }
  if (currentStatus === "Preparing for pickup") {
    return ["CUSTOMER_PICKUP", "FACTORY_PICKUP"].includes(
      options?.fulfillmentMethod ?? "",
    )
      ? "Ready to pick up"
      : null;
  }
  return null;
}

export function canCreateInstallationExtraCharge(orderStatus: string): boolean {
  return ["Delivered", "Installation in progress", "Installed"].includes(
    orderStatus,
  );
}
