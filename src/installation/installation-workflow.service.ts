import { readInstallmentNoticeEligibility } from '@/payments/installment-notice-eligibility';
import { sendNewInstallmentNotices } from '@/payments/installment-notices';
import { getCheckoutPaymentContext, installationDepositPrincipal, installationPaymentCredits } from './checkout-payment-context';
import { pieceDesignContent, pieceDesignPersistence, readPieceDesignSnapshot, resolvePieceDesign, withStoredPieceDesign } from '@/pieces/piece-design';
import { pieceFrameColorName } from '@/pieces/piece-frame-color';
import { doorDesignContent, readDoorDesignSnapshot, type DoorDesignSnapshot } from '@/door-designs/piece-door-design';
import { networkSnapshot, networkPieceTotals, billingAccountId, canAccessOwner, descendantIds } from '@/dealer-network/dealer-network';
import { assertNetworkEstimateCanProceed } from '@/dealer-network/network-access';
import { fulfillmentChanged } from '@/deliveries/estimate-fulfillment-policy';
import { assertNoOpenMaterialCheckout, assertNoPendingMaterialRevision } from '@/estimates/material-revisions/material-revision-policy';
import { CANCELED_ESTIMATE, assertEstimateNotCanceled, estimatePaymentLockSelect, hasEstimatePaymentHistory, isMaterialPaymentLocked, paymentReceiptCount } from '@/estimates/estimate-lifecycle-policy';
import { randomUUID } from 'crypto';
import { PromotionsService } from '@/promotions/promotions.service';
import { installationAddress } from './installation-address';
import {
  cancellationOrderSelect,
  cancelInstallationDelivery,
  deliveryCancellationChanged,
  installationDeliveryChange,
} from './installation-delivery-cancellation';
import { operationalInstallationListWhere } from './installation-list-visibility';
import type { InstallationDuplicationSource } from './installation-duplication';
import { Inject } from '@nestjs/common';
import { InstallationCoverageCalculationService, installationSurchargeCalculation, installationBaseForSurcharge, type CoverageSnapshot } from './installation-coverage-calculation.service';
import { decimalAmount, paidPrincipal, paymentIsCovered, withReviewedBalance } from '@/payments/payment-accounting';

import { aggregateInstallationProcessingCosts } from '@/payments/installation-processing-cost';
import { assertScheduleMilestone, discardUnpaidInstallmentCalculation, getPaymentSchedule, legacyMilestonePaymentStatus, refreshScheduledInstallation } from '@/payment-plans/payment-schedule';
import { hasSeparateInstallation, planSnapshot } from '@/payment-plans/payment-plan';
import { INSTALLATION_DEPOSIT_TERMS, SCHEDULE_DEPOSIT_TERMS } from './installation-deposit-terms';
import { refreshMaterialProcessingCost } from '@/payments/processing-costs';
import { reconcileCompanyProfit } from '@/company-profits/company-profit-ledger';
import { withAgreementTransaction, type AgreementInstallmentNotices } from '@/contracts/agreement-content';
import { buildEnergyPersistence, stripEnergySnapshotMetadata } from '@/energy-ratings/energy-rating-lookup';

import { calculateEstimateDiscount, discountedInstallationTotal, estimateDiscountConfig, withoutInstallationDiscount } from '@/estimates/discounts/estimate-discount';
import { buildEstimateCustomerChargeSummary } from '@/estimates/estimate-customer-charges.summary';
import { buildEstimateInstallationSummary } from '@/estimates/reporting/estimate-installation-summary';
import { buildInstallationRevisionComparison } from './installation-revision-comparison';
import { savedPromotions, promotionExpired, expiredPromotionMessage } from '@/promotions/promotion-pricing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  EstimateRevisionChangeReason,
  EstimateRevisionItemAction,
  EstimateRevisionStatus,
  DeliveryStatus,
  DeliveryType,
  DealerMode,
  GlobalParameterKey,
  InstallationApprovalDecision,
  InstallationApprovalStage,
  InstallationAppointmentStatus,
  InstallationAppointmentType,
  InstallationJobStatus,
  InstallationLineOrigin,
  InstallationMeasurementStatus,
  InstallationPermitStatus,
  InstallationQuoteReason,
  InstallationQuoteStatus,
  OrderExtraChargeStatus,
  OrderFulfillmentMethod,
  PaymentStatus,
  PaymentType,
  Prisma,
  PrismaClient,
  ProductKind,
} from '@prisma/client';
import Decimal from 'decimal.js';
import { PrismaService } from '@/prisma/prisma.service';
import { LogsService } from '@/logs/logs.service';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { isPrivileged } from '@/auth/utils/is-privileged';
import { resolvePieceComponents } from '@/pricing/piece-component-resolver';
import { installationQuoteContent } from './installation-quote-comparison';
import { installationQuoteReviewToken } from './installation-quote-review';
import { InstallationPricingService } from './installation-pricing.service';
import type { InstallationProfileSnapshot } from './installation-pricing.service';
import {
  EstimatePieceCalculatorService,
  type CalculatedPieceCombined,
} from '@/estimates/calculation/estimate-piece-calculator.service';
import { EstimateMuntinService } from '@/estimates/muntins/estimate-muntin.service';
import { NotificationsService } from '@/notifications/notifications.service';
import type { CreatePieceDto } from '@/pieces/dto/create-piece.dto';
import { pieceMarkWithSuffix } from '@/pieces/piece.constants';
import {
  calculateInstallationBalance,
  canChangePermitResponsibility,
  canOwnerEditInstallationEstimate,
  canEditUnpaidWaivedInstallation,
  isInstallationRequestLocked,
  createEstimateRevisionPieceFingerprint,
  didInstallationMeasurementPricingInputChange,
  canViewAllInstallations,
  installationCancellationState,
  isDealerPermitManagementLocked,
  isInstallationCanceled,
  isInstallationCompleted,
  paidInstallationCancellationAccess,
  resolveApprovedPreOrderStage,
  installationSearchTokens,
} from './installation-flow-policy';
import {
  AddInstallationLineDto,
  AddInstallationMeasurementDto,
  CancelInstallationDto,
  ChangePermitResponsibilityDto,
  InstallationAppointmentResponse,
  InstallationApprovalDto,
  InstallationRevisionPieceDto,
  ProposeInstallationAppointmentDto,
  ProposeInstallationMeasurementPieceDto,
  RequestInstallationDto,
  RespondInstallationAppointmentDto,
  SubmitInstallationQuoteDto,
  UpdateInstallationMeasurementDto,
  UpdateInstallationPermitDto,
  UpdateInstallationRequestDto,
} from './dto/installation-workflow.dto';
import { FindInstallationJobsQueryDto } from './dto/find-installation-jobs-query.dto';
import {
  additionalServiceInputFromStoredLine,
  additionalServicePricingDimensions,
} from './installation-additional-service';

export { INSTALLATION_DEPOSIT_TERMS, SCHEDULE_DEPOSIT_TERMS };

// Large estimates still keep one measurement and calculation per physical unit.
// Bound their writes without changing the transaction defaults of other features.
const INSTALLATION_TRANSACTION_OPTIONS = { maxWait: 15000, timeout: 60000 };
const INSTALLATION_LINE_BATCH_SIZE = 200;

const REMEASUREMENT_IN_PROGRESS_STATUSES = new Set<InstallationJobStatus>([
  InstallationJobStatus.MEASUREMENT_SCHEDULING,
  InstallationJobStatus.MEASUREMENT_SCHEDULED,
  InstallationJobStatus.MEASUREMENT_PENDING,
]);

const appointmentStages: Record<InstallationAppointmentType, InstallationJobStatus[]> = {
  REMEASUREMENT: [
    InstallationJobStatus.MEASUREMENT_SCHEDULING,
    InstallationJobStatus.MEASUREMENT_SCHEDULED,
  ],
  INSTALLATION: [
    InstallationJobStatus.INSTALLATION_PAID,
    InstallationJobStatus.SCHEDULING,
    InstallationJobStatus.SCHEDULED,
  ],
};

const installationOrderSelect = { id: true, status: { select: { name: true } } } as const;

const appointmentJobSelect = {
  estimateId: true,
  status: true,
  canceledAt: true,
  completedAt: true,
  estimate: {
    select: { idUser: true, number: true, status: { select: { name: true } }, order: { select: installationOrderSelect } },
  },
} as const;

const PROPOSAL_NOT_PENDING = 'This appointment proposal is no longer awaiting a response.';
const REVISION_CHANGED = 'The installation revision changed. Refresh it before saving.';
const RESTORE_BEFORE_EDITING = 'Restore this unit before changing its measurements.';
const REPLACEMENT_UNAVAILABLE = 'The replacement configuration is unavailable. Review the replacement before continuing.';

type RevisionUnit = Prisma.EstimateRevisionItemGetPayload<{}>;

function assertInstallationNotCanceled(job: Parameters<typeof isInstallationCanceled>[0]) {
  if (isInstallationCanceled(job)) {
    throw new ConflictException('This installation was canceled. Its quote and measurements are read-only.');
  }
}

function assertInstallationNotCompleted(job: Parameters<typeof isInstallationCompleted>[0]) {
  if (isInstallationCompleted(job)) {
    throw new ConflictException({ code: 'INSTALLATION_CLOSED', message: 'This installation is closed.' });
  }
}

function installationStageChanged() {
  return new ConflictException({
    code: 'INSTALLATION_STAGE_CHANGED',
    message: 'The installation stage changed. Refresh the installation before trying again.',
  });
}

function assertPermitRemovalAllowed(user: AuthUser, permit: Parameters<typeof isDealerPermitManagementLocked>[1]) {
  if (isDealerPermitManagementLocked(user.role?.name, permit)) {
    throw new ConflictException({
      code: 'PERMIT_MANAGEMENT_LOCKED',
      message: 'The permit application has been submitted. You can no longer change the permit coordinator or remove the installation.',
    });
  }
}

function assertAppointmentStage(
  job: Prisma.InstallationJobGetPayload<{ select: typeof appointmentJobSelect }>,
  type: InstallationAppointmentType,
) {
  assertEstimateNotCanceled(job.estimate);
  if (isInstallationCanceled(job)) {
    throw new ConflictException('This appointment is no longer available because the installation was canceled.');
  }
  assertInstallationNotCompleted(job);
  if (!appointmentStages[type].includes(job.status)) {
    throw new ConflictException('This appointment is no longer available at the current installation stage.');
  }
}

function preserveRemeasurementStage(
  status: InstallationJobStatus,
): InstallationJobStatus {
  return status === InstallationJobStatus.DEPOSIT_PAYMENT_PENDING ||
    REMEASUREMENT_IN_PROGRESS_STATUSES.has(status)
    ? status
    : InstallationJobStatus.QUOTE_DRAFT;
}

function requestedLineForEstimateOwner(
  dto: AddInstallationLineDto,
  ownerRoleName: string | null | undefined,
): AddInstallationLineDto {
  return ownerRoleName === 'dealer' ? dto : { ...dto, description: undefined };
}

type PrismaTransactionClient = Omit<
  PrismaClient,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

const quoteLineSnapshotSelect = {
  serviceId: true,
  ruleId: true,
  measurementId: true,
  origin: true,
  sourceSystemId: true,
  sourceConfigId: true,
  componentIndex: true,
  componentLabel: true,
  serviceNameSnapshot: true,
  billingUnitSnapshot: true,
  ruleMetricSnapshot: true,
  ruleSnapshot: true,
  timeSnapshot: true,
  widthIn: true,
  heightIn: true,
  areaSqFt: true,
  panelCount: true,
  lengthIn: true,
  metricValue: true,
  rate: true,
  saleRate: true,
  rateAdjustmentSnapshot: true,
  billableQuantity: true,
  occurrences: true,
  baseAmount: true,
  adjustmentPercent: true,
  adjustedAmount: true,
  description: true,
  sortOrder: true,
} satisfies Prisma.InstallationQuoteLineSelect;

const installationSysConfInclude = {
  config: { select: { conf: true, fixedPanelCount: true, prod: { select: { kind: true } } } },
  installationServices: {
    include: { service: { include: { rules: true } } },
    orderBy: [{ sortOrder: 'asc' }, { serviceId: 'asc' }],
  },
  pricingComponents: {
    orderBy: { componentType: 'asc' },
    include: {
      sourceSysConf: {
        include: {
          config: true,
          installationServices: {
            include: { service: { include: { rules: true } } },
            orderBy: [{ sortOrder: 'asc' }, { serviceId: 'asc' }],
          },
        },
      },
    },
  },
} satisfies Prisma.SysConfInclude;

export const revisionPieceInclude = {
  prod: true,
  bran: true,
  conf: true,
  syst: true,
  fColor: true,
  cryst: true,
  tin: true,
  coat: true,
  privacyOption: true,
  activeOption: true,
  preparationOption: true,
  sillOption: true,
  reinforcementOption: true,
  pieceMuntin: {
    include: {
      pattern: true,
      type: true,
      panels: { orderBy: { panelIndex: 'asc' as const } },
    },
  },
} satisfies Prisma.PieceInclude;

export type RevisionPieceRecord = Prisma.PieceGetPayload<{
  include: typeof revisionPieceInclude;
}>;

export type FrozenPieceEnergy = Awaited<ReturnType<typeof buildEnergyPersistence>>;

export type RevisionPiecePricingSnapshot = {
  doorDesignSnapshot?: DoorDesignSnapshot | null;
  designSnapshot?: import('@/pieces/piece-design').PieceDesignSnapshot | null;
  energy?: { energyRatingId: number | null; energySnapshot: Prisma.JsonValue };
  networkPricing?: import("@/dealer-network/dealer-network").NetworkPiecePricing;
  regularPrice?: string;
  regularCustomerPrice?: string;
  promotionSnapshot?: unknown;
  rate: string;
  price: string;
  netProfit: string;
  markup: string;
  dealerMarkupDecimal: string;
  netProfitD: string;
  subtotal: string;
  customerPrice: string;
  customerSubtotal: string;
  dpPosPsf: string;
  dpNegPsf: string;
  highBottomPercent: string | null;
  display: {
    productName: string | null;
    brandName: string | null;
    systemName: string | null;
    configName: string | null;
    crystalName: string | null;
  };
};

const jobInclude = {
  estimate: {
    include: {
      customerCharges: true,
      user: { include: { role: true } },
      status: true,
      order: {
        include: {
          status: true,
          deliveries: {
            orderBy: { sequence: 'asc' as const },
            include: { payment: { include: paymentReceiptCount } },
          },
        },
      },
      payments: { orderBy: { createdAt: 'asc' as const } },
      pieces: {
        orderBy: { id: 'asc' as const },
        include: revisionPieceInclude,
      },
    },
  },
  requestedBy: {
    select: { id: true, firstName: true, lastName: true, email: true },
  },
  dealerMeasurementsAcceptedBy: {
    select: { id: true, firstName: true, lastName: true },
  },
  measurements: {
    orderBy: [
      { pieceId: 'asc' as const },
      { unitIndex: 'asc' as const },
      { id: 'asc' as const },
    ],
  },
  quotes: {
    orderBy: { version: 'desc' as const },
    include: {
      lines: {
        orderBy: [{ sortOrder: 'asc' as const }, { id: 'asc' as const }],
      },
      approvals: {
        orderBy: { createdAt: 'asc' as const },
        include: {
          actor: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              username: true,
            },
          },
        },
      },
    },
  },
  permit: true,
  payments: { orderBy: { createdAt: 'asc' as const } },
  appointments: {
    orderBy: { createdAt: 'desc' as const },
    include: {
      proposedBy: { select: { id: true, firstName: true, lastName: true } },
      respondedBy: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  revisions: {
    orderBy: { version: 'desc' as const },
    include: {
      items: {
        orderBy: [
          { originalPieceId: 'asc' as const },
          { sourceUnitIndex: 'asc' as const },
          { id: 'asc' as const },
        ],
      },
    },
  },
} satisfies Prisma.InstallationJobInclude;

export type InstallationReviewJob = Prisma.InstallationJobGetPayload<{ include: typeof jobInclude }>;

type InstallationDelivery = Pick<NonNullable<InstallationReviewJob['estimate']['order']>['deliveries'][number], 'type' | 'status'> & {
  payment: Parameters<typeof paymentIsCovered>[0];
};

// Scheduling checks every outstanding exception. Starting also checks the
// first non-canceled exception when its delivery was already completed.
function deliveryCoveredForScheduling(deliveries: readonly InstallationDelivery[]) {
  return !deliveries.some(delivery => delivery.type === DeliveryType.INSTALLATION_OVERRIDE &&
    delivery.status !== DeliveryStatus.CANCELED && delivery.status !== DeliveryStatus.COMPLETED &&
    !paymentIsCovered(delivery.payment));
}

function startDeliveryOverride<T extends InstallationDelivery>(deliveries: readonly T[]) {
  return deliveries.find(delivery => delivery.type === DeliveryType.INSTALLATION_OVERRIDE &&
    delivery.status !== DeliveryStatus.CANCELED);
}

function assertStartDelivery(order: {
  status: { name: string };
  fulfillmentMethod: OrderFulfillmentMethod;
  deliveries: readonly (InstallationDelivery & { id: number })[];
}) {
  const deliveryOverride = startDeliveryOverride(order.deliveries);
  if (deliveryOverride && !paymentIsCovered(deliveryOverride.payment)) {
    throw new BadRequestException(
      'The delivery charge must be paid before installation can start.',
    );
  }
  const deliveredBeforeInstallation = order.status.name === 'Delivered';
  const deliveredWithInstallation =
    ['Preparing for pickup', 'Ready to pick up'].includes(order.status.name) &&
    order.fulfillmentMethod === OrderFulfillmentMethod.INSTALLATION_DELIVERY;
  if (!deliveredBeforeInstallation && !deliveredWithInstallation) {
    throw new BadRequestException(
      'The order must be delivered beforehand or assigned to delivery with installation.',
    );
  }
  return deliveryOverride;
}

function legacyStartCovered(job: InstallationReviewJob, approvedQuote: InstallationReviewJob['quotes'][number]) {
  const paid = installationPaymentCredits(job.payments.filter(payment =>
    payment.status === PaymentStatus.PAID || payment.netPaidBaseAmount != null));
  return paid.total.gte(discountedInstallationTotal(job.estimate, { ...job, quotes: [approvedQuote] }));
}

function installationPaymentReadiness(
  job: InstallationReviewJob,
  schedule: Awaited<ReturnType<typeof getPaymentSchedule>>,
) {
  const covered = schedule ? schedule.canInstall : !legacyMilestonePaymentStatus(job.estimate.payments, 'INSTALL');
  const deliveries = job.estimate.order?.deliveries ?? [];
  const override = startDeliveryOverride(deliveries);
  const approvedQuote = job.quotes.find(quote => quote.status === InstallationQuoteStatus.APPROVED);
  return {
    schedule: covered && deliveryCoveredForScheduling(deliveries),
    start: covered && (!override || paymentIsCovered(override.payment)) && Boolean(approvedQuote &&
      (schedule || legacyStartCovered(job, approvedQuote))),
  };
}

@Injectable()
export class InstallationWorkflowService {
  @Inject(PromotionsService)
  private readonly promotions: PromotionsService;

  @Inject(InstallationCoverageCalculationService)
  private readonly coverage: InstallationCoverageCalculationService;

  private async prepareInstallationCoverage(estimateId: number, dto: RequestInstallationDto, user: AuthUser) {
    if (dto.installationAddressConfirmed !== true) throw new BadRequestException('Confirm the installation address.');
    const estimate = await this.prisma.estimate.findUnique({ where: { id: estimateId }, select: { idUser: true } });
    if (!estimate || (!canViewAllInstallations(user.role?.name) && (estimate.idUser !== user.id && (user.role?.name !== 'dealer' || !await canAccessOwner(this.prisma, estimate.idUser, user))))) throw new NotFoundException('Estimate not found.');
    return this.coverage.prepare(dto.installationAddress);
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: InstallationPricingService,
    private readonly logs: LogsService,
    private readonly pieceCalculator: EstimatePieceCalculatorService,
    private readonly muntinService: EstimateMuntinService,
    private readonly notifications: NotificationsService,
  ) {}

  private notifyInstallationOwner(params: {
    ownerId: number;
    actorId: number;
    jobId: number;
    message: string;
    actionLabel: string;
    dedupeKey: string;
    actionUrl?: string;
  }) {
    return this.notifications.createAndSend({
      recipientId: params.ownerId,
      actorId: params.actorId,
      message: params.message,
      actionUrl: params.actionUrl ?? `/installations/${params.jobId}`,
      actionLabel: params.actionLabel,
      dedupeKey: params.dedupeKey,
    });
  }

  private notifyInstallationAdmins(params: {
    jobId: number;
    message: string;
    actionLabel: string;
    dedupeKey: string;
    actorId?: number;
    actionUrl?: string;
  }) {
    return this.notifications.createAndSendToRoles(
      ['admin'],
      {
        message: params.message,
        actionUrl: params.actionUrl ?? `/installations/${params.jobId}`,
        actionLabel: params.actionLabel,
        dedupeKey: params.dedupeKey,
      },
      {
        excludeUserIds: params.actorId ? [params.actorId] : undefined,
      },
    );
  }

  private async assertAccess(
    job: { estimate: { idUser: number } },
    user: AuthUser,
  ): Promise<void> {
    if (
      !canViewAllInstallations(user.role?.name) &&
      (job.estimate.idUser !== user.id && (user.role?.name !== 'dealer' || !await canAccessOwner(this.prisma, job.estimate.idUser, user)))
    ) {
      throw new NotFoundException('Installation job not found.');
    }
  }

  private async withAgreementJobTransaction<T>(jobId: number, work: (db: Prisma.TransactionClient) => Promise<T>, options?: { maxWait?: number; timeout?: number; installmentNotices?: AgreementInstallmentNotices<T> }) {
    const job = await this.prisma.installationJob.findUnique({ where: { id: jobId }, select: { estimateId: true } });
    if (!job) throw new NotFoundException('Installation job not found.');
    return withAgreementTransaction(this.prisma, job.estimateId, work, {
      ...INSTALLATION_TRANSACTION_OPTIONS,
      ...options,
    });
  }

  private async getJobRecord(
    id: number,
    tx: PrismaTransactionClient | PrismaService = this.prisma,
  ) {
    const job = await tx.installationJob.findUnique({
      where: { id },
      include: jobInclude,
    });
    return job ? this.currentRevisionMeasurements(job, tx) : null;
  }

  private async currentRevisionMeasurements(job: InstallationReviewJob, tx: PrismaTransactionClient) {
    const quote = job.quotes[0];
    let revision = job.revisions.find((item) => item.quoteId === quote?.id);
    // En borradores antiguos la última revisión rechazada aún no se había
    // copiado. Mostrar el mismo origen que se usará al guardar, sin escribir.
    const reopening = !job.estimate.order && !isInstallationCanceled(job) &&
      (quote?.status === 'REJECTED' || (quote?.status === 'DRAFT' && quote.version > 1 && !revision));
    if (reopening) {
      revision = this.draftSourceRevision(job.id, job.quotes, job.revisions);
      if (revision && await this.materialChangedSinceRejection(job.estimateId, revision, tx)) revision = undefined;
    }
    const additions = new Set((revision?.items ?? [])
      .filter((item) => item.action === EstimateRevisionItemAction.ADD && item.originalPieceId == null)
      .map((item) => item.measurementId));
    return { ...job, ...(reopening ? { measurementRevisionId: revision?.id ?? null } : {}),
      measurements: job.measurements.filter((measurement) =>
      measurement.pieceId != null || measurement.isManual || additions.has(measurement.id)) };
  }

  private async refreshBlockedInstallation(
    job: Prisma.InstallationJobGetPayload<{ include: typeof jobInclude }>,
  ) {
    if (
      job.estimate.status?.name === CANCELED_ESTIMATE || isInstallationCanceled(job) ||
      job.status !== InstallationJobStatus.INSTALLATION_PAYMENT_PENDING ||
      !job.estimate.paymentPlanSnapshot
    ) return job;
    // Reevalúa los trabajos bloqueados con la regla anterior sin exigir otro pago.
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${job.estimateId} FOR UPDATE`;
      const estimate = await tx.estimate.findUnique({ where: { id: job.estimateId }, include: { status: true } });
      if (estimate?.status.name === CANCELED_ESTIMATE) return;
      await refreshScheduledInstallation(tx, job.estimateId);
    });
    return (await this.getJobRecord(job.id)) ?? job;
  }

  async findJob(id: number, user: AuthUser) {
    let job = await this.getJobRecord(id);
    if (!job) throw new NotFoundException(`Installation job #${id} not found.`);
    await this.assertAccess(job, user);
    job = await this.refreshBlockedInstallation(job);
    return this.presentJob(job, user);
  }

  async findJobByEstimate(estimateId: number, user: AuthUser) {
    let job = await this.prisma.installationJob.findUnique({
      where: { estimateId },
      include: jobInclude,
    });
    if (!job) return null;
    await this.assertAccess(job, user);
    job = await this.refreshBlockedInstallation(await this.currentRevisionMeasurements(job, this.prisma));
    return this.presentJob(job, user);
  }

  private async presentJob(job: InstallationReviewJob, user: AuthUser) {
    const installationProcessingSummary = user.role?.name === 'admin' && job.quotes[0]?.providerCostSnapshot != null
      ? aggregateInstallationProcessingCosts(await this.prisma.stripeProcessingCost.findMany({
          where: { estimateId: job.estimateId }, select: { status: true, allocationSnapshot: true },
        }))
      : null;
    const paymentSchedule = await getPaymentSchedule(this.prisma, job.estimateId);
    const revisionComparison = buildInstallationRevisionComparison(job);
    const manualDiscountSummary = calculateEstimateDiscount(job.estimate, job);
    const credits = !paymentSchedule && !isInstallationCanceled(job) ? installationPaymentCredits(job.payments) : null;
    return {
      ...job,
      ...(paymentSchedule?.depositAppliesToInstallation && !job.depositTermsAcceptedAt &&
        job.status === 'DEPOSIT_PAYMENT_PENDING' && { depositTermsSnapshot: INSTALLATION_DEPOSIT_TERMS }),
      ...(isPrivileged(user) && appointmentStages.INSTALLATION.includes(job.status) &&
        !isInstallationCanceled(job) && !isInstallationCompleted(job) && job.estimate.status?.name !== CANCELED_ESTIMATE
        ? { installationPaymentReadiness: installationPaymentReadiness(job, paymentSchedule) } : {}),
      payments: job.payments.map(withReviewedBalance),
      ...(credits ? { legacyPaymentSummary: {
        depositCredited: credits.deposit.toFixed(2),
        ...(job.status === 'DEPOSIT_PAYMENT_PENDING' ? {
          depositDue: installationDepositPrincipal(job.depositAmountSnapshot, manualDiscountSummary).toFixed(2),
        } : {}),
        ...(job.status === 'INSTALLATION_PAYMENT_PENDING' ? {
          installationBalance: calculateInstallationBalance(discountedInstallationTotal(job.estimate, job).toString(), [credits.total]).toFixed(2),
        } : {}),
      } } : {}),
      quoteReviewToken: installationQuoteReviewToken(job, user, { revisionComparison, manualDiscountSummary }),
      permitManagementLocked: isDealerPermitManagementLocked(user.role?.name, job.permit),
      canChangePermitResponsibility: user.role?.name === 'admin' &&
        await this.permitChangeAvailable(job, this.prisma),
      ...paidInstallationCancellationAccess(
        job,
        isPrivileged(user) && !isInstallationCanceled(job) && job.estimate.status?.name !== CANCELED_ESTIMATE,
        Boolean(paymentSchedule?.materialRevisionPending),
      ),
      ...(installationProcessingSummary ? { installationProcessingSummary } : {}),
      customerChargesSummary: buildEstimateCustomerChargeSummary({
        estimate: job.estimate,
        installation: buildEstimateInstallationSummary(job),
        charges: job.estimate.customerCharges ?? [],
      }),
      paymentSchedule,
      manualDiscountSummary,
      revisionComparison,
    };
  }

  async findJobs(query: FindInstallationJobsQueryDto, user: AuthUser) {
    const pageSize = query.pageSize ?? 25;
    const requestedPage = query.page ?? 1;
    const scope = query.scope ?? 'active';
    const filters: Prisma.InstallationJobWhereInput[] = [operationalInstallationListWhere()];

    if (!canViewAllInstallations(user.role?.name)) {
      filters.push({ estimate: { idUser: { in: await descendantIds(this.prisma, user) } } });
    }

    if (scope === 'active') {
      filters.push({ estimate: { status: { name: { not: CANCELED_ESTIMATE } } } });
    }

    if (query.status) {
      filters.push({ status: query.status });
    } else if (scope === 'active') {
      filters.push({
        status: {
          notIn: [
            InstallationJobStatus.COMPLETED,
            InstallationJobStatus.CANCELED,
          ],
        },
      });
    } else if (scope === 'completed') {
      filters.push({ status: InstallationJobStatus.COMPLETED });
    } else if (scope === 'canceled') {
      filters.push({ OR: [
        { status: InstallationJobStatus.CANCELED },
        { estimate: { status: { name: CANCELED_ESTIMATE } } },
      ] });
    }

    for (const token of installationSearchTokens(query.search)) {
      filters.push({
        estimate: {
          OR: [
            { number: { contains: token } },
            { name: { contains: token } },
            { customerFirstName: { contains: token } },
            { customerLastName: { contains: token } },
            { customerEmail: { contains: token } },
            { order: { number: { contains: token } } },
          ],
        },
      });
    }

    const where: Prisma.InstallationJobWhereInput = filters.length
      ? { AND: filters }
      : {};
    const total = await this.prisma.installationJob.count({ where });
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(requestedPage, totalPages);
    const items = await this.prisma.installationJob.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        estimateId: true,
        status: true,
        requestedAt: true,
        updatedAt: true,
        estimate: {
          select: {
            idUser: true,
            status: { select: { name: true } },
            number: true,
            name: true,
            customerFirstName: true,
            customerLastName: true,
            customerEmail: true,
            user: {
              select: {
                id: true,
                username: true,
                firstName: true,
                lastName: true,
                role: { select: { name: true } },
              },
            },
            order: { select: { id: true, number: true } },
          },
        },
        _count: { select: { measurements: true } },
        quotes: {
          orderBy: { version: 'desc' },
          take: 1,
          select: {
            id: true,
            version: true,
            status: true,
            approvalReason: true,
            total: true,
          },
        },
        appointments: {
          where: {
            status: {
              in: [
                InstallationAppointmentStatus.PROPOSED,
                InstallationAppointmentStatus.ACCEPTED,
              ],
            },
            startsAt: { gte: new Date() },
          },
          orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
          take: 1,
          select: {
            id: true,
            type: true,
            status: true,
            startsAt: true,
            endsAt: true,
          },
        },
      },
    });

    return {
      items: items.map(({ _count, quotes, appointments, ...job }) => ({
        ...job,
        unitCount: _count.measurements,
        latestQuote: quotes[0] ?? null,
        nextAppointment: appointments[0] ?? null,
      })),
      page,
      pageSize,
      total,
      totalPages,
    };
  }

  private positivePanelCount(...values: unknown[]): number | null {
    for (const value of values) {
      if (value == null || value === '') continue;

      const numericValue = Number(value);

      if (Number.isInteger(numericValue) && numericValue >= 1) {
        return numericValue;
      }
    }

    return null;
  }

  private panelCountFromPiece(piece: any): number | null {
    // Piece is the historical snapshot. Config is only a fallback for legacy
    // pieces created before fixed panel counts existed.
    return this.positivePanelCount(
      piece.panelCount,
      piece.conf?.fixedPanelCount,
    );
  }

  private sourceSnapshot(piece: any): Prisma.InputJsonValue {
    const panelCount = this.panelCountFromPiece(piece);

    return {
      pieceId: piece.id,
      mark: piece.mark,
      idProd: piece.idProd,
      idBrand: piece.idBrand,
      idSyst: piece.idSyst,
      idConf: piece.idConf,
      idFC: piece.idFC,
      ...pieceDesignContent(piece),
      ...doorDesignContent(piece),
      idCryst: piece.idCryst ?? null,
      idTint: piece.idTint ?? null,
      idCoat: piece.idCoat ?? null,
      idPrivacy: piece.idPrivacy ?? null,
      productName: piece.prod?.name ?? null,
      brandName: piece.bran?.name ?? null,
      systemName: piece.syst?.name ?? null,
      configName: piece.conf?.conf ?? null,
      frameColorName: pieceFrameColorName(piece),
      crystalName: piece.cryst?.glass ?? null,
      tintName: piece.tin?.color ?? null,
      coatingName: piece.coat?.name ?? null,
      privacyName: piece.privacyOption?.name ?? null,
      energyRatingId: piece.energyRatingId ?? null,
      energySnapshot: stripEnergySnapshotMetadata(piece.energySnapshot) ?? null,
      width: piece.width?.toString() ?? null,
      height: piece.height?.toString() ?? null,
      heightLeft: piece.heightLeft?.toString() ?? null,
      heightRight: piece.heightRight?.toString() ?? null,
      legHeight: piece.legHeight?.toString() ?? null,
      sashHeight: piece.sashHeight?.toString() ?? null,
      windowHeight: piece.windowHeight?.toString() ?? null,
      doorWidth: piece.doorWidth?.toString() ?? null,
      doorHeight: piece.doorHeight?.toString() ?? null,
      leftSideliteWidth: piece.leftSideliteWidth?.toString() ?? null,
      rightSideliteWidth: piece.rightSideliteWidth?.toString() ?? null,
      leftPanels: piece.leftPanels ?? null,
      rightPanels: piece.rightPanels ?? null,
      panelCount,
      horizontalHeights: Array.isArray(piece.horizontalHeights)
        ? piece.horizontalHeights.map((value: unknown) => Number(value))
        : null,
      rate: piece.rate?.toString() ?? null,
      price: piece.price?.toString() ?? null,
      customerPrice: piece.customerPrice?.toString() ?? null,
      qty: piece.qty,
    };
  }

  private measurementCreateFromPiece(piece: any, unitIndex: number) {
    const panelCount = this.panelCountFromPiece(piece);

    return {
      pieceId: piece.id,
      unitIndex,
      label: piece.mark?.trim() || '',
      isManual: false,
      status: InstallationMeasurementStatus.PENDING,
      sourceSnapshot: this.sourceSnapshot(piece),
      widthIn: piece.width,
      heightIn: piece.height,
      heightLeftIn: piece.heightLeft,
      heightRightIn: piece.heightRight,
      legHeightIn: piece.legHeight,
      sashHeightIn: piece.sashHeight,
      windowHeightIn: piece.windowHeight,
      doorWidthIn: piece.doorWidth,
      doorHeightIn: piece.doorHeight,
      leftSideliteWidthIn: piece.leftSideliteWidth,
      rightSideliteWidthIn: piece.rightSideliteWidth,
      leftPanels: piece.leftPanels,
      rightPanels: piece.rightPanels,
      panelCount,
      horizontalHeights: Array.isArray(piece.horizontalHeights)
        ? piece.horizontalHeights
        : Prisma.JsonNull,
      lengthIn:
        piece.prod?.kind === ProductKind.LINEAR_MATERIAL ? piece.width : null,
    } satisfies Prisma.InstallationMeasurementUncheckedCreateWithoutJobInput;
  }

  private jsonValue(value: unknown): Prisma.InputJsonValue {
    return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
  }

  private pieceInputFromPersisted(
    piece: RevisionPieceRecord,
    qty = 1,
  ): CreatePieceDto {
    return withStoredPieceDesign({
      mark: piece.mark,
      idProd: piece.idProd,
      idBrand: piece.idBrand,
      idSyst: piece.idSyst,
      idConf: piece.idConf,
      idFC: piece.idFC,
      idDesign: piece.idDesign,
      idDoorDesign: piece.idDoorDesign,
      idDesignColor: piece.idDesignColor,
      frameColorBeforeDesignId: piece.frameColorBeforeDesignId ?? null,
      width: piece.width?.toString(),
      height: piece.height?.toString(),
      heightLeft: piece.heightLeft?.toString(),
      heightRight: piece.heightRight?.toString(),
      legHeight: piece.legHeight?.toString(),
      sashHeight: piece.sashHeight?.toString(),
      windowHeight: piece.windowHeight?.toString(),
      doorWidth: piece.doorWidth?.toString(),
      doorHeight: piece.doorHeight?.toString(),
      leftSideliteWidth: piece.leftSideliteWidth?.toString(),
      rightSideliteWidth: piece.rightSideliteWidth?.toString(),
      leftPanels: piece.leftPanels,
      rightPanels: piece.rightPanels,
      panelCount: this.panelCountFromPiece(piece),
      horizontalHeights: Array.isArray(piece.horizontalHeights)
        ? piece.horizontalHeights.map((value) => Number(value))
        : undefined,
      idCryst: piece.idCryst,
      idTint: piece.idTint,
      idCoat: piece.idCoat,
      idPrivacy: piece.idPrivacy,
      screen: piece.screen,
      highBottom: piece.highBottom,
      idActiveOption: piece.idActiveOption,
      idPreparationOption: piece.idPreparationOption,
      idSillOption: piece.idSillOption,
      idReinforcementOption: piece.idReinforcementOption,
      muntin: piece.pieceMuntin
        ? {
            idPattern: piece.pieceMuntin.patternId,
            idType: piece.pieceMuntin.typeId,
            panels: piece.pieceMuntin.panels.map((panel) => ({
              panelIndex: panel.panelIndex,
              panelCode: panel.panelCode,
              panelLabel: panel.panelLabel,
              horizontalLites: panel.horizontalLites,
              verticalLites: panel.verticalLites,
            })),
          }
        : null,
      qty,
      dealerMarkup: Number(piece.dealerMarkup.toString()) * 100,
    }, piece);
  }

  private pieceInputFromMeasurement(
    piece: RevisionPieceRecord,
    measurement: Prisma.InstallationMeasurementGetPayload<{}>,
  ): CreatePieceDto {
    return this.applyMeasuredDimensions(this.pieceInputFromPersisted(piece, 1), piece.prod.kind, measurement);
  }

  private applyMeasuredDimensions(
    input: CreatePieceDto,
    kind: ProductKind,
    measurement: Prisma.InstallationMeasurementGetPayload<{}>,
  ): CreatePieceDto {
    const value = (dimension: Prisma.Decimal | null) => dimension?.toString();

    input.width =
      kind === ProductKind.LINEAR_MATERIAL
        ? value(measurement.lengthIn)
        : value(measurement.widthIn);
    input.height = value(measurement.heightIn);
    input.heightLeft = value(measurement.heightLeftIn);
    input.heightRight = value(measurement.heightRightIn);
    input.legHeight = value(measurement.legHeightIn);
    input.sashHeight = value(measurement.sashHeightIn);
    input.windowHeight = value(measurement.windowHeightIn);
    input.doorWidth = value(measurement.doorWidthIn);
    input.doorHeight = value(measurement.doorHeightIn);
    input.leftSideliteWidth = value(measurement.leftSideliteWidthIn);
    input.rightSideliteWidth = value(measurement.rightSideliteWidthIn);
    input.leftPanels = measurement.leftPanels;
    input.rightPanels = measurement.rightPanels;
    input.panelCount = measurement.panelCount;
    input.horizontalHeights = Array.isArray(measurement.horizontalHeights)
      ? measurement.horizontalHeights.map((item) => Number(item))
      : undefined;
    return input;
  }

  // Al cambiar de producto se eliminan las medidas que ya no corresponden a la unidad.
  private unitDimensions(piece: CalculatedPieceCombined | RevisionPieceRecord, kind: ProductKind) {
    const linear = kind === ProductKind.LINEAR_MATERIAL;
    return {
      widthIn: linear ? null : piece.width ?? null,
      lengthIn: linear ? piece.width ?? null : null,
      heightIn: piece.height ?? null,
      heightLeftIn: piece.heightLeft ?? null,
      heightRightIn: piece.heightRight ?? null,
      legHeightIn: piece.legHeight ?? null,
      sashHeightIn: piece.sashHeight ?? null,
      windowHeightIn: piece.windowHeight ?? null,
      doorWidthIn: piece.doorWidth ?? null,
      doorHeightIn: piece.doorHeight ?? null,
      leftSideliteWidthIn: piece.leftSideliteWidth ?? null,
      rightSideliteWidthIn: piece.rightSideliteWidth ?? null,
      leftPanels: piece.leftPanels ?? null,
      rightPanels: piece.rightPanels ?? null,
      panelCount: 'conf' in piece ? this.panelCountFromPiece(piece) : piece.panelCount ?? null,
      horizontalHeights: Array.isArray(piece.horizontalHeights)
        ? this.jsonValue(piece.horizontalHeights)
        : Prisma.JsonNull,
    } satisfies Prisma.InstallationMeasurementUpdateInput;
  }

  private async promotionRevisionCache(estimateId: number, tx: PrismaTransactionClient, piece: RevisionPieceRecord) {
    const estimate = await tx.estimate.findUniqueOrThrow({where:{id:estimateId}});
    const cache = this.pieceCalculator.createCalculationCache();
    cache.networkSnapshot = networkSnapshot(estimate);
    // Cada pieza conserva su propio porcentaje, incluso si comparten la promoción.
    cache.promotions = savedPromotions({
      promotionLockedAt: estimate.promotionLockedAt,
      promotionContext: piece.promotionSnapshot ? [piece.promotionSnapshot] : [],
    });
    return cache;
  }

  private async calculateReplacementPiece(
    estimateId: number,
    originalPiece: RevisionPieceRecord,
    input: CreatePieceDto,
    tx: PrismaTransactionClient,
    previous?: RevisionUnit,
  ) {
    // Calculate y Submit usan la misma unidad, markup y promoción de origen.
    const replacementInput: CreatePieceDto = {
      ...input,
      mark: input.mark.trim() || originalPiece.mark,
      qty: 1,
    };
    const stored = previous?.action === 'REPLACE' ? previous.proposedPieceInput as unknown as CreatePieceDto : null;
    const pricing = previous?.calculatedSnapshot as RevisionPiecePricingSnapshot | null;
    withStoredPieceDesign(replacementInput, stored && pricing
      ? { ...stored, designSnapshot: pricing.designSnapshot, doorDesignSnapshot: pricing.doorDesignSnapshot }
      : originalPiece);
    const calculated = await this.pieceCalculator.calculatePieceMetrics(
      replacementInput,
      await this.resolveEstimateOwnerMarkup(estimateId, tx),
      tx,
      await this.promotionRevisionCache(estimateId, tx, originalPiece),
    );
    return { replacementInput: { ...replacementInput, idFC: calculated.idFC,
      panelCount: calculated.panelCount,
      idDesign: calculated.idDesign ?? null, idDesignColor: calculated.idDesignColor ?? null,
      idDoorDesign: calculated.idDoorDesign ?? null,
      frameColorBeforeDesignId: calculated.frameColorBeforeDesignId ?? null,
      muntin: calculated.muntin ?? null }, calculated };
  }

  private originalRevisionSnapshot(piece: RevisionPieceRecord) {
    const source = this.sourceSnapshot(piece) as Prisma.InputJsonObject;
    return this.jsonValue({
      ...source,
      pieceInput: this.pieceInputFromPersisted(piece, 1),
      pricing: {
        designSnapshot: readPieceDesignSnapshot(piece.designSnapshot),
        doorDesignSnapshot: readDoorDesignSnapshot(piece.doorDesignSnapshot),
        energy: { energyRatingId: piece.energyRatingId ?? null, energySnapshot: stripEnergySnapshotMetadata(piece.energySnapshot) ?? null },
        networkPricing: piece.networkPricing,
        rate: piece.rate.toString(),
        price: piece.price.toString(),
        regularPrice: piece.regularPrice.toString(), regularCustomerPrice: piece.regularCustomerPrice.toString(), promotionSnapshot: piece.promotionSnapshot,
        netProfit: piece.netProfit.toString(),
        markup: piece.markup.toString(),
        dealerMarkupDecimal: piece.dealerMarkup.toString(),
        netProfitD: new Decimal(piece.customerPrice.toString())
          .minus(piece.price.toString())
          .toFixed(2),
        subtotal: piece.price.toString(),
        customerPrice: piece.customerPrice.toString(),
        customerSubtotal: piece.customerPrice.toString(),
        dpPosPsf: piece.dpPosPsf?.toString() ?? '0',
        dpNegPsf: piece.dpNegPsf?.toString() ?? '0',
        highBottomPercent: piece.highBottomPercent?.toString() ?? null,
      },
    });
  }

  private async calculatedRevisionSnapshot(
    calculated: CalculatedPieceCombined,
    tx: PrismaTransactionClient,
    existingPiece?: Parameters<typeof buildEnergyPersistence>[2],
  ): Promise<RevisionPiecePricingSnapshot> {
    const [product, brand, system, config, crystal] = await Promise.all([
      tx.product.findUnique({
        where: { id: calculated.idProd },
        select: { name: true, kind: true },
      }),
      tx.brand.findUnique({
        where: { id: calculated.idBrand },
        select: { name: true },
      }),
      tx.system.findUnique({
        where: { id: calculated.idSyst },
        select: { name: true },
      }),
      tx.config.findUnique({
        where: { id: calculated.idConf },
        select: { conf: true },
      }),
      calculated.idCryst
        ? tx.crystal.findUnique({
            where: { id: calculated.idCryst },
            select: { glass: true },
          })
        : Promise.resolve(null),
    ]);

    const energy = await buildEnergyPersistence(tx, {
      ...calculated, isLinear: product?.kind === 'LINEAR_MATERIAL',
    }, existingPiece);
    return {
      energy: {
        energyRatingId: energy.energyRatingId,
        energySnapshot: energy.energySnapshot === Prisma.DbNull ? null : energy.energySnapshot as Prisma.JsonValue,
      },
      designSnapshot: calculated.designSnapshot ?? null,
      doorDesignSnapshot: calculated.doorDesignSnapshot ?? null,
      networkPricing: calculated.networkPricing,
      rate: calculated.rate.toFixed(2),
      price: calculated.price.toFixed(2),
      regularPrice: (calculated.regularPrice ?? calculated.price).toFixed(2), regularCustomerPrice: (calculated.regularCustomerPrice ?? calculated.customerPrice).toFixed(2), promotionSnapshot: calculated.promotionSnapshot,
      netProfit: calculated.netProfit.toFixed(2),
      markup: calculated.markup.toFixed(18),
      dealerMarkupDecimal: calculated.dealerMarkupDecimal.toFixed(4),
      netProfitD: calculated.netProfitD.toFixed(2),
      subtotal: calculated.subtotal.toFixed(2),
      customerPrice: calculated.customerPrice.toFixed(2),
      customerSubtotal: calculated.customerSubtotal.toFixed(2),
      dpPosPsf: calculated.dpPosPsf.toFixed(2),
      dpNegPsf: calculated.dpNegPsf.toFixed(2),
      highBottomPercent: calculated.highBottomPercent?.toFixed(4) ?? null,
      display: {
        productName: product?.name ?? null,
        brandName: brand?.name ?? null,
        systemName: system?.name ?? null,
        configName: config?.conf ?? null,
        crystalName: crystal?.glass ?? null,
      },
    };
  }

  private estimateTotalsSnapshot(estimate: {
    originalPriceT?: Prisma.Decimal; originalCustomerPriceT?: Prisma.Decimal; discountAmount?: Prisma.Decimal; customerDiscountAmount?: Prisma.Decimal;
    units: number;
    rateT: Prisma.Decimal;
    priceT: Prisma.Decimal;
    netProfit: Prisma.Decimal;
    taxRate: Prisma.Decimal;
    taxAmount: Prisma.Decimal;
    totalPayable: Prisma.Decimal;
    customerPriceT: Prisma.Decimal;
    customerTaxRate: Prisma.Decimal;
    customerTaxAmount: Prisma.Decimal;
    customerTotalPayable: Prisma.Decimal;
    netProfitD: Prisma.Decimal;
  }): Prisma.InputJsonValue {
    return {
      originalPriceT: (estimate.originalPriceT ?? estimate.priceT).toString(), originalCustomerPriceT: (estimate.originalCustomerPriceT ?? estimate.customerPriceT).toString(), discountAmount: (estimate.discountAmount ?? 0).toString(), customerDiscountAmount: (estimate.customerDiscountAmount ?? 0).toString(),
      units: estimate.units,
      rateT: estimate.rateT.toString(),
      priceT: estimate.priceT.toString(),
      netProfit: estimate.netProfit.toString(),
      taxRate: estimate.taxRate.toString(),
      taxAmount: estimate.taxAmount.toString(),
      totalPayable: estimate.totalPayable.toString(),
      customerPriceT: estimate.customerPriceT.toString(),
      customerTaxRate: estimate.customerTaxRate.toString(),
      customerTaxAmount: estimate.customerTaxAmount.toString(),
      customerTotalPayable: estimate.customerTotalPayable.toString(),
      netProfitD: estimate.netProfitD.toString(),
    };
  }

  private async resolveEstimateOwnerMarkup(
    estimateId: number,
    tx: PrismaTransactionClient,
  ): Promise<Decimal> {
    const estimate = await tx.estimate.findUnique({
      where: { id: estimateId },
      select: {
        ownerMarkupSnapshot: true,
      },
    });
    if (!estimate) throw new NotFoundException('Estimate not found.');
    return new Decimal(estimate.ownerMarkupSnapshot.toString());
  }

  // Una corrección pertenece a la propuesta que se está editando. Un borrador
  // antiguo sin revisión solo puede continuar el rechazo inmediatamente anterior.
  private draftSourceRevision<T extends Pick<InstallationReviewJob['revisions'][number],
    'quoteId' | 'installationJobId' | 'version' | 'status' | 'approvedAt' | 'appliedAt'>>(
    jobId: number,
    quotes: Pick<InstallationReviewJob['quotes'][number], 'id' | 'jobId' | 'version' | 'status' | 'approvedAt'>[],
    revisions: T[],
  ): T | undefined {
    const current = quotes[0];
    if (!current || current.jobId !== jobId || current.approvedAt ||
        current.status === 'APPROVED' || current.status === 'SUPERSEDED') return;
    const own = revisions.find(r => r.quoteId === current.id);
    const legacy = current.status === 'DRAFT' && !own;
    const source = legacy ? quotes.find(q => q.version === current.version - 1) : current;
    if (!source || source.jobId !== jobId || source.approvedAt || (legacy && source.status !== 'SUPERSEDED')) return;
    const revision = own ?? revisions.find(r => r.quoteId === source.id);
    if (!revision || revision.installationJobId !== jobId || revision.version !== source.version ||
        revision.approvedAt || revision.appliedAt ||
        revision.status !== (legacy ? 'REJECTED' : current.status)) return;
    return revision;
  }

  // Una corrección exclusivamente de contacto no invalida las piezas propuestas.
  private async materialChangedSinceRejection(
    estimateId: number,
    revision: Pick<InstallationReviewJob['revisions'][number], 'status' | 'submittedAt'>,
    tx: PrismaTransactionClient,
  ) {
    return revision.status === 'REJECTED' && Boolean(await tx.materialRevision.findFirst({
      where: {
        estimateId, status: 'APPLIED', items: { not: [] },
        ...(revision.submittedAt ? { appliedAt: { gte: revision.submittedAt } } : {}),
      },
      select: { id: true },
    }));
  }

  private async measurementRevisionContext(jobId: number, tx: PrismaTransactionClient, measurementId?: number) {
    const job = await tx.installationJob.findUnique({
      where: { id: jobId },
      select: {
        status: true,
        estimateId: true,
        estimate: { select: { order: { select: { id: true } } } },
        quotes: {
          orderBy: { version: 'desc' }, take: 2,
          select: { id: true, jobId: true, version: true, status: true, approvedAt: true },
        },
        revisions: {
          orderBy: { version: 'desc' }, take: 1,
          include: { items: {
            where: measurementId == null ? undefined : { measurementId },
            include: { measurement: {
              select: { jobId: true, pieceId: true, unitIndex: true, isManual: true },
            } },
          } },
        },
      },
    });
    if (!job) throw new NotFoundException('Installation job not found.');
    const hasOrder = Boolean(job.estimate.order);
    const quote = job.quotes?.[0];
    const context = { quote, hasOrder, status: job.status };
    const revision = hasOrder ? undefined : this.draftSourceRevision(jobId, job.quotes ?? [], job.revisions ?? []);
    if (!hasOrder && !revision && (quote?.status === 'PENDING_ADMIN_APPROVAL' ||
        quote?.status === 'PENDING_CUSTOMER_APPROVAL') && job.revisions?.some(r => r.quoteId === quote.id)) {
      throw new ConflictException(REVISION_CHANGED);
    }
    if (revision && await this.materialChangedSinceRejection(job.estimateId, revision, tx)) {
      return { ...context, revision: undefined };
    }
    if (revision && (revision.estimateId !== job.estimateId || revision.items.some(item => {
      const m = item.measurement;
      return !m || m.jobId !== jobId || m.isManual || m.pieceId !== item.originalPieceId ||
        m.unitIndex !== item.sourceUnitIndex || (item.originalPieceId == null) !== (item.action === 'ADD');
    }))) {
      throw new ConflictException(REVISION_CHANGED);
    }
    return { ...context, revision };
  }

  private async ensureDraftRevision(
    jobId: number,
    quote: {
      id: number;
      version: number;
      approvalReason: InstallationQuoteReason;
    },
    actorId: number,
    tx: PrismaTransactionClient,
    source?: InstallationReviewJob['revisions'][number],
  ) {
    const existing = await tx.estimateRevision.findUnique({
      where: { quoteId: quote.id },
      include: { items: true },
    });
    if (existing) {
      if (existing.status !== EstimateRevisionStatus.DRAFT) {
        throw new BadRequestException(
          'The material revision is no longer editable.',
        );
      }
      return existing;
    }

    const job = await tx.installationJob.findUnique({
      where: { id: jobId },
      select: {
        estimateId: true,
        estimate: true,
      },
    });
    if (!job) throw new NotFoundException('Installation job not found.');

    await tx.estimateRevision.updateMany({
      where: {
        installationJobId: jobId,
        status: EstimateRevisionStatus.DRAFT,
      },
      data: { status: EstimateRevisionStatus.SUPERSEDED },
    });

    const totals = this.estimateTotalsSnapshot(job.estimate);
    return tx.estimateRevision.create({
      data: {
        estimateId: job.estimateId,
        installationJobId: jobId,
        quoteId: quote.id,
        version: quote.version,
        status: EstimateRevisionStatus.DRAFT,
        reason: quote.approvalReason,
        originalTotals: totals,
        revisedTotals: source
          ? this.jsonValue(source.revisedTotals)
          : totals,
        createdById: actorId,
        ...(source
          ? {
              items: {
                create: source.items.map((item) => ({
                  measurementId: item.measurementId,
                  originalPieceId: item.originalPieceId,
                  sourceUnitIndex: item.sourceUnitIndex,
                  action: item.action,
                  reason: item.reason,
                  reasonNote: item.reasonNote,
                  originalSnapshot: this.jsonValue(item.originalSnapshot),
                  ...(item.proposedPieceInput == null
                    ? {}
                    : {
                        proposedPieceInput: this.jsonValue(
                          item.proposedPieceInput,
                        ),
                      }),
                  ...(item.calculatedSnapshot == null
                    ? {}
                    : {
                        calculatedSnapshot: this.jsonValue(
                          item.calculatedSnapshot,
                        ),
                      }),
                })),
              },
            }
          : {}),
      },
      include: { items: true },
    });
  }

  private async recomputeRevisionTotals(
    revisionId: number,
    tx: PrismaTransactionClient,
  ) {
    const revision = await tx.estimateRevision.findUnique({
      where: { id: revisionId },
      include: {
        items: true,
        estimate: {
          include: {
            pieces: {
              orderBy: { id: 'asc' },
              include: revisionPieceInclude,
            },
          },
        },
        installationJob: {
          include: {
            measurements: {
              where: { pieceId: { not: null }, isManual: false },
              orderBy: [{ pieceId: 'asc' }, { unitIndex: 'asc' }],
            },
          },
        },
      },
    });
    if (!revision) throw new NotFoundException('Estimate revision not found.');

    const itemByMeasurement = new Map(
      revision.items.map((item) => [item.measurementId, item]),
    );
    const measurementsByPiece = new Map<
      number,
      typeof revision.installationJob.measurements
    >();
    for (const measurement of revision.installationJob.measurements) {
      if (measurement.pieceId == null) continue;
      const current = measurementsByPiece.get(measurement.pieceId) ?? [];
      current.push(measurement);
      measurementsByPiece.set(measurement.pieceId, current);
    }

    const rows: Array<{
      networkPricing?: unknown;
      original: Decimal; originalCustomer: Decimal;
      rate: Decimal;
      price: Decimal;
      customerPrice: Decimal;
    }> = [];

    for (const piece of revision.estimate.pieces) {
      const measurements = measurementsByPiece.get(piece.id) ?? [];
      for (const measurement of measurements) {
        const item = itemByMeasurement.get(measurement.id);
        if (item?.action === EstimateRevisionItemAction.REMOVE) continue;

        const pricing = item?.calculatedSnapshot as
          | (RevisionPiecePricingSnapshot & Prisma.JsonObject)
          | null;
        rows.push({
          networkPricing: pricing?.networkPricing ?? piece.networkPricing,
          original: new Decimal(pricing?.regularPrice ?? pricing?.price ?? piece.regularPrice.toString()), originalCustomer: new Decimal(pricing?.regularCustomerPrice ?? pricing?.customerPrice ?? piece.regularCustomerPrice.toString()),
          rate: new Decimal(pricing?.rate ?? piece.rate.toString()),
          price: new Decimal(pricing?.price ?? piece.price.toString()),
          customerPrice: new Decimal(
            pricing?.customerPrice ?? piece.customerPrice.toString(),
          ),
        });
      }

      for (let index = measurements.length; index < piece.qty; index += 1) {
        rows.push({
          networkPricing: piece.networkPricing,
          original: new Decimal(piece.regularPrice.toString()), originalCustomer: new Decimal(piece.regularCustomerPrice.toString()),
          rate: new Decimal(piece.rate.toString()),
          price: new Decimal(piece.price.toString()),
          customerPrice: new Decimal(piece.customerPrice.toString()),
        });
      }
    }

    for (const item of revision.items) {
      if (item.action !== EstimateRevisionItemAction.ADD || item.originalPieceId != null) continue;
      const pricing = item.calculatedSnapshot as RevisionPiecePricingSnapshot | null;
      if (!pricing || !item.proposedPieceInput) {
        throw new BadRequestException('An added piece is missing its specifications or saved price.');
      }
      rows.push({
        networkPricing: pricing.networkPricing,
        original: new Decimal(pricing.regularPrice ?? pricing.price),
        originalCustomer: new Decimal(pricing.regularCustomerPrice ?? pricing.customerPrice),
        rate: new Decimal(pricing.rate), price: new Decimal(pricing.price),
        customerPrice: new Decimal(pricing.customerPrice),
      });
    }

    const rateT = rows.reduce((sum, row) => sum.add(row.rate), new Decimal(0));
    const priceT = rows.reduce(
      (sum, row) => sum.add(row.price),
      new Decimal(0),
    );
    const customerPriceT = rows.reduce(
      (sum, row) => sum.add(row.customerPrice),
      new Decimal(0),
    );
    const taxRate = new Decimal(revision.estimate.taxRate.toString());
    const customerTaxRate = new Decimal(
      revision.estimate.customerTaxRate.toString(),
    );
    const taxAmount = priceT.mul(taxRate);
    const customerTaxAmount = customerPriceT.mul(customerTaxRate);

    const original = rows.reduce((s,r)=>s.add(r.original),new Decimal(0));
    const originalCustomer = rows.reduce((s,r)=>s.add(r.originalCustomer),new Decimal(0));
    const revisedTotals: Prisma.InputJsonValue = {
      ...Object.fromEntries(Object.entries(networkPieceTotals(rows.map(row => ({ qty: 1, networkPricing: row.networkPricing })))).map(([key, value]) => [key, value.toString()])),
      originalPriceT:original.toFixed(2), originalCustomerPriceT:originalCustomer.toFixed(2), discountAmount:original.sub(priceT).toFixed(2), customerDiscountAmount:originalCustomer.sub(customerPriceT).toFixed(2),
      units: rows.length,
      rateT: rateT.toFixed(2),
      priceT: priceT.toFixed(2),
      netProfit: priceT.minus(rateT).toFixed(2),
      taxRate: taxRate.toFixed(4),
      taxAmount: taxAmount.toFixed(2),
      totalPayable: priceT.add(taxAmount).toFixed(2),
      customerPriceT: customerPriceT.toFixed(2),
      customerTaxRate: customerTaxRate.toFixed(4),
      customerTaxAmount: customerTaxAmount.toFixed(2),
      customerTotalPayable: customerPriceT.add(customerTaxAmount).toFixed(2),
      netProfitD: customerPriceT.minus(priceT).toFixed(2),
    };

    return tx.estimateRevision.update({
      where: { id: revisionId },
      data: { revisedTotals },
    });
  }

  private async saveUnitReplacement(
    revision: { id: number; estimateId: number },
    measurement: { id: number; unitIndex: number },
    original: RevisionPieceRecord,
    input: CreatePieceDto,
    reason: EstimateRevisionChangeReason,
    reasonNote: string | null,
    actorId: number,
    tx: PrismaTransactionClient,
    previous?: RevisionUnit,
  ) {
    const { replacementInput, calculated } = await this.calculateReplacementPiece(
      revision.estimateId, original, input, tx, previous,
    );
    const product = await tx.product.findUnique({ where: { id: calculated.idProd }, select: { kind: true } });
    if (!product) throw new ConflictException(REPLACEMENT_UNAVAILABLE);
    const previousInput = previous?.action === 'REPLACE'
      ? previous.proposedPieceInput as unknown as CreatePieceDto : null;
    const previousPricing = previous?.calculatedSnapshot as RevisionPiecePricingSnapshot | null;
    const pricing = await this.calculatedRevisionSnapshot(calculated, tx,
      previousInput && previousPricing?.energy ? { ...previousInput, ...previousPricing.energy } : original);
    await tx.installationMeasurement.update({
      where: { id: measurement.id },
      data: {
        ...this.unitDimensions(calculated, product.kind),
        status: InstallationMeasurementStatus.COMPLETED,
        measuredById: actorId,
        measuredAt: new Date(),
      },
    });
    const key = { revisionId: revision.id, measurementId: measurement.id };
    const data = {
      originalPieceId: original.id,
      sourceUnitIndex: measurement.unitIndex,
      action: EstimateRevisionItemAction.REPLACE,
      reason,
      reasonNote,
      proposedPieceInput: this.jsonValue(replacementInput),
      calculatedSnapshot: this.jsonValue(pricing),
    };
    await tx.estimateRevisionItem.upsert({
      where: { revisionId_measurementId: key },
      create: { ...key, ...data, originalSnapshot: this.originalRevisionSnapshot(original) },
      update: data,
    });
  }

  private async upsertMeasuredPieceRevision(
    jobId: number,
    measurementId: number,
    quote: {
      id: number;
      version: number;
      approvalReason: InstallationQuoteReason;
    },
    actorId: number,
    tx: PrismaTransactionClient,
  ) {
    const measurement = await tx.installationMeasurement.findFirst({
      where: { id: measurementId, jobId, isManual: false },
      include: { piece: { include: revisionPieceInclude } },
    });
    if (!measurement?.piece) {
      throw new BadRequestException(
        'This field measurement is not linked to an Estimate Piece.',
      );
    }

    const revision = await this.ensureDraftRevision(jobId, quote, actorId, tx);
    const previous = revision.items.find(item => item.measurementId === measurementId);
    if (previous?.action === 'REMOVE') throw new ConflictException(RESTORE_BEFORE_EDITING);
    if (previous?.action === 'REPLACE') {
      const stored = previous.proposedPieceInput as unknown as CreatePieceDto;
      if (!stored?.idProd || !previous.calculatedSnapshot) throw new ConflictException(REPLACEMENT_UNAVAILABLE);
      const product = await tx.product.findUnique({ where: { id: stored.idProd }, select: { kind: true } });
      if (!product) throw new ConflictException(REPLACEMENT_UNAVAILABLE);
      // La unidad sigue siendo un reemplazo aunque vuelva a las medidas originales.
      const input = this.applyMeasuredDimensions({ ...stored }, product.kind, measurement);
      await this.saveUnitReplacement(revision, measurement, measurement.piece, input,
        previous.reason, previous.reasonNote, actorId, tx, previous);
      await this.recomputeRevisionTotals(revision.id, tx);
      return { revision, action: previous.action };
    }
    const originalInput = this.pieceInputFromPersisted(measurement.piece, 1);
    const proposedInput = this.pieceInputFromMeasurement(measurement.piece, measurement);
    const action =
      createEstimateRevisionPieceFingerprint(originalInput) ===
      createEstimateRevisionPieceFingerprint(proposedInput)
        ? EstimateRevisionItemAction.UNCHANGED
        : EstimateRevisionItemAction.UPDATE;
    const originalSnapshot = this.originalRevisionSnapshot(measurement.piece) as Prisma.InputJsonObject;
    let pricing: Prisma.InputJsonValue;
    if (action === EstimateRevisionItemAction.UNCHANGED) {
      pricing = originalSnapshot.pricing!;
    } else {
      const calculated = await this.pieceCalculator.calculatePieceMetrics(
        proposedInput,
        await this.resolveEstimateOwnerMarkup(revision.estimateId, tx),
        tx,
        await this.promotionRevisionCache(revision.estimateId, tx, measurement.piece),
      );
      proposedInput.muntin = calculated.muntin ?? null;
      proposedInput.idFC = calculated.idFC;
      proposedInput.idDesign = calculated.idDesign ?? null;
      proposedInput.idDesignColor = calculated.idDesignColor ?? null;
      proposedInput.idDoorDesign = calculated.idDoorDesign ?? null;
      proposedInput.frameColorBeforeDesignId = calculated.frameColorBeforeDesignId ?? null;
      pricing = this.jsonValue(await this.calculatedRevisionSnapshot(calculated, tx, measurement.piece));
    }

    await tx.estimateRevisionItem.upsert({
      where: {
        revisionId_measurementId: {
          revisionId: revision.id,
          measurementId,
        },
      },
      create: {
        revisionId: revision.id,
        measurementId,
        originalPieceId: measurement.pieceId,
        sourceUnitIndex: measurement.unitIndex,
        action,
        reason: EstimateRevisionChangeReason.REMEASUREMENT,
        originalSnapshot: this.originalRevisionSnapshot(measurement.piece),
        proposedPieceInput: this.jsonValue(proposedInput),
        calculatedSnapshot: this.jsonValue(pricing),
      },
      update: {
        originalPieceId: measurement.pieceId,
        sourceUnitIndex: measurement.unitIndex,
        action,
        reason: EstimateRevisionChangeReason.REMEASUREMENT,
        reasonNote: null,
        originalSnapshot: this.originalRevisionSnapshot(measurement.piece),
        proposedPieceInput: this.jsonValue(proposedInput),
        calculatedSnapshot: this.jsonValue(pricing),
      },
    });
    await this.recomputeRevisionTotals(revision.id, tx);
    return { revision, action };
  }

  private profileFromQuote(quote: {
    profileId: number | null;
    profileNameSnapshot: string;
    profileAdjustmentPercent: Prisma.Decimal;
    profileMinimumSnapshot: Prisma.Decimal;
    profileRateAdjustmentsSnapshot?: Prisma.JsonValue;
  }): InstallationProfileSnapshot {
    return {
      id: quote.profileId,
      name: quote.profileNameSnapshot,
      adjustmentPercent: new Decimal(quote.profileAdjustmentPercent.toString()),
      minimumCharge: new Decimal(quote.profileMinimumSnapshot.toString()),
      ...(quote.profileRateAdjustmentsSnapshot != null
        ? { rateAdjustments: quote.profileRateAdjustmentsSnapshot as unknown as InstallationProfileSnapshot['rateAdjustments'] }
        : {}),
    };
  }

  private async requireActiveInstallation(jobId: number, tx: PrismaTransactionClient, transition?: 'start' | 'complete') {
    // Leer de nuevo bajo el mismo bloqueo del estimado que utilizan el cierre y la cancelación.
    const job = await tx.installationJob.findUnique({
      where: { id: jobId },
      select: {
        estimateId: true, status: true, canceledAt: true, completedAt: true,
        estimate: { select: { order: {
          select: {
            ...installationOrderSelect,
            fulfillmentMethod: transition === 'start',
            deliveries: transition === 'start' && {
              where: { type: DeliveryType.INSTALLATION_OVERRIDE, status: { not: DeliveryStatus.CANCELED } },
              orderBy: { sequence: 'asc' },
              take: 1,
              select: { id: true, type: true, status: true, payment: true },
            },
          },
        } } },
        quotes: Boolean(transition) && { orderBy: { version: 'desc' }, take: 1, select: { id: true, status: true } },
      },
    });
    if (!job) throw new NotFoundException('Installation job not found.');
    assertInstallationNotCanceled(job);
    assertInstallationNotCompleted(job);
    return job;
  }

  private assertInstallationStage(
    current: Awaited<ReturnType<InstallationWorkflowService['requireActiveInstallation']>>,
    expected: InstallationReviewJob,
  ) {
    const order = current.estimate.order;
    const latest = current.quotes[0];
    // Quitar una línea puede abrir un borrador sin cambiar el estado de la instalación.
    if (current.status !== expected.status || !order || order.id !== expected.estimate.order?.id ||
        order.status.name !== expected.estimate.order.status.name || latest?.id !== expected.quotes[0]?.id ||
        latest?.status !== expected.quotes[0]?.status || latest?.status === InstallationQuoteStatus.DRAFT ||
        latest?.status === InstallationQuoteStatus.PENDING_ADMIN_APPROVAL ||
        latest?.status === InstallationQuoteStatus.PENDING_CUSTOMER_APPROVAL) {
      throw installationStageChanged();
    }
  }

  private async assertQuoteWritable(jobId: number, tx: PrismaTransactionClient) {
    const job = await this.requireActiveInstallation(jobId, tx);
    await assertNoPendingMaterialRevision(tx, job.estimateId);
  }

  private async ensureDraftQuote(
    jobId: number,
    actorId: number,
    tx: PrismaTransactionClient,
    applyingMaterialRevision = false,
  ) {
    if (!applyingMaterialRevision) await this.assertQuoteWritable(jobId, tx);
    const activeCharge = await tx.payment.findFirst({
      where: {
        installationJobId: jobId,
        type: {
          in: [
            PaymentType.INSTALLATION_DEPOSIT,
            PaymentType.MATERIAL,
            PaymentType.INSTALLMENT,
            PaymentType.INSTALLATION,
          ],
        },
        status: PaymentStatus.PENDING,
        stripeSessionId: { not: null },
      },
      select: { type: true },
    });
    if (activeCharge) {
      throw new BadRequestException(
        `Cancel the active ${activeCharge.type.toLowerCase()} checkout before changing the installation quote.`,
      );
    }

    const latest = await tx.installationQuote.findFirst({
      where: { jobId },
      orderBy: { version: 'desc' },
      include: {
        coverageSnapshot: true,
        revision: { select: { id: true } },
        lines: { select: quoteLineSnapshotSelect, orderBy: { id: 'asc' } },
      },
    });

    if (!latest) {
      throw new BadRequestException('Installation quote was not initialized.');
    }
    const pending = latest.status === InstallationQuoteStatus.PENDING_ADMIN_APPROVAL ||
      latest.status === InstallationQuoteStatus.PENDING_CUSTOMER_APPROVAL;
    const legacyDraft = latest.status === InstallationQuoteStatus.DRAFT && latest.version > 1 && !latest.revision;
    const source = !applyingMaterialRevision && (pending || latest.status === InstallationQuoteStatus.REJECTED || legacyDraft)
      ? (await this.measurementRevisionContext(jobId, tx)).revision
      : undefined;
    if (latest.status === InstallationQuoteStatus.DRAFT) {
      if (source) {
        await this.ensureDraftRevision(jobId, latest, actorId, tx, source);
        // Un recálculo previo pudo haber usado las piezas originales.
        await this.markQuoteForRecalculation(latest.id, tx);
        latest.needsRecalculation = true;
      }
      return latest;
    }

    if (pending) {
      const submittedAddition = await tx.estimateRevisionItem.findFirst({ where: {
        action: EstimateRevisionItemAction.ADD, revision: { quoteId: latest.id },
      }, select: { id: true } });
      if (submittedAddition) throw new ConflictException('This combined material revision has been submitted. Return it for changes before editing.');
      await tx.estimateRevision.updateMany({
        where: {
          installationJobId: jobId,
          quoteId: latest.id,
          status: { in: [EstimateRevisionStatus.PENDING_ADMIN_APPROVAL, EstimateRevisionStatus.PENDING_CUSTOMER_APPROVAL] },
        },
        data: { status: EstimateRevisionStatus.SUPERSEDED },
      });
    }

    if (
      latest.status !== InstallationQuoteStatus.APPROVED &&
      latest.status !== InstallationQuoteStatus.SUPERSEDED
    ) {
      await tx.installationQuote.update({
        where: { id: latest.id },
        data: { status: InstallationQuoteStatus.SUPERSEDED },
      });
    }

    const context = await tx.installationJob.findUnique({
      where: { id: jobId },
      select: {
        dealerMeasurementsAcceptedAt: true,
        permit: { select: { status: true } },
        estimate: { select: { order: { select: { id: true } } } },
      },
    });
    const approvalReason = context?.estimate.order
      ? InstallationQuoteReason.FIELD_CHANGE
      : context?.permit?.status === InstallationPermitStatus.CHANGES_REQUIRED
        ? InstallationQuoteReason.PERMIT_REVISION
        : context?.dealerMeasurementsAcceptedAt
          ? InstallationQuoteReason.DEALER_MEASUREMENTS
        : InstallationQuoteReason.REMEASUREMENT;

    const draft = await tx.installationQuote.create({
      data: {
        jobId,
        version: latest.version + 1,
        status: InstallationQuoteStatus.DRAFT,
        approvalReason,
        profileId: latest.profileId,
        profileNameSnapshot: latest.profileNameSnapshot,
        profileAdjustmentPercent: latest.profileAdjustmentPercent,
        profileMinimumSnapshot: latest.profileMinimumSnapshot,
        profileRateAdjustmentsSnapshot: latest.profileRateAdjustmentsSnapshot == null
          ? Prisma.DbNull : latest.profileRateAdjustmentsSnapshot as Prisma.InputJsonValue,
        providerCostSnapshot: latest.providerCostSnapshot == null
          ? Prisma.DbNull : latest.providerCostSnapshot as Prisma.InputJsonValue,
        baseSubtotal: latest.baseSubtotal,
        adjustedSubtotal: latest.adjustedSubtotal,
        serviceMinimumAdjustment: latest.serviceMinimumAdjustment,
        serviceMinimumsSnapshot:
          latest.serviceMinimumsSnapshot === null
            ? Prisma.JsonNull
            : (latest.serviceMinimumsSnapshot as Prisma.InputJsonValue),
        minimumAdjustment: latest.minimumAdjustment,
        installationSurcharge: latest.installationSurcharge,
        ...(latest.coverageSnapshot ? { coverageSnapshot: { create: { data: latest.coverageSnapshot.data as Prisma.InputJsonValue } } } : {}),
        total: latest.total,
        notes: latest.notes,
        createdById: actorId,
        lines: {
          createMany: {
            data: latest.lines.map((line) => ({
              ...line,
              ruleSnapshot:
                line.ruleSnapshot === null
                  ? Prisma.JsonNull
                  : (line.ruleSnapshot as Prisma.InputJsonValue),
              timeSnapshot:
                line.timeSnapshot == null
                  ? Prisma.DbNull
                  : (line.timeSnapshot as Prisma.InputJsonValue),
              rateAdjustmentSnapshot: line.rateAdjustmentSnapshot == null
                ? Prisma.DbNull : line.rateAdjustmentSnapshot as Prisma.InputJsonValue,
            })),
          },
        },
      },
      include: {
        lines: { select: quoteLineSnapshotSelect, orderBy: { id: 'asc' } },
      },
    });
    // Las líneas automáticas siempre deben calcularse sobre la misma propuesta
    // que se enviará, incluso si el primer cambio es una abertura o un servicio.
    if (source) await this.ensureDraftRevision(jobId, draft, actorId, tx, source);
    return draft;
  }

  private async recalculateQuoteTotals(
    quoteId: number,
    tx: PrismaTransactionClient,
    preservedMinimums?: unknown,
  ) {
    const quote = await tx.installationQuote.findUnique({
      where: { id: quoteId },
      include: {
        coverageSnapshot: true,
        job: { select: { installationAddressConfirmedAt: true } },
        lines: {
          select: {
            serviceId: true,
            origin: true,
            serviceNameSnapshot: true,
            baseAmount: true,
            adjustedAmount: true,
            timeSnapshot: true,
            service: { select: { minimumCharge: true } },
          },
        },
      },
    });
    if (!quote)
      throw new NotFoundException(`Installation quote #${quoteId} not found.`);

    const baseSubtotal = quote.lines.reduce(
      (total, line) => total.add(line.baseAmount.toString()),
      new Decimal(0),
    );
    const adjustedSubtotal = quote.lines.reduce(
      (total, line) => total.add(line.adjustedAmount.toString()),
      new Decimal(0),
    );
    // Los perfiles por tarifa suman su margen después de cubrir todos los
    // mínimos del proveedor. Las cotizaciones antiguas conservan su fórmula.
    const separateProviderCost = quote.profileRateAdjustmentsSnapshot != null;
    const providerLines = quote.lines.map(line => ({ ...line, adjustedAmount: line.baseAmount }));
    const minimumLines = separateProviderCost ? providerLines : quote.lines;
    const serviceMinimums = this.pricing.calculateServiceMinimums(
      minimumLines.map((line) => ({
        serviceId: line.serviceId,
        serviceName: line.serviceNameSnapshot,
        minimumCharge: (Array.isArray(preservedMinimums) ? preservedMinimums.find(minimum => Number(minimum.serviceId) === line.serviceId)?.minimumCharge : null) ?? line.service.minimumCharge,
        adjustedAmount: line.adjustedAmount,
      })),
    );
    const subtotalAfterServiceMinimums = (separateProviderCost ? baseSubtotal : adjustedSubtotal).add(
      serviceMinimums.totalAdjustment,
    );

    const previouslyApproved = await tx.installationQuote.findFirst({
      where: {
        jobId: quote.jobId,
        version: { lt: quote.version },
        status: {
          in: [
            InstallationQuoteStatus.APPROVED,
            InstallationQuoteStatus.SUPERSEDED,
          ],
        },
        approvedAt: { not: null },
      },
      orderBy: { version: 'desc' },
      select: { minimumAdjustment: true },
    });

    const minimumAdjustment = previouslyApproved && !separateProviderCost
      ? new Decimal(previouslyApproved.minimumAdjustment.toString())
      : Decimal.max(
          0,
          new Decimal(quote.profileMinimumSnapshot.toString()).minus(
            subtotalAfterServiceMinimums,
          ),
        );
    const installationBase = subtotalAfterServiceMinimums.add(minimumAdjustment);
    if (quote.job?.installationAddressConfirmedAt && !quote.coverageSnapshot) {
      throw new BadRequestException('Installation pricing must be verified before recalculating.');
    }
    const coverageSnapshot = quote.coverageSnapshot?.data as unknown as CoverageSnapshot | undefined;
    const calculation = coverageSnapshot
      ? installationSurchargeCalculation(
          installationBaseForSurcharge(installationBase, minimumLines, serviceMinimums.snapshot),
          coverageSnapshot,
          this.pricing.calculateTotalMinutes(quote.lines),
        )
      : null;
    const surcharge = new Decimal(calculation?.totalCharge ?? 0);
    const providerTotal = installationBase.add(surcharge);
    const total = separateProviderCost
      ? providerTotal.add(adjustedSubtotal.minus(baseSubtotal))
      : providerTotal;
    if (total.gt('9999999999.99')) {
      throw new BadRequestException('The installation amount exceeds the supported limit. Please contact support.');
    }

    return tx.installationQuote.update({
      where: { id: quoteId },
      data: {
        baseSubtotal: new Prisma.Decimal(baseSubtotal.toFixed(2)),
        adjustedSubtotal: new Prisma.Decimal(adjustedSubtotal.toFixed(2)),
        serviceMinimumAdjustment: new Prisma.Decimal(
          serviceMinimums.totalAdjustment.toFixed(2),
        ),
        serviceMinimumsSnapshot:
          serviceMinimums.snapshot.length === 0
            ? Prisma.JsonNull
            : (serviceMinimums.snapshot as Prisma.InputJsonValue),
        minimumAdjustment: new Prisma.Decimal(minimumAdjustment.toFixed(2)),
        installationSurcharge: new Prisma.Decimal(surcharge.toFixed(2)),
        ...(separateProviderCost ? { providerCostSnapshot: {
          schema: 1,
          baseSubtotal: baseSubtotal.toFixed(2),
          serviceMinimumAdjustment: serviceMinimums.totalAdjustment.toFixed(2),
          minimumAdjustment: minimumAdjustment.toFixed(2),
          installationSurcharge: surcharge.toFixed(2),
          total: providerTotal.toFixed(2),
        } } : {}),
        ...(coverageSnapshot?.schema === 2 && calculation
          ? {
              coverageSnapshot: {
                update: { data: { ...coverageSnapshot, calculation } as Prisma.InputJsonValue },
              },
            }
          : {}),
        total: new Prisma.Decimal(total.toFixed(2)),
      },
    });
  }

  private async markQuoteForRecalculation(
    quoteId: number,
    tx: PrismaTransactionClient,
  ) {
    await tx.installationQuote.update({
      where: { id: quoteId },
      data: { needsRecalculation: true },
    });
  }

  private priceAutomaticLine(
    pieceLabel: string,
    input: Parameters<InstallationPricingService['calculateLine']>[0],
  ) {
    try {
      return this.pricing.calculateLine(input);
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      throw new BadRequestException(`${pieceLabel}. ${error.message}`);
    }
  }

  private async rebuildAutomaticLines(
    jobId: number,
    quoteId: number,
    tx: PrismaTransactionClient,
    measurementIds?: number[],
  ) {
    const quote = await tx.installationQuote.findUnique({
      where: { id: quoteId },
    });
    if (!quote || quote.status !== InstallationQuoteStatus.DRAFT) {
      throw new BadRequestException('Only a draft quote can be recalculated.');
    }

    await tx.installationQuoteLine.deleteMany({
      where: { quoteId, origin: InstallationLineOrigin.AUTO, ...(measurementIds ? { measurementId: { in: measurementIds } } : {}) },
    });

    const measurements = await tx.installationMeasurement.findMany({
      where: { jobId, OR: [
        { pieceId: { not: null } },
        { isManual: false, revisionItems: { some: {
          action: EstimateRevisionItemAction.ADD, revision: { quoteId },
        } } },
      ], ...(measurementIds ? { id: { in: measurementIds } } : {}) },
      include: {
        piece: {
          include: {
            conf: true,
          },
        },
      },
      orderBy: [{ pieceId: 'asc' }, { unitIndex: 'asc' }],
    });
    const materialRevision = await tx.estimateRevision.findUnique({
      where: { quoteId },
      include: { items: true },
    });
    const revisionItemByMeasurement = new Map(
      (materialRevision?.items ?? []).map((item) => [item.measurementId, item]),
    );

    const profile = this.profileFromQuote(quote);
    let sortOrder = 0;
    // Cache catalog data only for this rebuild. Every measurement still resolves
    // its own components and prices from its current dimensions/revision.
    const configurations = new Map<
      string,
      Prisma.SysConfGetPayload<{ include: typeof installationSysConfInclude }>
    >();
    const pendingLines: Prisma.InstallationQuoteLineCreateManyInput[] = [];
    const flushLines = async () => {
      if (!pendingLines.length) return;
      await tx.installationQuoteLine.createMany({ data: pendingLines.splice(0) });
    };

    for (const measurement of measurements) {
      const piece = measurement.piece;
      const revisionItem = revisionItemByMeasurement.get(measurement.id);
      if (!piece && revisionItem?.action !== EstimateRevisionItemAction.ADD) continue;
      if (revisionItem?.action === EstimateRevisionItemAction.REMOVE) continue;
      const proposedPiece = revisionItem?.proposedPieceInput as
        | (Prisma.JsonObject & {
            idSyst?: number;
            idConf?: number;
            mark?: string;
            panelCount?: number | null;
          })
        | null;
      const sourceSystemId = Number(proposedPiece?.idSyst ?? piece?.idSyst);
      const sourceConfigId = Number(proposedPiece?.idConf ?? piece?.idConf);
      const label = measurement.label?.trim();
      const mark = proposedPiece?.mark?.trim() || piece?.mark?.trim() || label;
      const reference = mark ? `Piece "${mark}"` : piece ? `Piece #${piece.id}` : `Added piece #${measurement.id}`;
      const pieceLabel = `${reference}, unit ${measurement.unitIndex}${label && label !== mark ? ` (label "${label}")` : ''}`;

      const configurationKey = `${sourceSystemId}:${sourceConfigId}`;
      let sysConf = configurations.get(configurationKey);
      if (!sysConf) {
        const found = await tx.sysConf.findUnique({
          where: {
            idSystem_idConfig: { idSystem: sourceSystemId, idConfig: sourceConfigId },
          },
          include: installationSysConfInclude,
        });
        if (!found) {
          throw new BadRequestException(
            `${pieceLabel}. System configuration is missing.`,
          );
        }
        sysConf = found;
        configurations.set(configurationKey, found);
      }

      const resolvedPanelCount = proposedPiece
        ? this.positivePanelCount(
            proposedPiece.panelCount,
            sysConf.config.fixedPanelCount,
          )
        : this.positivePanelCount(
            measurement.panelCount,
            sysConf.config.fixedPanelCount,
          );

      // Linear products use one dimension. A replacement can have no width,
      // and a remeasurement can leave the original width alongside the new length.
      const width = sysConf.config.prod?.kind === ProductKind.LINEAR_MATERIAL
        ? measurement.lengthIn ?? measurement.widthIn
        : measurement.widthIn;
      let components;
      try {
        components = resolvePieceComponents({
          idSystem: sourceSystemId,
          idConfig: sourceConfigId,
          configName: sysConf.config.conf,
          dimensionMode: sysConf.dimensionMode,
          pricingComponents: sysConf.pricingComponents.map((component) => ({
            componentType: component.componentType,
            sourceConfigId: component.sourceConfigId,
            quantity: component.quantity,
            sourceSysConf: {
              config: { conf: component.sourceSysConf.config.conf },
            },
          })),
          width,
          height: measurement.heightIn,
          heightLeft: measurement.heightLeftIn,
          heightRight: measurement.heightRightIn,
          legHeight: measurement.legHeightIn,
          doorWidth: measurement.doorWidthIn,
          doorHeight: measurement.doorHeightIn,
          leftSideliteWidth: measurement.leftSideliteWidthIn,
          rightSideliteWidth: measurement.rightSideliteWidthIn,
          leftPanels: measurement.leftPanels,
          rightPanels: measurement.rightPanels,
          panelCount: resolvedPanelCount,
          lengthIn: measurement.lengthIn,
        });
      } catch (error) {
        throw new BadRequestException(
          `${pieceLabel}. ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      for (const component of components) {
        const mappings =
          sysConf.pricingComponents.length === 0
            ? sysConf.installationServices
            : (sysConf.pricingComponents.find(
                (candidate) => candidate.sourceConfigId === component.idConfig,
              )?.sourceSysConf.installationServices ?? []);

        for (const mapping of mappings) {
          if (!mapping.service.isActive) continue;

          const line = this.priceAutomaticLine(pieceLabel, {
            service: mapping.service,
            profile,
            origin: InstallationLineOrigin.AUTO,
            dimensions: {
              widthIn: component.widthIn,
              heightIn: component.heightIn,
              heightLeftIn: component.heightLeftIn,
              heightRightIn: component.heightRightIn,
              legHeightIn: component.legHeightIn,
              panelCount: component.panelCount,
              lengthIn: component.lengthIn,
              configName: component.configName,
            },
            measurementId: measurement.id,
            sourceSystemId: component.idSystem,
            sourceConfigId: component.idConfig,
            componentIndex: component.componentIndex,
            componentLabel: component.componentLabel,
            sortOrder: sortOrder++,
          });

          pendingLines.push({ quoteId, ...line });
          if (pendingLines.length >= INSTALLATION_LINE_BATCH_SIZE) await flushLines();
        }
      }
    }
    await flushLines();
  }

  private async rebuildManualLines(
    quoteId: number,
    tx: PrismaTransactionClient,
  ) {
    const lines = await tx.installationQuoteLine.findMany({
      where: {
        quoteId,
        origin: { not: InstallationLineOrigin.AUTO },
      },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        serviceId: true,
        origin: true,
        widthIn: true,
        heightIn: true,
        areaSqFt: true,
        panelCount: true,
        lengthIn: true,
        occurrences: true,
        description: true,
      },
    });
    if (lines.length === 0) return;

    await tx.installationQuoteLine.deleteMany({
      where: { id: { in: lines.map((line) => line.id) } },
    });

    for (const line of lines) {
      await this.addLineInTransaction(
        quoteId,
        additionalServiceInputFromStoredLine(line),
        line.origin,
        tx,
      );
    }
  }

  private async addLineInTransaction(
    quoteId: number,
    dto: AddInstallationLineDto,
    origin: InstallationLineOrigin,
    tx: PrismaTransactionClient,
  ) {
    const quote = await tx.installationQuote.findUnique({
      where: { id: quoteId },
    });
    if (!quote || quote.status !== InstallationQuoteStatus.DRAFT) {
      throw new BadRequestException(
        'Services can only be added to a draft quote.',
      );
    }

    const service = await tx.installationService.findUnique({
      where: { id: dto.serviceId },
      include: { rules: true },
    });
    if (!service || !service.isActive) {
      throw new BadRequestException(
        'The selected installation service is unavailable.',
      );
    }
    if (
      origin === InstallationLineOrigin.USER_SELECTED &&
      !service.availableForRequest
    ) {
      throw new BadRequestException(
        'The selected service is not available for initial requests.',
      );
    }
    if (
      origin === InstallationLineOrigin.FIELD_ADDED &&
      !service.availableForField
    ) {
      throw new BadRequestException(
        'The selected service is not available for field additions.',
      );
    }

    const profile = this.profileFromQuote(quote);
    const maxSort = await tx.installationQuoteLine.aggregate({
      where: { quoteId },
      _max: { sortOrder: true },
    });

    const line = this.pricing.calculateLine({
      service,
      profile,
      origin,
      dimensions: additionalServicePricingDimensions(dto),
      occurrences: dto.occurrences ?? 1,
      measurementId: null,
      sourceSystemId: null,
      sourceConfigId: null,
      componentLabel: null,
      description: dto.description,
      sortOrder: (maxSort._max.sortOrder ?? -1) + 1,
    });

    return tx.installationQuoteLine.create({
      data: { quoteId, ...line },
    });
  }

  async prepareDuplicateInstallation(source: InstallationDuplicationSource) {
    const address = installationAddress(source.installationAddress);
    if (!address) {
      throw new BadRequestException(
        'The original installation address is incomplete. Duplicate materials only and enter an installation address in the new estimate.',
      );
    }
    return this.coverage.prepare(address);
  }

  async duplicateInstallationInTransaction(
    estimateId: number,
    source: InstallationDuplicationSource,
    user: AuthUser,
    coverage: Awaited<ReturnType<InstallationCoverageCalculationService['prepare']>>,
    tx: PrismaTransactionClient,
  ) {
    return this.createRequestedInstallation(estimateId, {
      installationAddress: coverage.address,
      installationAddressConfirmed: true,
      permitRequested: source.permit !== null,
    }, user, coverage, tx, source);
  }

  private async createRequestedInstallation(
    estimateId: number,
    dto: RequestInstallationDto,
    user: AuthUser,
    coverage: Awaited<ReturnType<InstallationCoverageCalculationService['prepare']>>,
    tx: PrismaTransactionClient,
    duplicateSource?: InstallationDuplicationSource,
  ) {
    await this.coverage.assertCurrent(coverage.snapshot, tx);
    const estimate = await tx.estimate.findUnique({
      where: { id: estimateId },
      include: {
        status: true,
        order: true,
        payments: { select: estimatePaymentLockSelect },
        fulfillment: { select: { choice: true } },
        installationJob: true,
        user: { include: { role: true } },
        pieces: {
          orderBy: { id: 'asc' },
          include: revisionPieceInclude,
        },
      },
    });

    if (
      !estimate ||
      (!canViewAllInstallations(user.role?.name) &&
        !(duplicateSource && isPrivileged(user)) && (estimate.idUser !== user.id && (user.role?.name !== 'dealer' || !await canAccessOwner(tx, estimate.idUser, user))))
    ) {
      throw new NotFoundException(`Estimate #${estimateId} not found.`);
    }
    await assertNetworkEstimateCanProceed(tx, estimate);
    if (promotionExpired(estimate)) throw new BadRequestException(expiredPromotionMessage);
    if (estimate.installationJob) {
      throw new ConflictException(
        'Installation has already been requested for this estimate.',
      );
    }
    if (estimate.status.name !== 'Active' || estimate.order) {
      throw new BadRequestException(
        'Installation can only be requested for an active unpaid estimate.',
      );
    }
    // A draft opened before another session confirmed pickup or delivery cannot replace it.
    const hasPaymentHistory = hasEstimatePaymentHistory(estimate.payments);
    if (!hasPaymentHistory &&
        (estimate.fulfillment?.choice === 'DELIVERY' || estimate.fulfillment?.choice === 'PICKUP')) {
      throw fulfillmentChanged();
    }
    if (
      isMaterialPaymentLocked(estimate.payments) || estimate.payments.some(
        (payment) =>
          payment.status === PaymentStatus.PAID || payment.stripeSessionId,
      )
    ) {
      throw new BadRequestException(
        'Installation cannot be requested after checkout has started.',
      );
    }
    if (estimate.pieces.length === 0) {
      throw new BadRequestException(
        'Add at least one piece before requesting installation.',
      );
    }

    const paymentAccount = billingAccountId(estimate) === estimate.idUser ? estimate.user
      : await tx.user.findUniqueOrThrow({ where: { id: billingAccountId(estimate) }, select: { noInstallationDeposit: true, role: { select: { name: true } } } });
    const noDeposit = paymentAccount.role.name === 'dealer' && paymentAccount.noInstallationDeposit === true;
    const profile = await this.pricing.resolveProfileForUser(
      billingAccountId(estimate),
      tx,
    );
    const depositParameter = await tx.globalParameter.findUnique({
      where: { key: GlobalParameterKey.INSTALLATION_DEPOSIT },
    });
    const depositAmount = new Decimal(
      depositParameter?.value.toString() ?? 0,
    );
    if (!noDeposit && depositAmount.lte(0)) {
      throw new BadRequestException(
        'Configure a positive Installation Deposit before accepting installation requests.',
      );
    }

    const permitFee = dto.permitRequested ? await this.configuredPermitFee(tx) : null;

    const job = await tx.installationJob.create({
      data: {
        estimateId,
        installationAddress: coverage.address,
        installationAddressConfirmedAt: new Date(),
        requestedById: user.id,
        status: InstallationJobStatus.DEPOSIT_PAYMENT_PENDING,
        depositAmountSnapshot: new Prisma.Decimal(depositAmount.toFixed(2)),
        depositTermsSnapshot: estimate.paymentPlanSnapshot && !hasSeparateInstallation(planSnapshot(estimate.paymentPlanSnapshot))
          ? SCHEDULE_DEPOSIT_TERMS : INSTALLATION_DEPOSIT_TERMS,
        measurements: {
          createMany: {
            data: estimate.pieces.flatMap((piece) =>
              Array.from({ length: piece.qty }, (_, index) =>
                this.measurementCreateFromPiece(piece, index + 1),
              ),
            ),
          },
        },
        ...(permitFee
          ? {
              permit: {
                create: {
                  status: InstallationPermitStatus.PAYMENT_PENDING,
                  permitFeeSnapshot: permitFee,
                },
              },
            }
          : {}),
        quotes: {
          create: {
            version: 1,
            notes: duplicateSource?.quotes[0]?.notes ?? null,
            coverageSnapshot: { create: { data: coverage.snapshot as unknown as Prisma.InputJsonValue } },
            status: InstallationQuoteStatus.DRAFT,
            approvalReason: InstallationQuoteReason.REMEASUREMENT,
            profileId: profile.id,
            profileNameSnapshot: profile.name,
            profileAdjustmentPercent: new Prisma.Decimal(
              profile.adjustmentPercent.toFixed(4),
            ),
            profileMinimumSnapshot: new Prisma.Decimal(
              profile.minimumCharge.toFixed(2),
            ),
            profileRateAdjustmentsSnapshot: profile.rateAdjustments == null
              ? Prisma.DbNull : profile.rateAdjustments as unknown as Prisma.InputJsonValue,
            createdById: user.id,
          },
        },
      },
      include: { quotes: true, measurements: true },
    });

    if (!hasPaymentHistory) {
      const selection = { choice: 'INSTALLATION' as const, quote: Prisma.DbNull,
        revision: randomUUID(), acceptedAt: new Date(), acceptedById: user.id };
      await tx.estimateFulfillment.upsert({ where: { estimateId },
        create: { estimateId, ...selection }, update: selection });
    }

    const quote = job.quotes[0];
    await this.rebuildAutomaticLines(job.id, quote.id, tx);

    for (const selected of dto.selectedServices ?? []) {
      await this.addLineInTransaction(
        quote.id,
        requestedLineForEstimateOwner(selected, estimate.user.role.name),
        InstallationLineOrigin.USER_SELECTED,
        tx,
      );
    }

    // Las líneas automáticas se reconstruyen; los adicionales conservan solo sus entradas.
    for (const line of duplicateSource?.quotes[0]?.lines ?? []) {
      if (line.origin === InstallationLineOrigin.AUTO) continue;
      await this.addLineInTransaction(
        quote.id,
        requestedLineForEstimateOwner(additionalServiceInputFromStoredLine(line), estimate.user.role.name),
        line.origin,
        tx,
      );
    }

    const preliminaryQuote = await this.recalculateQuoteTotals(quote.id, tx);
    const lineCount = await tx.installationQuoteLine.count({
      where: { quoteId: quote.id },
    });
    if (
      lineCount === 0 ||
      new Decimal(preliminaryQuote.total.toString()).lte(0)
    ) {
      throw new BadRequestException(
        'No installation price could be calculated for this estimate. Review the installation-service mappings.',
      );
    }
    if (!noDeposit && depositAmount.gt(preliminaryQuote.total.toString())) {
      throw new BadRequestException(
        'The Installation Deposit cannot exceed the preliminary installation total.',
      );
    }
    if (noDeposit) {
      const current = await this.getJobRecord(job.id, tx);
      if (!current) throw new NotFoundException('Installation job not found.');
      await this.finalizeDealerMeasurements(current, user.id, tx, true);
    }
    return job;
  }

  async requestInstallation(
    estimateId: number,
    dto: RequestInstallationDto,
    user: AuthUser,
  ) {
    // La consulta externa ocurre antes de abrir la transacción de la cotización.
    const coverage = await this.prepareInstallationCoverage(estimateId, dto, user);
    const createdJob = await withAgreementTransaction(
      this.prisma,
      estimateId,
      (tx) => this.createRequestedInstallation(estimateId, dto, user, coverage, tx),
      INSTALLATION_TRANSACTION_OPTIONS,
    );

    await this.logs.log({
      action: 'CREATE',
      entityType: 'InstallationJob',
      entityId: createdJob.id,
      userId: user.id,
      message: `Installation requested for Estimate #${estimateId}.`,
      after: {
        estimateId,
        permitRequested: dto.permitRequested === true,
        depositAmount: createdJob.depositAmountSnapshot.toString(),
      },
    });
    // Adding installation can be a pricing preview, before any customer commitment.
    return this.findJob(createdJob.id, user);
  }

  assertDealerMeasurementsCanBeAccepted(
    job: Prisma.InstallationJobGetPayload<{ include: typeof jobInclude }>,
    user: AuthUser,
  ): void {
    assertEstimateNotCanceled(job.estimate);
    const internalOwner = user.role?.name === 'dealer' &&
      job.estimate.idUser === user.id &&
      job.estimate.user.role.name === 'dealer' &&
      job.estimate.user.dealerMode === DealerMode.INTERNAL;
    if (user.role?.name !== 'admin' && !internalOwner) {
      throw new ForbiddenException(
        'Only administrators or the internal dealer who owns the estimate can waive the deposit.',
      );
    }
    if (job.dealerMeasurementsAcceptedAt) return;
    if (job.estimate.user.role.name !== 'dealer') {
      throw new BadRequestException(
        'This exception is only available for dealer estimates.',
      );
    }
    if (
      job.estimate.payments.some(
        (payment) =>
          payment.status === PaymentStatus.PAID ||
          payment.status === PaymentStatus.REFUNDED ||
          payment.paidAt != null,
      )
    ) {
      throw new ConflictException(
        'Dealer measurements must be accepted before any project payment is made.',
      );
    }
    if (
      isInstallationCanceled(job) ||
      job.status !== InstallationJobStatus.DEPOSIT_PAYMENT_PENDING ||
      job.estimate.status.name !== 'Active' ||
      job.estimate.order ||
      job.quotes[0]?.status !== InstallationQuoteStatus.DRAFT
    ) {
      throw new ConflictException(
        'Dealer measurements can only be accepted while the installation deposit is pending.',
      );
    }
    assertInstallationNotCompleted(job);
    // Las solicitudes preliminares anteriores a la migración deben verificar su obra antes de continuar.
    if (job.installationAddressConfirmedAt === null) {
      throw new BadRequestException('Edit the installation request and confirm its address before continuing.');
    }
    this.assertUnchangedDealerQuote(job);
  }

  private assertUnchangedDealerQuote(
    job: Prisma.InstallationJobGetPayload<{ include: typeof jobInclude }>,
  ) {
    const quote = job.quotes[0];
    if (!quote || quote.status !== InstallationQuoteStatus.DRAFT ||
      quote.needsRecalculation || !quote.lines.length ||
      new Decimal(quote.total.toString()).lte(0)) {
      throw new BadRequestException('A current installation calculation is required before waiving the deposit.');
    }
    if (
      !job.estimate.pieces.length ||
      job.measurements.some((measurement) => measurement.isManual)
    ) {
      throw new BadRequestException(
        'This exception requires installation measurements from the estimate pieces only.',
      );
    }
    const expected = job.estimate.pieces.flatMap((piece) =>
      Array.from({ length: piece.qty }, (_, i) => this.measurementCreateFromPiece(piece, i + 1)),
    );
    // No recalcula tarifas al omitir el paso. Comprueba que el precio guardado
    // corresponde a las mismas piezas y medidas, incluso ante ediciones simultáneas.
    const dimensions = [
      'widthIn', 'heightIn', 'heightLeftIn', 'heightRightIn', 'legHeightIn',
      'sashHeightIn', 'windowHeightIn', 'doorWidthIn', 'doorHeightIn',
      'leftSideliteWidthIn', 'rightSideliteWidthIn', 'leftPanels', 'rightPanels',
      'panelCount', 'lengthIn',
    ] as const;
    const materialKeys = ['idProd', 'idBrand', 'idSyst', 'idConf', 'idFC',
      'idCryst', 'idTint', 'idCoat', 'idPrivacy'] as const;
    const numeric = (value: unknown) => value == null ? null : new Decimal(String(value)).toString();
    const heights = (value: unknown) => JSON.stringify(Array.isArray(value) ? value.map(numeric) : null);
    const matches = expected.length === job.measurements.length && expected.every((data) => {
      const saved = job.measurements.find((m) => m.pieceId === data.pieceId && m.unitIndex === data.unitIndex);
      if (!saved) return false;
      const source = saved.sourceSnapshot as Prisma.JsonObject | null;
      const current = data.sourceSnapshot as Prisma.InputJsonObject;
      return materialKeys.every((key) => (source?.[key] ?? null) === (current[key] ?? null)) &&
        dimensions.every((key) => numeric(saved[key]) === numeric(data[key])) &&
        heights(saved.horizontalHeights) === heights(data.horizontalHeights);
    });
    if (!matches) {
      throw new ConflictException('The estimate changed. Refresh its installation calculation before waiving the deposit.');
    }
  }

  private async finalizeDealerMeasurements(
    job: Prisma.InstallationJobGetPayload<{ include: typeof jobInclude }>,
    actorId: number,
    tx: PrismaTransactionClient,
    fromProfile = false,
  ) {
    this.assertUnchangedDealerQuote(job);
    const acceptedAt = new Date();
    await tx.installationMeasurement.updateMany({
      where: { jobId: job.id },
      data: {
        status: InstallationMeasurementStatus.COMPLETED,
        measuredById: null,
        measuredAt: null,
      },
    });
    // APPROVED indica que el precio ya está listo. No se crea una aprobación
    // atribuida al admin o al cliente, ni una revisión de materiales inexistente.
    await tx.installationQuote.update({
      where: { id: job.quotes[0].id },
      data: {
        status: InstallationQuoteStatus.APPROVED,
        approvalReason: InstallationQuoteReason.DEALER_MEASUREMENTS,
        approvedAt: acceptedAt,
      },
    });
    await tx.payment.updateMany({
      where: {
        idEst: job.estimateId,
        type: PaymentType.INSTALLATION_DEPOSIT,
        status: PaymentStatus.PENDING,
        stripeSessionId: null,
      },
      data: { status: PaymentStatus.CANCELED },
    });
    await tx.installationJob.update({
      where: { id: job.id },
      data: {
        status: resolveApprovedPreOrderStage(job.permit, Boolean(job.estimate.paymentPlanSnapshot)),
        dealerMeasurementsAcceptedAt: acceptedAt,
        dealerMeasurementsAcceptedById: fromProfile ? null : actorId,
      },
    });
    await tx.eventLog.create({
      data: {
        action: 'UPDATE', entityType: 'InstallationJob', entityId: job.id, userId: actorId,
        message: fromProfile
          ? 'No installation deposit: dealer profile exemption applied. Current measurements and price retained; remeasurement and quote approvals skipped.'
          : 'Installation deposit waived. Current dealer measurements and price retained; remeasurement and quote approvals skipped.',
      },
    });
  }

  async acceptDealerMeasurements(jobId: number, user: AuthUser) {
    const changed = await this.withAgreementJobTransaction(
      jobId,
      async (tx) => {
        const job = await this.getJobRecord(jobId, tx);
        if (!job) throw new NotFoundException('Installation job not found.');
        this.assertDealerMeasurementsCanBeAccepted(job, user);
        if (job.dealerMeasurementsAcceptedAt) return false;

        // El checkout se cierra en PaymentsService. Se vuelve a comprobar bajo
        // el mismo bloqueo de Estimate que utiliza la creación de pagos.
        if (job.estimate.payments.some((payment) => payment.stripeSessionId)) {
          throw new ConflictException(
            'A checkout was opened while accepting the measurements. Try again after closing it.',
          );
        }
        await this.finalizeDealerMeasurements(job, user.id, tx);
        return true;
      },
    );
    const result = await this.findJob(jobId, user);
    if (changed) {
      await this.notifyInstallationOwner({
        ownerId: result.estimate.idUser,
        actorId: user.id,
        jobId,
        message: `Installation for Estimate #${result.estimate.number} is ready to continue with the current measurements and price. No installation deposit, remeasurement or quote approval is required.`,
        actionLabel: 'Open estimate',
        actionUrl: `/estimates/${result.estimateId}/edit`,
        dedupeKey: `installation:${jobId}:dealer-measurements-accepted`,
      });
    }
    return result;
  }

  async updateInstallationRequest(
    jobId: number,
    dto: UpdateInstallationRequestDto,
    user: AuthUser,
  ) {
    const currentJob = await this.findJob(jobId, user);
    assertInstallationNotCompleted(currentJob);
    if (isInstallationRequestLocked(currentJob.estimate.payments ?? []) || currentJob.estimate.order) {
      throw new BadRequestException('Installation details can only be changed before payment starts.');
    }
    if (dto.installationAddressConfirmed !== true) throw new BadRequestException('Confirm the installation address.');
    const previousAddress = installationAddress(currentJob.installationAddress);
    const address = installationAddress({
      ...dto.installationAddress,
      ...(dto.installationAddress?.addressLine2 === undefined && previousAddress?.addressLine2 !== undefined
        ? { addressLine2: previousAddress.addressLine2 } : {}),
    });
    const sameAddress = address && previousAddress && ['street', 'city', 'state', 'postalCode'].every(
      key => address[key].toUpperCase() === previousAddress[key].toUpperCase(),
    ) && address.confirmedLocation?.lat === previousAddress.confirmedLocation?.lat
      && address.confirmedLocation?.lng === previousAddress.confirmedLocation?.lng;
    const savedCoverage = sameAddress && currentJob.quotes[0]
      ? await this.prisma.installationQuoteCoverageSnapshot.findUnique({ where: { quoteId: currentJob.quotes[0].id } })
      : null;
    // Los servicios pueden cambiar sin sustituir la tarifa ya acordada para la misma obra.
    const coverage = savedCoverage
      ? { address: address!, snapshot: {
          ...savedCoverage.data as unknown as CoverageSnapshot,
          ...(address!.addressLine2 !== undefined ? { destination: { ...(savedCoverage.data as unknown as CoverageSnapshot).destination, addressLine2: address!.addressLine2 } } : {}),
        } }
      : await this.prepareInstallationCoverage(currentJob.estimateId, { ...dto, installationAddress: address ?? dto.installationAddress }, user);
    const beforeSelectedServiceIds =
      currentJob.quotes[0]?.lines
        .filter((line) => line.origin === InstallationLineOrigin.USER_SELECTED)
        .map((line) => line.serviceId) ?? [];

    await this.withAgreementJobTransaction(jobId, async (tx) => {
      if (!savedCoverage) await this.coverage.assertCurrent(coverage.snapshot, tx);
      const job = await tx.installationJob.findUnique({
        where: { id: jobId },
        include: {
          estimate: {
            include: {
              status: true,
              order: { select: installationOrderSelect },
              payments: { select: estimatePaymentLockSelect },
              user: { include: { role: true } },
            },
          },
          permit: true,
          payments: {
            where: {
              type: PaymentType.INSTALLATION_DEPOSIT,
              OR: [
                {
                  status: {
                    in: [PaymentStatus.PAID, PaymentStatus.REFUNDED],
                  },
                },
                { paidAt: { not: null } },
              ],
            },
          },
          quotes: {
            orderBy: { version: 'desc' },
            take: 1,
            include: { lines: true },
          },
        },
      });

      if (!job) {
        throw new NotFoundException(`Installation job #${jobId} not found.`);
      }
      await this.assertAccess(job, user);
      assertInstallationNotCanceled(job);
      assertInstallationNotCompleted(job);
      const editableWaiver = canEditUnpaidWaivedInstallation(job);
      if (
        (!editableWaiver && job.status !== InstallationJobStatus.DEPOSIT_PAYMENT_PENDING) ||
        isInstallationRequestLocked(job.estimate.payments)
      ) {
        throw new BadRequestException(
          'Installation details can only be changed before payment starts.',
        );
      }
      if (job.estimate.status.name !== 'Active' || job.estimate.order) {
        throw new BadRequestException(
          'Installation details cannot be changed after the estimate is ordered or closed.',
        );
      }

      if (savedCoverage && (job.quotes[0]?.id !== currentJob.quotes[0]?.id ||
        JSON.stringify(installationAddress(job.installationAddress)) !== JSON.stringify(previousAddress))) {
        throw new ConflictException('Installation details changed. Reload the estimate before trying again.');
      }
      const quote = job.quotes[0];
      if (!quote || (!editableWaiver && quote.status !== InstallationQuoteStatus.DRAFT)) {
        throw new BadRequestException(
          'Only the preliminary installation quote can be changed.',
        );
      }
      if (!dto.permitRequested) assertPermitRemovalAllowed(user, job.permit);

      await tx.installationQuoteCoverageSnapshot.upsert({
        where: { quoteId: quote.id },
        create: { quoteId: quote.id, data: coverage.snapshot as unknown as Prisma.InputJsonValue },
        update: { data: coverage.snapshot as unknown as Prisma.InputJsonValue },
      });
      await tx.installationJob.update({
        where: { id: jobId },
        data: { installationAddress: coverage.address, installationAddressConfirmedAt: new Date() },
      });

      if (editableWaiver) {
        await tx.installationQuote.update({
          where: { id: quote.id }, data: { status: InstallationQuoteStatus.DRAFT },
        });
      }

      // Una dirección nueva adopta la cobertura nueva. Las líneas antiguas sin
      // duración deben recalcularse antes de aplicar su cargo diario.
      if (!savedCoverage && coverage.snapshot.schema === 2 && quote.lines.some(
        (line) => line.origin === InstallationLineOrigin.AUTO && line.timeSnapshot == null,
      )) {
        await this.rebuildAutomaticLines(jobId, quote.id, tx);
      }

      if (dto.permitRequested && !job.permit) {
        await tx.installationPermit.create({
          data: {
            jobId,
            status: InstallationPermitStatus.PAYMENT_PENDING,
            permitFeeSnapshot: await this.configuredPermitFee(tx),
          },
        });
      } else if (!dto.permitRequested && job.permit) {
        await tx.installationPermit.delete({ where: { jobId } });
      }

      await tx.installationQuoteLine.deleteMany({
        where: {
          quoteId: quote.id,
          origin: InstallationLineOrigin.USER_SELECTED,
        },
      });
      for (const selected of dto.selectedServices ?? []) {
        await this.addLineInTransaction(
          quote.id,
          requestedLineForEstimateOwner(selected, job.estimate.user.role.name),
          InstallationLineOrigin.USER_SELECTED,
          tx,
        );
      }

      const recalculatedQuote = await this.recalculateQuoteTotals(quote.id, tx);
      const lineCount = await tx.installationQuoteLine.count({
        where: { quoteId: quote.id },
      });
      if (
        lineCount === 0 ||
        new Decimal(recalculatedQuote.total.toString()).lte(0)
      ) {
        throw new BadRequestException(
          'No installation price could be calculated for this estimate. Review the installation-service mappings.',
        );
      }
      if (
        !editableWaiver && new Decimal(job.depositAmountSnapshot.toString()).gt(
          recalculatedQuote.total.toString(),
        )
      ) {
        throw new BadRequestException(
          'The Installation Deposit cannot exceed the preliminary installation total.',
        );
      }

      if (editableWaiver) {
        await tx.installationQuote.update({
          where: { id: quote.id }, data: { status: InstallationQuoteStatus.APPROVED },
        });
      }
      await tx.installationJob.update({
        where: { id: jobId },
        data: { status: editableWaiver
          ? resolveApprovedPreOrderStage(await tx.installationPermit.findUnique({ where: { jobId } }), Boolean(currentJob.estimate.paymentPlanSnapshot))
          : InstallationJobStatus.DEPOSIT_PAYMENT_PENDING },
      });
    });

    await this.logs.log({
      action: 'UPDATE',
      entityType: 'InstallationJob',
      entityId: jobId,
      userId: user.id,
      message: `Installation request updated for Estimate #${currentJob.estimate.number}.`,
      before: {
        permitRequested: Boolean(currentJob.permit),
        selectedServiceIds: beforeSelectedServiceIds,
      },
      after: {
        permitRequested: dto.permitRequested,
        selectedServiceIds: (dto.selectedServices ?? []).map(
          (service) => service.serviceId,
        ),
      },
    });

    return this.findJob(jobId, user);
  }

  async cancelInstallation(
    jobId: number,
    dto: CancelInstallationDto,
    user: AuthUser,
  ) {
    const job = await this.findJob(jobId, user);
    if (isInstallationCanceled(job)) return job;
    const { started, activeCheckout, orderWithPlan, deposit, installationPaid } = installationCancellationState(job);
    if (started) {
      throw new BadRequestException(
        'An installation in progress or completed cannot be canceled.',
      );
    }

    if (activeCheckout) {
      throw new BadRequestException(
        `Cancel the active ${activeCheckout.type.toLowerCase()} checkout before canceling installation.`,
      );
    }

    if (orderWithPlan) {
      throw new BadRequestException('Installation cannot be canceled because it is part of the payment plan for an existing order.');
    }

    if (!deposit) {
      if (!isPrivileged(user) && job.estimate.idUser !== user.id) {
        throw new NotFoundException('Installation job not found.');
      }
      await this.withAgreementJobTransaction(jobId, async (tx) => {
        // Serializa la eliminación con los descuentos y los nuevos pagos.
        await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${job.estimateId} FOR UPDATE`;
        const current = await tx.installationJob.findUnique({
          where: { id: jobId },
          include: {
            payments: true,
            permit: { select: { status: true, submittedAt: true, approvedAt: true } },
            estimate: { include: {
              status: true, order: { select: cancellationOrderSelect },
              payments: { select: { ...estimatePaymentLockSelect, stripePaymentIntentId: true, sequence: true, deliveryId: true } },
            } },
            quotes: { orderBy: { version: 'desc' }, take: 1 },
          },
        });
        if (current) assertInstallationNotCompleted(current);
        if (!current || current.status !== job.status || current.status === InstallationJobStatus.IN_PROGRESS || current.payments.some(
          (payment) =>
            (payment.status === PaymentStatus.PENDING && Boolean(payment.stripeSessionId)) ||
            (payment.type === PaymentType.INSTALLATION_DEPOSIT || payment.type === PaymentType.INSTALLATION) &&
              (payment.status === PaymentStatus.PAID || payment.status === PaymentStatus.REFUNDED),
        )) {
          throw new BadRequestException('Installation or its payments changed. Reload the estimate before canceling installation.');
        }
        if (current.dealerMeasurementsAcceptedAt && !canEditUnpaidWaivedInstallation(current)) {
          throw new BadRequestException('Installation can only be removed before payment starts and before later revisions.');
        }
        if (current.status === InstallationJobStatus.DEPOSIT_PAYMENT_PENDING &&
          isInstallationRequestLocked(current.estimate.payments)) {
          throw new BadRequestException('Installation can only be removed before payment starts.');
        }
        assertPermitRemovalAllowed(user, current.permit);
        // Removing an unpaid draft must never bypass the decision about an existing delivery.
        if (dto.installationDeliveryCancellation || (current.estimate.order && current.estimate.paymentPlanSnapshot) ||
            installationDeliveryChange(current.estimate.order, current.estimate.payments).action !== 'keep') {
          throw deliveryCancellationChanged();
        }
        const estimate = await tx.estimate.findUnique({
          where: { id: job.estimateId },
          select: { manualDiscount: true, fulfillment: { select: { choice: true, orderId: true } } },
        });
        const discount = estimateDiscountConfig(estimate?.manualDiscount);
        await tx.installationJob.delete({ where: { id: jobId } });
        if (estimate?.fulfillment?.choice === 'INSTALLATION' && !estimate.fulfillment.orderId) {
          await tx.estimateFulfillment.delete({ where: { estimateId: job.estimateId } });
        }
        if (discount && !discount.lockedAt && (discount.scope === 'INSTALLATION' ||
            (discount.scope === 'MULTIPLE' && discount.installation))) {
          await tx.estimate.update({
            where: { id: job.estimateId },
            data: { manualDiscount: withoutInstallationDiscount(discount) ?? Prisma.DbNull },
          });
          await tx.eventLog.create({ data: {
            action: 'UPDATE', entityType: 'Estimate', entityId: job.estimateId, userId: user.id,
            message: 'Additional installation discount removed with the unpaid installation request.',
          } });
        }
      });
      await this.logs.log({
        action: 'DELETE',
        entityType: 'InstallationJob',
        entityId: jobId,
        userId: user.id,
        message: `Installation request removed from Estimate #${job.estimate.number} before payment.`,
        before: { estimateId: job.estimateId, status: job.status },
      });
      return null;
    }

    if (!isPrivileged(user)) {
      throw new BadRequestException(
        'After the non-refundable deposit is paid, only company staff can cancel installation.',
      );
    }
    if (installationPaid) {
      throw new BadRequestException(
        'Installation cannot be canceled after its balance has been paid.',
      );
    }

    const { previousPlan, delivery } = await this.withAgreementJobTransaction(jobId, async (tx) => {
      // Same lock order as delivery selection and scheduling: estimate first, then order.
      if (job.estimate.order) {
        await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${job.estimate.order.id} FOR UPDATE`;
      }
      const current = await tx.installationJob.findUnique({
        where: { id: jobId },
        select: {
          status: true, canceledAt: true, completedAt: true, estimateId: true,
          payments: { select: { type: true, status: true, receipts: { select: { stripeChargeId: true } } } },
          estimate: { select: {
            idUser: true, order: { select: cancellationOrderSelect }, paymentPlanSnapshot: true,
            payments: { select: {
              status: true, stripeSessionId: true, stripePaymentIntentId: true,
              type: true, sequence: true, deliveryId: true,
            } },
          } },
        },
      });
      if (current) assertInstallationNotCompleted(current);
      const state = current && installationCancellationState(current);
      if (!current || current.estimateId !== job.estimateId || current.status !== job.status || isInstallationCanceled(current) ||
          !state?.deposit || state.started || state.orderWithPlan || state.installationPaid) {
        throw new BadRequestException('Installation or its payments changed. Reload the estimate before canceling installation.');
      }
      if (current.estimate.order?.id !== job.estimate.order?.id) throw deliveryCancellationChanged();
      if (current.estimate.order) await this.assertAccess(current, user);
      if (state.openCheckout) {
        throw new BadRequestException('Cancel the open checkout before canceling installation.');
      }
      if (current.estimate.paymentPlanSnapshot) await assertNoPendingMaterialRevision(tx, job.estimateId);
      const canceledAt = new Date();
      const delivery = await cancelInstallationDelivery(
        tx, current.estimate.order, current.estimate.payments, dto.installationDeliveryCancellation, canceledAt,
      );
      if (delivery) {
        await this.logs.log({
          action: 'UPDATE', entityType: 'Order', entityId: delivery.orderId, userId: user.id,
          message: `Delivery with installation removed when Installation #${jobId} was canceled.`,
          before: {
            fulfillmentMethod: OrderFulfillmentMethod.INSTALLATION_DELIVERY,
            ...(delivery.charge && { deliveryId: delivery.charge.deliveryId, amount: delivery.charge.amount, deliveryStatus: DeliveryStatus.PAYMENT_DUE }),
          },
          after: {
            fulfillmentMethod: OrderFulfillmentMethod.UNDECIDED,
            ...(delivery.charge && { deliveryId: delivery.charge.deliveryId, deliveryStatus: DeliveryStatus.CANCELED }),
          },
        }, tx);
      }
      // Cerrar solo propuestas sin aplicar. Las decisiones previas y las revisiones
      // de material independientes conservan su historial y su estado.
      await tx.installationQuote.updateMany({
        where: { jobId, status: { in: ['DRAFT', 'PENDING_ADMIN_APPROVAL', 'PENDING_CUSTOMER_APPROVAL'] } },
        data: { status: InstallationQuoteStatus.SUPERSEDED },
      });
      await tx.estimateRevision.updateMany({
        where: { installationJobId: jobId, status: { in: ['DRAFT', 'PENDING_ADMIN_APPROVAL', 'PENDING_CUSTOMER_APPROVAL'] } },
        data: { status: EstimateRevisionStatus.SUPERSEDED },
      });
      await tx.installationAppointment.updateMany({
        where: {
          jobId,
          status: {
            in: [
              InstallationAppointmentStatus.PROPOSED,
              InstallationAppointmentStatus.ACCEPTED,
              InstallationAppointmentStatus.RESCHEDULE_REQUESTED,
            ],
          },
        },
        data: { status: InstallationAppointmentStatus.CANCELED },
      });
      await tx.installationJob.update({
        where: { id: jobId },
        data: {
          status: InstallationJobStatus.CANCELED,
          canceledAt,
          cancellationReason: dto.reason?.trim() || null,
        },
      });
      if (!current.estimate.order && state.deposit.receipts?.some(r => r.stripeChargeId)) {
        await refreshMaterialProcessingCost(tx, job.estimateId);
        await reconcileCompanyProfit(tx, job.estimateId);
      }
      return { previousPlan: current.estimate.paymentPlanSnapshot, delivery };
    }, { installmentNotices: { notifications: this.notifications } });

    await this.logs.log({
      action: 'UPDATE',
      entityType: 'InstallationJob',
      entityId: jobId,
      userId: user.id,
      message: `Installation canceled for Estimate #${job.estimate.number}; the paid deposit remains non-refundable.`,
      before: { status: job.status, ...(previousPlan && { paymentPlanSnapshot: previousPlan }) },
      after: {
        status: InstallationJobStatus.CANCELED,
        cancellationReason: dto.reason?.trim() || null,
      },
    });
    const result = await this.findJob(jobId, user);
    const chargeNotice = delivery?.charge ? ` The unpaid $${delivery.charge.amount} delivery charge was canceled.` : '';
    const selectionNotice = delivery ? ' Choose pickup or delivery.' : '';
    await this.notifyInstallationOwner({
      ownerId: result.estimate.idUser,
      actorId: user.id,
      jobId,
      message: `Installation was canceled for Estimate #${result.estimate.number}.${chargeNotice}${selectionNotice}`,
      actionLabel: 'View project',
      dedupeKey: `installation:${jobId}:canceled:owner`,
      actionUrl: result.estimate.order
        ? `/orders/${result.estimate.order.id}`
        : `/estimates/${result.estimateId}`,
    });
    return result;
  }

  private async assertRemeasurementCanBeRecorded(
    jobId: number,
    tx: PrismaTransactionClient,
  ) {
    await this.assertQuoteWritable(jobId, tx);
    const job = await tx.installationJob.findUnique({
      where: { id: jobId },
      select: {
        depositAmountSnapshot: true,
        dealerMeasurementsAcceptedAt: true,
        payments: {
          where: {
            type: PaymentType.INSTALLATION_DEPOSIT,
            status: PaymentStatus.PAID,
          },
          select: { id: true },
          take: 1,
        },
        appointments: {
          where: {
            type: InstallationAppointmentType.REMEASUREMENT,
            status: {
              in: [
                InstallationAppointmentStatus.ACCEPTED,
                InstallationAppointmentStatus.COMPLETED,
              ],
            },
          },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!job) throw new NotFoundException('Installation job not found.');

    // Las autorizaciones del administrador y los casos anteriores al depósito
    // continúan sin exigir una visita de remedición.
    if (job.dealerMeasurementsAcceptedAt || new Decimal(job.depositAmountSnapshot.toString()).eq(0)) return;
    if (job.payments.length === 0) {
      throw new BadRequestException(
        'The non-refundable installation deposit must be paid before remeasurement.',
      );
    }
    if (job.appointments.length === 0) {
      throw new BadRequestException(
        'The customer must accept the remeasurement schedule before measurements are recorded.',
      );
    }
  }

  private async updateRemeasurementProgress(
    jobId: number,
    tx: PrismaTransactionClient,
  ) {
    const job = await this.getJobRecord(jobId, tx);
    if (!job) throw new NotFoundException('Installation job not found.');
    const pendingMeasurements = job.measurements.filter((measurement) =>
      measurement.status === InstallationMeasurementStatus.PENDING).length;
    if (pendingMeasurements === 0) {
      await tx.installationAppointment.updateMany({
        where: {
          jobId,
          type: InstallationAppointmentType.REMEASUREMENT,
          status: InstallationAppointmentStatus.ACCEPTED,
        },
        data: { status: InstallationAppointmentStatus.COMPLETED },
      });
    }
    await tx.installationJob.update({
      where: { id: jobId },
      data: {
        status:
          pendingMeasurements === 0
            ? InstallationJobStatus.QUOTE_DRAFT
            : InstallationJobStatus.MEASUREMENT_PENDING,
      },
    });
    return pendingMeasurements === 0;
  }

  private async additionDraftContext(
    jobId: number, user: AuthUser, tx: PrismaTransactionClient, quoteId?: number,
  ) {
    if (!isPrivileged(user)) throw new ForbiddenException('Only company staff can add pieces during remeasurement.');
    const job = await this.getJobRecord(jobId, tx);
    if (!job) throw new NotFoundException('Installation job not found.');
    await this.assertAccess(job, user);
    assertInstallationNotCanceled(job);
    assertInstallationNotCompleted(job);
    if (job.estimate.order) throw new ConflictException('Use Revise order after an order has been created.');
    const quote = job.quotes[0];
    if (!quote || (quoteId != null && quote.id !== quoteId))
      throw new ConflictException('The installation revision changed. Refresh it before saving.');
    if ([InstallationQuoteStatus.PENDING_ADMIN_APPROVAL, InstallationQuoteStatus.PENDING_CUSTOMER_APPROVAL].includes(quote.status as never))
      throw new ConflictException('The revision has already been submitted. It must be returned for changes before editing.');
    assertNoOpenMaterialCheckout(job.estimate);
    await this.assertRemeasurementCanBeRecorded(jobId, tx);
    return job;
  }

  private additionItem(job: InstallationReviewJob & { measurementRevisionId?: number | null }, measurementId: number) {
    const revision = job.revisions.find((row) => job.measurementRevisionId !== undefined
      ? row.id === job.measurementRevisionId : row.quoteId === job.quotes[0]?.id);
    const item = revision?.items.find((row) => row.measurementId === measurementId &&
      row.action === EstimateRevisionItemAction.ADD && row.originalPieceId == null);
    const measurement = job.measurements.find((row) => row.id === measurementId && !row.isManual && row.pieceId == null);
    if (!item?.proposedPieceInput || !item.calculatedSnapshot || !measurement)
      throw new NotFoundException('The pending added piece was not found in this revision.');
    return item;
  }

  private async findDraftAddition(jobId: number, measurementId: number, user: AuthUser, tx: PrismaTransactionClient) {
    const job = await this.additionDraftContext(jobId, user, tx);
    this.additionItem(job, measurementId);
    const quote = await this.ensureDraftQuote(jobId, user.id, tx);
    const revision = await this.ensureDraftRevision(jobId, quote, user.id, tx);
    const item = revision.items.find((row) => row.measurementId === measurementId && row.action === EstimateRevisionItemAction.ADD);
    if (!item) throw new NotFoundException('The pending added piece was not found.');
    return { job, quote, revision, item };
  }

  private additionPieceInput(calculated: CalculatedPieceCombined): CreatePieceDto {
    const keys: (keyof CreatePieceDto)[] = ['mark', 'idProd', 'idBrand', 'idSyst', 'idConf', 'idFC', 'idDesign', 'idDesignColor', 'frameColorBeforeDesignId', 'idDoorDesign',
      'width', 'height', 'heightLeft', 'heightRight', 'legHeight', 'sashHeight', 'windowHeight',
      'doorWidth', 'doorHeight', 'leftSideliteWidth', 'rightSideliteWidth', 'leftPanels', 'rightPanels',
      'panelCount', 'horizontalHeights', 'idCryst', 'idTint', 'idCoat', 'idPrivacy', 'screen', 'highBottom',
      'idActiveOption', 'idPreparationOption', 'idSillOption', 'idReinforcementOption', 'muntin', 'qty', 'dealerMarkup'];
    return Object.fromEntries(keys.map((key) => [key, calculated[key]])) as unknown as CreatePieceDto;
  }

  private async calculateAddition(
    job: Prisma.InstallationJobGetPayload<{ include: typeof jobInclude }>,
    dto: CreatePieceDto, tx: PrismaTransactionClient,
    existing?: Prisma.EstimateRevisionItemGetPayload<{}>,
  ) {
    if (!Number.isSafeInteger(dto.qty) || dto.qty < 1 || dto.qty > 200)
      throw new BadRequestException('Quantity must be between 1 and 200 units.');
    if (existing && dto.qty !== 1)
      throw new BadRequestException('Edit one added unit at a time. Use Add Piece for more units.');
    const input: CreatePieceDto = { ...dto, mark: dto.mark.trim(),
      dealerMarkup: job.estimate.user.role.name === 'dealer' ? Number(dto.dealerMarkup ?? 0) : 0 };
    const product = await tx.product.findUnique({ where: { id: input.idProd }, select: { kind: true, allowMuntin: true } });
    if (!product) throw new NotFoundException('Product not found.');
    if (product.allowMuntin === false) input.muntin = null;
    const previousInput = existing?.proposedPieceInput as unknown as CreatePieceDto | undefined;
    const previous = existing?.calculatedSnapshot as RevisionPiecePricingSnapshot | undefined;
    if (previousInput && previous) withStoredPieceDesign(input, { ...previousInput, designSnapshot: previous.designSnapshot, doorDesignSnapshot: previous.doorDesignSnapshot });
    const design = await resolvePieceDesign(tx, input);
    if (design.idFC !== undefined) input.idFC = design.idFC;
    const cache = this.pieceCalculator.createCalculationCache();
    cache.networkSnapshot = networkSnapshot(job.estimate);
    // Una adición nueva usa promociones elegibles actuales; la unidad ya propuesta
    // conserva su promoción al corregirla, aunque otra pieza tenga una distinta.
    cache.promotions = previous ? savedPromotions({ promotionLockedAt: new Date(),
      promotionContext: previous.promotionSnapshot ? [previous.promotionSnapshot] : [] })
      : await this.promotions.eligible(job.estimate.idUser, tx);
    const markup = new Decimal(previous?.markup ?? job.estimate.ownerMarkupSnapshot.toString());
    let calculated: CalculatedPieceCombined;
    if (previous && previousInput && createEstimateRevisionPieceFingerprint(previousInput) === createEstimateRevisionPieceFingerprint(input)) {
      // Confirmar las mismas medidas no cambia el precio ya mostrado.
      const price = new Decimal(previous.price), customerPrice = new Decimal(previous.customerPrice);
      calculated = { ...input, ...design, doorDesignSnapshot: previous.doorDesignSnapshot ?? null, networkPricing: previous.networkPricing, rate: new Decimal(previous.rate), price, customerPrice, markup,
        regularPrice: new Decimal(previous.regularPrice ?? previous.price),
        regularCustomerPrice: new Decimal(previous.regularCustomerPrice ?? previous.customerPrice),
        promotionSnapshot: previous.promotionSnapshot as CalculatedPieceCombined['promotionSnapshot'],
        netProfit: new Decimal(previous.netProfit), dealerMarkupDecimal: new Decimal(previous.dealerMarkupDecimal),
        subtotal: price.mul(input.qty), customerSubtotal: customerPrice.mul(input.qty),
        netProfitD: customerPrice.sub(price).mul(input.qty), dpPosPsf: new Decimal(previous.dpPosPsf),
        dpNegPsf: new Decimal(previous.dpNegPsf), highBottom: Boolean(input.highBottom),
        highBottomPercent: previous.highBottomPercent == null ? null : new Decimal(previous.highBottomPercent) };
    } else {
      calculated = await this.pieceCalculator.calculatePieceMetrics(input, markup, tx, cache);
    }
    const pricing = await this.calculatedRevisionSnapshot(calculated, tx,
      previousInput && previous?.energy ? { ...previousInput, ...previous.energy } : undefined);
    // Se guardan solo especificaciones normalizadas, nunca los precios enviados por el navegador.
    const normalized = this.additionPieceInput(calculated);
    return { input: normalized, pricing, calculated, productKind: product.kind };
  }

  private additionMeasurementData(input: CreatePieceDto, pricing: RevisionPiecePricingSnapshot, productKind: ProductKind, unitIndex: number, quantity: number) {
    const piece = { ...input, ...pricing, id: null, qty: quantity, prod: { kind: productKind, name: pricing.display.productName },
      bran: { name: pricing.display.brandName }, syst: { name: pricing.display.systemName },
      conf: { conf: pricing.display.configName }, cryst: { glass: pricing.display.crystalName } };
    const data = this.measurementCreateFromPiece(piece, unitIndex);
    // En edición también hay que borrar las medidas que la nueva configuración ya no usa.
    for (const field of ['widthIn', 'heightIn', 'heightLeftIn', 'heightRightIn', 'legHeightIn',
      'sashHeightIn', 'windowHeightIn', 'doorWidthIn', 'doorHeightIn', 'leftSideliteWidthIn',
      'rightSideliteWidthIn', 'leftPanels', 'rightPanels', 'panelCount', 'lengthIn']) data[field] ??= null;
    return { ...data, pieceId: null,
      sourceSnapshot: this.jsonValue({ ...(this.sourceSnapshot(piece) as object), pendingMaterialAddition: true }) };
  }

  async calculateAddedPiece(jobId: number, dto: InstallationRevisionPieceDto, user: AuthUser) {
    if (!isPrivileged(user)) throw new ForbiddenException('Only company staff can add pieces during remeasurement.');
    // Calculate no crea una revisión, una medición ni una Piece.
    return this.prisma.$transaction(async tx => {
      const job = await this.additionDraftContext(jobId, user, tx, dto.quoteId);
      const existing = dto.measurementId ? this.additionItem(job, dto.measurementId) : undefined;
      const { calculated } = await this.calculateAddition(job, dto.piece, tx, existing);
      return { ...calculated, dealerMarkup: calculated.dealerMarkupDecimal };
    }, { maxWait: 15000, timeout: 90000 });
  }

  async saveAddedPiece(jobId: number, dto: InstallationRevisionPieceDto, user: AuthUser) {
    if (!isPrivileged(user)) throw new ForbiddenException('Only company staff can add pieces during remeasurement.');
    await this.findJob(jobId, user);
    await this.withAgreementJobTransaction(jobId, async tx => {
      const job = await this.additionDraftContext(jobId, user, tx, dto.quoteId);
      const previousItem = dto.measurementId ? this.additionItem(job, dto.measurementId) : undefined;
      const { input, pricing, productKind } = await this.calculateAddition(job, dto.piece, tx, previousItem);
      const quote = await this.ensureDraftQuote(jobId, user.id, tx);
      const revision = await this.ensureDraftRevision(jobId, quote, user.id, tx);
      const quantity = input.qty;
      const unitInput = { ...input, qty: 1 };
      const unitPricing = { ...pricing, subtotal: pricing.price, customerSubtotal: pricing.customerPrice,
        netProfitD: new Decimal(pricing.customerPrice).sub(pricing.price).toFixed(2) };
      if (previousItem) {
        const item = revision.items.find((row) => row.measurementId === previousItem.measurementId && row.action === EstimateRevisionItemAction.ADD);
        if (!item) throw new ConflictException('The added unit changed. Refresh the revision.');
        const currentMeasurement = job.measurements.find((row) => row.id === item.measurementId)!;
        const data = this.additionMeasurementData(unitInput, unitPricing, productKind, item.sourceUnitIndex, 1);
        const dimensionsChanged = didInstallationMeasurementPricingInputChange(currentMeasurement, data);
        const configChanged = ['idProd', 'idSyst', 'idConf'].some((field) =>
          Number((item.proposedPieceInput as Prisma.JsonObject)[field]) !== Number(unitInput[field]));
        await tx.installationMeasurement.update({ where: { id: item.measurementId }, data: {
          ...data,
          ...(!dimensionsChanged && !configChanged ? { status: currentMeasurement.status } : { measuredAt: null, measuredById: null }),
        } });
        await tx.estimateRevisionItem.update({ where: { id: item.id }, data: {
          proposedPieceInput: this.jsonValue(unitInput), calculatedSnapshot: this.jsonValue(unitPricing),
        } });
      } else {
        const additionGroupKey = randomUUID();
        for (let index = 0; index < quantity; index += 1) {
          const measurement = await tx.installationMeasurement.create({ data: {
            jobId, ...this.additionMeasurementData(unitInput, unitPricing, productKind, index + 1, quantity),
          } });
          await tx.estimateRevisionItem.create({ data: {
            revisionId: revision.id, measurementId: measurement.id, originalPieceId: null,
            sourceUnitIndex: index + 1, action: EstimateRevisionItemAction.ADD,
            reason: EstimateRevisionChangeReason.CUSTOMER_REQUEST,
            originalSnapshot: { additionGroupKey, requestedQuantity: quantity },
            proposedPieceInput: this.jsonValue(unitInput), calculatedSnapshot: this.jsonValue(unitPricing),
          } });
        }
      }
      await this.recomputeRevisionTotals(revision.id, tx);
      // Solo se regeneran los servicios automáticos de las unidades añadidas/cambiadas.
      const addedIds = (await tx.estimateRevisionItem.findMany({ where: {
        revisionId: revision.id, action: EstimateRevisionItemAction.ADD,
      }, select: { measurementId: true } })).map((item) => item.measurementId);
      await this.rebuildAutomaticLines(jobId, quote.id, tx, addedIds);
      await this.recalculateQuoteTotals(quote.id, tx, quote.serviceMinimumsSnapshot);
      await this.updateRemeasurementProgress(jobId, tx);
      await tx.eventLog.create({ data: { action: 'UPDATE', entityType: 'EstimateRevision', entityId: revision.id, userId: user.id,
        message: `${previousItem ? 'Updated' : 'Added'} ${quantity} proposed material unit(s) in remeasurement revision v${revision.version}. Original pieces and payments unchanged.` } });
    }, { maxWait: 15000, timeout: 90000 });
    return this.findJob(jobId, user);
  }

  private async refreshAddedPieceMeasurement(
    context: Awaited<ReturnType<InstallationWorkflowService['findDraftAddition']>>,
    measurement: Prisma.InstallationMeasurementGetPayload<{}>, tx: PrismaTransactionClient,
  ) {
    const stored = context.item.proposedPieceInput as unknown as CreatePieceDto;
    const product = await tx.product.findUnique({ where: { id: stored.idProd }, select: { kind: true } });
    if (!product) throw new NotFoundException('Product not found.');
    const input = { ...stored, qty: 1 };
    const dimensions = ['width', 'height', 'heightLeft', 'heightRight', 'legHeight', 'sashHeight', 'windowHeight',
      'doorWidth', 'doorHeight', 'leftSideliteWidth', 'rightSideliteWidth'] as const;
    for (const field of dimensions) input[field] = measurement[`${field}In`]?.toString() ?? null;
    if (product.kind === ProductKind.LINEAR_MATERIAL) input.width = measurement.lengthIn?.toString() ?? null;
    input.leftPanels = measurement.leftPanels;
    input.rightPanels = measurement.rightPanels;
    input.panelCount = measurement.panelCount;
    input.horizontalHeights = Array.isArray(measurement.horizontalHeights) ? measurement.horizontalHeights.map(Number) : null;
    const result = await this.calculateAddition(context.job, input, tx, context.item);
    await tx.estimateRevisionItem.update({ where: { id: context.item.id }, data: {
      proposedPieceInput: this.jsonValue(result.input), calculatedSnapshot: this.jsonValue(result.pricing),
    } });
    await this.recomputeRevisionTotals(context.revision.id, tx);
  }

  async removeAddedPiece(jobId: number, measurementId: number, user: AuthUser) {
    if (!isPrivileged(user)) throw new ForbiddenException('Only company staff can remove a pending added piece.');
    await this.findJob(jobId, user);
    await this.withAgreementJobTransaction(jobId, async tx => {
      const { quote, revision, item } = await this.findDraftAddition(jobId, measurementId, user, tx);
      await tx.estimateRevisionItem.delete({ where: { id: item.id } });
      await tx.installationQuoteLine.deleteMany({ where: { quoteId: quote.id, measurementId } });
      // Una medición citada por una revisión rechazada queda como historial, no
      // como unidad pendiente de la visita actual. Nunca se toca una Piece original.
      const historicalReferences = await tx.estimateRevisionItem.count({ where: { measurementId } });
      const historicalLines = await tx.installationQuoteLine.count({ where: { measurementId } });
      if (!historicalReferences && !historicalLines) await tx.installationMeasurement.delete({ where: { id: measurementId } });
      await this.recomputeRevisionTotals(revision.id, tx);
      await this.recalculateQuoteTotals(quote.id, tx, quote.serviceMinimumsSnapshot);
      await this.updateRemeasurementProgress(jobId, tx);
      await tx.eventLog.create({ data: { action: 'UPDATE', entityType: 'EstimateRevision', entityId: revision.id, userId: user.id,
        message: `Removed a pending added unit from remeasurement revision v${revision.version}. Original material preserved.` } });
    });
    return this.findJob(jobId, user);
  }

  async addMeasurement(
    jobId: number,
    dto: AddInstallationMeasurementDto,
    user: AuthUser,
  ) {
    await this.findJob(jobId, user);
    if (!isPrivileged(user)) {
      throw new BadRequestException(
        'Only company staff can add field measurements.',
      );
    }

    const remeasurementCompleted = await this.withAgreementJobTransaction(jobId, 
      async (tx) => {
        await this.assertRemeasurementCanBeRecorded(jobId, tx);
        await this.ensureDraftQuote(jobId, user.id, tx);
        await tx.installationMeasurement.create({
          data: {
            jobId,
            pieceId: null,
            unitIndex: dto.unitIndex ?? 1,
            label: dto.label.trim(),
            isManual: true,
            status: InstallationMeasurementStatus.COMPLETED,
            widthIn: dto.widthIn,
            heightIn: dto.heightIn,
            heightLeftIn: dto.heightLeftIn,
            heightRightIn: dto.heightRightIn,
            legHeightIn: dto.legHeightIn,
            sashHeightIn: dto.sashHeightIn,
            windowHeightIn: dto.windowHeightIn,
            doorWidthIn: dto.doorWidthIn,
            doorHeightIn: dto.doorHeightIn,
            leftSideliteWidthIn: dto.leftSideliteWidthIn,
            rightSideliteWidthIn: dto.rightSideliteWidthIn,
            leftPanels: dto.leftPanels,
            rightPanels: dto.rightPanels,
            panelCount: dto.panelCount,
            horizontalHeights:
              dto.horizontalHeights === undefined
                ? Prisma.JsonNull
                : this.jsonValue(dto.horizontalHeights),
            lengthIn: dto.lengthIn,
            notes: dto.notes?.trim() || null,
            measuredById: user.id,
            measuredAt: new Date(),
          },
        });
        return this.updateRemeasurementProgress(jobId, tx);
      },
    );
    const result = await this.findJob(jobId, user);
    if (remeasurementCompleted && !isInstallationCanceled(result)) {
      await this.notifyInstallationAdmins({
        jobId,
        message: `Remeasurement completed for Estimate #${result.estimate.number}. Measurements are recorded. Submit Quote will check whether review is needed.`,
        actionLabel: 'Open measurements',
        dedupeKey: `installation:${jobId}:remeasurement-completed:admin`,
        actorId: user.id,
      });
    }
    return result;
  }

  async updateMeasurement(
    jobId: number,
    measurementId: number,
    dto: UpdateInstallationMeasurementDto,
    user: AuthUser,
  ) {
    await this.findJob(jobId, user);
    if (!isPrivileged(user)) {
      throw new BadRequestException(
        'Only company staff can record field measurements.',
      );
    }

    const remeasurementCompleted = await this.withAgreementJobTransaction(jobId, 
      async (tx) => {
        await this.assertRemeasurementCanBeRecorded(jobId, tx);
        const context = await this.measurementRevisionContext(jobId, tx, measurementId);
        if (dto.quoteId != null && dto.quoteId !== context.quote?.id) throw new ConflictException(REVISION_CHANGED);
        const unit = context.revision?.items.find(item => item.measurementId === measurementId);
        if (unit?.action === 'REMOVE') throw new ConflictException(RESTORE_BEFORE_EDITING);
        if (unit && dto.unitIndex !== undefined && dto.unitIndex !== unit.sourceUnitIndex) {
          throw new ConflictException(REVISION_CHANGED);
        }
        const existing = await tx.installationMeasurement.findFirst({
          where: { id: measurementId, jobId },
          include: {
            piece: {
              include: {
                conf: true,
              },
            },
          },
        });
        if (!existing)
          throw new NotFoundException('Installation measurement not found.');

        const pendingAddition = !existing.isManual && existing.pieceId == null
          ? await this.findDraftAddition(jobId, measurementId, user, tx)
          : null;
        const proposed = unit?.action === 'REPLACE' ? unit : pendingAddition?.item;
        const configId = (proposed?.proposedPieceInput as Prisma.JsonObject | null)?.idConf;
        const config = proposed
          ? (typeof configId === 'number'
            ? await tx.config.findUnique({ where: { id: configId }, select: { fixedPanelCount: true } })
            : null)
          : existing.piece?.conf;
        if (proposed && !config) throw new ConflictException(REPLACEMENT_UNAVAILABLE);
        const usesFixedPanelCount = !existing.isManual && config?.fixedPanelCount != null;
        const fixedPanelCount = usesFixedPanelCount
          ? proposed ? this.positivePanelCount(config.fixedPanelCount) : this.panelCountFromPiece(existing.piece)
          : null;

        if (usesFixedPanelCount && fixedPanelCount === null) {
          throw new BadRequestException(
            'The fixed Panel Count for this configuration is invalid.',
          );
        }

        const dimensionsChanged = didInstallationMeasurementPricingInputChange(existing, {
          ...dto, ...(fixedPanelCount !== null ? { panelCount: fixedPanelCount } : {}),
        });
        if (!existing.isManual && context.hasOrder && dimensionsChanged) {
          throw new ConflictException('Use Revise order to approve the new material dimensions before confirming this measurement. An existing order cannot be changed through the original remeasurement flow.');
        }

        const savedMeasurement = await tx.installationMeasurement.update({
          where: { id: measurementId },
          data: {
            ...(dto.label !== undefined
              ? { label: dto.label.trim() || existing.piece?.mark?.trim() || existing.label }
              : {}),
            ...(dto.unitIndex !== undefined
              ? { unitIndex: dto.unitIndex }
              : {}),
            ...(dto.widthIn !== undefined ? { widthIn: dto.widthIn } : {}),
            ...(dto.heightIn !== undefined ? { heightIn: dto.heightIn } : {}),
            ...(dto.heightLeftIn !== undefined
              ? { heightLeftIn: dto.heightLeftIn }
              : {}),
            ...(dto.heightRightIn !== undefined
              ? { heightRightIn: dto.heightRightIn }
              : {}),
            ...(dto.legHeightIn !== undefined
              ? { legHeightIn: dto.legHeightIn }
              : {}),
            ...(dto.sashHeightIn !== undefined
              ? { sashHeightIn: dto.sashHeightIn }
              : {}),
            ...(dto.windowHeightIn !== undefined
              ? { windowHeightIn: dto.windowHeightIn }
              : {}),
            ...(dto.doorWidthIn !== undefined
              ? { doorWidthIn: dto.doorWidthIn }
              : {}),
            ...(dto.doorHeightIn !== undefined
              ? { doorHeightIn: dto.doorHeightIn }
              : {}),
            ...(dto.leftSideliteWidthIn !== undefined
              ? { leftSideliteWidthIn: dto.leftSideliteWidthIn }
              : {}),
            ...(dto.rightSideliteWidthIn !== undefined
              ? { rightSideliteWidthIn: dto.rightSideliteWidthIn }
              : {}),
            ...(dto.leftPanels !== undefined
              ? { leftPanels: dto.leftPanels }
              : {}),
            ...(dto.rightPanels !== undefined
              ? { rightPanels: dto.rightPanels }
              : {}),
            ...(fixedPanelCount !== null
              ? { panelCount: fixedPanelCount }
              : dto.panelCount !== undefined
                ? { panelCount: dto.panelCount }
                : {}),
            ...(dto.horizontalHeights !== undefined
              ? { horizontalHeights: this.jsonValue(dto.horizontalHeights) }
              : {}),
            ...(dto.lengthIn !== undefined ? { lengthIn: dto.lengthIn } : {}),
            ...(dto.notes !== undefined
              ? { notes: dto.notes?.trim() || null }
              : {}),
            status: InstallationMeasurementStatus.COMPLETED,
            measuredById: user.id,
            measuredAt: new Date(),
          },
        });

        if (pendingAddition) {
          await this.refreshAddedPieceMeasurement(pendingAddition, savedMeasurement, tx);
          if (dimensionsChanged) await this.markQuoteForRecalculation(pendingAddition.quote.id, tx);
        } else if (dimensionsChanged) {
          const quote = await this.ensureDraftQuote(jobId, user.id, tx);
          if (!existing.isManual) {
            await this.upsertMeasuredPieceRevision(jobId, measurementId, quote, user.id, tx);
          }
          // También se recalcula al deshacer un cambio de medidas.
          await this.markQuoteForRecalculation(quote.id, tx);
        } else if (![InstallationJobStatus.QUOTE_DRAFT, ...REMEASUREMENT_IN_PROGRESS_STATUSES].includes(context.status)) {
          // Un cambio de etiqueta no reabre una cotización que ya está lista.
          return false;
        }
        return this.updateRemeasurementProgress(jobId, tx);
      },
    );
    const result = await this.findJob(jobId, user);
    if (remeasurementCompleted && !isInstallationCanceled(result)) {
      await this.notifyInstallationAdmins({
        jobId,
        message: `Remeasurement completed for Estimate #${result.estimate.number}. Measurements are recorded. Submit Quote will check whether review is needed.`,
        actionLabel: 'Open measurements',
        dedupeKey: `installation:${jobId}:remeasurement-completed:admin`,
        actorId: user.id,
      });
    }
    return result;
  }

  async calculateMeasurementPiece(
    jobId: number,
    measurementId: number,
    dto: CreatePieceDto,
    user: AuthUser,
  ) {
    if (!isPrivileged(user)) {
      throw new ForbiddenException(
        'Only company staff can preview material changes.',
      );
    }

    // Solo lectura: no crea cotizaciones/revisiones ni modifica pagos o firmas.
    return this.prisma.$transaction(async (tx) => {
      const job = await tx.installationJob.findUnique({
        where: { id: jobId },
        select: {
          estimateId: true, status: true, completedAt: true,
          estimate: { select: { idUser: true, order: { select: installationOrderSelect } } },
        },
      });
      if (!job) throw new NotFoundException('Installation job not found.');
      await this.assertAccess(job, user);
      assertInstallationNotCompleted(job);
      if (job.estimate.order) {
        throw new BadRequestException(
          'Estimate material cannot be revised after the Order is created.',
        );
      }
      await this.assertRemeasurementCanBeRecorded(jobId, tx);
      const measurement = await tx.installationMeasurement.findFirst({
        where: {
          id: measurementId,
          jobId,
          isManual: false,
          piece: { idEst: job.estimateId },
        },
        include: { piece: { include: revisionPieceInclude } },
      });
      if (!measurement?.piece) {
        throw new NotFoundException(
          'The selected Estimate Piece occurrence was not found.',
        );
      }

      const context = await this.measurementRevisionContext(jobId, tx, measurementId);
      const previous = context.revision?.items.find(item => item.measurementId === measurementId);
      if (previous?.action === 'REMOVE') throw new ConflictException(RESTORE_BEFORE_EDITING);
      const { calculated } = await this.calculateReplacementPiece(
        job.estimateId,
        measurement.piece,
        dto,
        tx,
        previous,
      );
      return {
        ...calculated,
        muntin: calculated.muntin ?? null,
        highBottom: calculated.highBottom,
        highBottomPercent: calculated.highBottomPercent
          ? new Prisma.Decimal(calculated.highBottomPercent.toFixed(4))
          : null,
        ...(calculated.networkPricing ? { networkPricing: calculated.networkPricing as unknown as Prisma.InputJsonValue } : {}),
      rate: new Prisma.Decimal(calculated.rate.toFixed(2)),
        price: new Prisma.Decimal(calculated.price.toFixed(2)),
        netProfit: new Prisma.Decimal(calculated.netProfit.toFixed(2)),
        markup: new Prisma.Decimal(calculated.markup.toFixed(18)),
        subtotal: new Prisma.Decimal(calculated.subtotal.toFixed(2)),
        dealerMarkup: new Prisma.Decimal(
          calculated.dealerMarkupDecimal.toFixed(4),
        ),
        netProfitD: new Prisma.Decimal(calculated.netProfitD.toFixed(2)),
        customerPrice: new Prisma.Decimal(calculated.customerPrice.toFixed(2)),
        customerSubtotal: new Prisma.Decimal(
          calculated.customerSubtotal.toFixed(2),
        ),
        dpPosPsf: new Prisma.Decimal(calculated.dpPosPsf.toFixed(2)),
        dpNegPsf: new Prisma.Decimal(calculated.dpNegPsf.toFixed(2)),
      };
    });
  }

  async proposeMeasurementPiece(
    jobId: number,
    measurementId: number,
    dto: ProposeInstallationMeasurementPieceDto,
    user: AuthUser,
  ) {
    const job = await this.findJob(jobId, user);
    if (!isPrivileged(user)) {
      throw new BadRequestException(
        'Only company staff can propose material changes.',
      );
    }
    assertInstallationNotCompleted(job);
    if (job.estimate.order) {
      throw new BadRequestException(
        'Estimate material cannot be revised after the Order is created.',
      );
    }
    if (!['REPLACE', 'REMOVE', 'RESTORE'].includes(dto.action)) {
      throw new BadRequestException('Invalid measurement action.');
    }
    if (dto.action !== 'RESTORE' && !dto.reason) {
      throw new BadRequestException('Select a reason for this change.');
    }
    if (dto.reason === EstimateRevisionChangeReason.OTHER && !dto.note?.trim()) {
      throw new BadRequestException('Explain the reason when Other is selected.');
    }
    if (dto.action === 'REPLACE' && !dto.piece) {
      throw new BadRequestException('Configure the complete replacement Piece before saving.');
    }

    const remeasurementCompleted = await this.withAgreementJobTransaction(jobId,
      async (tx) => {
        await this.assertRemeasurementCanBeRecorded(jobId, tx);
        const context = await this.measurementRevisionContext(jobId, tx, measurementId);
        if (context.hasOrder) {
          throw new ConflictException('Estimate material cannot be revised after the Order is created.');
        }
        if ((dto.action === 'RESTORE' || dto.quoteId != null) && dto.quoteId !== context.quote?.id) {
          throw new ConflictException(REVISION_CHANGED);
        }
        const previous = context.revision?.items.find(item => item.measurementId === measurementId);
        if (dto.action === 'RESTORE') {
          if (!dto.quoteId || previous?.action !== 'REMOVE' || context.status === InstallationJobStatus.COMPLETED) {
            throw new ConflictException(REVISION_CHANGED);
          }
        } else if (previous?.action === 'REMOVE') {
          throw new ConflictException(RESTORE_BEFORE_EDITING);
        }

        const measurement = await tx.installationMeasurement.findFirst({
          where: { id: measurementId, jobId, isManual: false, piece: { idEst: job.estimateId } },
          include: { piece: { include: revisionPieceInclude } },
        });
        if (!measurement?.piece) {
          throw new NotFoundException('The selected Estimate Piece occurrence was not found.');
        }

        const quote = await this.ensureDraftQuote(jobId, user.id, tx);
        const revision = await this.ensureDraftRevision(jobId, quote, user.id, tx);
        const original = measurement.piece;
        const key = { revisionId: revision.id, measurementId };
        if (dto.action === 'REPLACE') {
          await this.saveUnitReplacement(revision, measurement, original, dto.piece!,
            dto.reason!, dto.note?.trim() || null, user.id, tx, previous);
        } else {
          const restore = dto.action === 'RESTORE';
          // Una restauración explícita recupera la unidad del estimado con sus precios guardados.
          // Nunca modifica la Piece antes de que se apruebe la revisión.
          const snapshot = this.originalRevisionSnapshot(original) as Prisma.InputJsonObject;
          await tx.installationMeasurement.update({
            where: { id: measurementId },
            data: {
              ...(restore ? this.unitDimensions(original, original.prod.kind) : {}),
              status: InstallationMeasurementStatus.COMPLETED,
              measuredById: user.id,
              measuredAt: new Date(),
            },
          });
          const data = {
            originalPieceId: original.id,
            sourceUnitIndex: measurement.unitIndex,
            action: restore ? EstimateRevisionItemAction.UNCHANGED : EstimateRevisionItemAction.REMOVE,
            reason: restore ? EstimateRevisionChangeReason.REMEASUREMENT : dto.reason!,
            reasonNote: restore ? null : dto.note?.trim() || null,
            originalSnapshot: snapshot,
            proposedPieceInput: restore ? snapshot.pieceInput! : Prisma.JsonNull,
            calculatedSnapshot: restore ? snapshot.pricing! : Prisma.JsonNull,
          };
          await tx.estimateRevisionItem.upsert({
            where: { revisionId_measurementId: key },
            create: { ...key, ...data },
            update: data,
          });
        }

        await this.recomputeRevisionTotals(revision.id, tx);
        await this.markQuoteForRecalculation(quote.id, tx);
        return this.updateRemeasurementProgress(jobId, tx);
      },
    );
    const result = await this.findJob(jobId, user);
    if (remeasurementCompleted && !isInstallationCanceled(result)) {
      await this.notifyInstallationAdmins({
        jobId,
        message: `Remeasurement completed for Estimate #${result.estimate.number}. Measurements are recorded. Submit Quote will check whether review is needed.`,
        actionLabel: 'Open measurements',
        dedupeKey: `installation:${jobId}:remeasurement-completed:admin`,
        actorId: user.id,
      });
    }
    return result;
  }

  async addLine(jobId: number, dto: AddInstallationLineDto, user: AuthUser) {
    const job = await this.findJob(jobId, user);
    if (
      !isPrivileged(user) &&
      job.status !== InstallationJobStatus.DEPOSIT_PAYMENT_PENDING
    ) {
      throw new BadRequestException(
        'Requested services can only be changed before the installation deposit is paid.',
      );
    }
    const origin = isPrivileged(user)
      ? dto.origin === InstallationLineOrigin.USER_SELECTED
        ? InstallationLineOrigin.USER_SELECTED
        : InstallationLineOrigin.FIELD_ADDED
      : InstallationLineOrigin.USER_SELECTED;

    await this.withAgreementJobTransaction(jobId, async (tx) => {
      const quote = await this.ensureDraftQuote(jobId, user.id, tx);
      const lineInput =
        origin === InstallationLineOrigin.USER_SELECTED
          ? requestedLineForEstimateOwner(dto, job.estimate.user.role.name)
          : dto;
      await this.addLineInTransaction(quote.id, lineInput, origin, tx);
      // Actualiza los totales sin sustituir el recálculo final de la remedición.
      await this.recalculateQuoteTotals(quote.id, tx);
      if (job.status !== InstallationJobStatus.DEPOSIT_PAYMENT_PENDING) {
        await this.markQuoteForRecalculation(quote.id, tx);
      }
      await tx.installationJob.update({
        where: { id: jobId },
        data: {
          status: preserveRemeasurementStage(job.status),
        },
      });
    });
    return this.findJob(jobId, user);
  }

  async removeLine(jobId: number, lineId: number, user: AuthUser) {
    const job = await this.findJob(jobId, user);
    if (
      !isPrivileged(user) &&
      job.status !== InstallationJobStatus.DEPOSIT_PAYMENT_PENDING
    ) {
      throw new BadRequestException(
        'Requested services can only be changed before the installation deposit is paid.',
      );
    }
    await this.withAgreementJobTransaction(jobId, async (tx) => {
      const current = await this.getJobRecord(jobId, tx);
      const source = current?.quotes[0];
      const quote = await this.ensureDraftQuote(jobId, user.id, tx);
      let line = await tx.installationQuoteLine.findFirst({
        where: { id: lineId, quoteId: quote.id },
      });
      if (!line && source && source.id !== quote.id) {
        // El primer cambio crea un borrador: resolver la copia de la línea
        // elegida, conservando intacta la cotización inicial congelada.
        const index = [...source.lines].sort((a, b) => a.id - b.id).findIndex((item) => item.id === lineId);
        if (index >= 0) {
          const copied = await tx.installationQuoteLine.findMany({
            where: { quoteId: quote.id }, orderBy: { id: 'asc' },
          });
          line = copied[index] ?? null;
        }
      }
      if (!line)
        throw new NotFoundException('Installation quote line not found.');
      if (line.origin === InstallationLineOrigin.AUTO) {
        throw new BadRequestException(
          'Automatic lines are controlled by system-configuration mappings.',
        );
      }
      if (
        !isPrivileged(user) &&
        line.origin !== InstallationLineOrigin.USER_SELECTED
      ) {
        throw new BadRequestException(
          'This field-added line can only be removed by company staff.',
        );
      }
      await tx.installationQuoteLine.delete({ where: { id: line.id } });
      await this.recalculateQuoteTotals(quote.id, tx);
      if (job.status !== InstallationJobStatus.DEPOSIT_PAYMENT_PENDING) {
        await this.markQuoteForRecalculation(quote.id, tx);
      }
    });
    return this.findJob(jobId, user);
  }

  async rebuildQuote(jobId: number, user: AuthUser) {
    const job = await this.findJob(jobId, user);
    if (!isPrivileged(user))
      throw new BadRequestException(
        'Only company staff can recalculate a quote.',
      );
    await this.withAgreementJobTransaction(jobId, async (tx) => {
      const quote = await this.ensureDraftQuote(jobId, user.id, tx);
      await this.rebuildAutomaticLines(jobId, quote.id, tx);
      await this.rebuildManualLines(quote.id, tx);
      await this.recalculateQuoteTotals(quote.id, tx);
      await tx.installationQuote.update({
        where: { id: quote.id },
        data: { needsRecalculation: false },
      });
      await tx.installationJob.update({
        where: { id: jobId },
        data: {
          status:
            job.status === InstallationJobStatus.DEPOSIT_PAYMENT_PENDING
              ? InstallationJobStatus.DEPOSIT_PAYMENT_PENDING
              : InstallationJobStatus.QUOTE_DRAFT,
        },
      });
    });
    return this.findJob(jobId, user);
  }

  private hasRemeasurementMaterialChanges(
    job: Prisma.InstallationJobGetPayload<{ include: typeof jobInclude }>,
  ): boolean {
    const linked = job.measurements.filter((measurement) => !measurement.isManual);
    if (linked.length !== job.estimate.pieces.reduce((sum, piece) => sum + piece.qty, 0)) return true;
    const revision = job.revisions.find((item) => item.quoteId === job.quotes[0]?.id);
    const items = new Map((revision?.items ?? []).map((item) => [item.measurementId, item]));
    for (const piece of job.estimate.pieces) {
      const measurements = linked.filter((measurement) => measurement.pieceId === piece.id);
      if (measurements.length !== piece.qty ||
          new Set(measurements.map((measurement) => measurement.unitIndex)).size !== piece.qty) return true;
      const original = this.pieceInputFromPersisted(piece);
      const originalPricing = (this.originalRevisionSnapshot(piece) as Prisma.JsonObject).pricing as Prisma.JsonObject;
      for (const measurement of measurements) {
        if (measurement.unitIndex < 1 || measurement.unitIndex > piece.qty) return true;
        if (createEstimateRevisionPieceFingerprint(original) !==
            createEstimateRevisionPieceFingerprint(this.pieceInputFromMeasurement(piece, measurement))) return true;
        const item = items.get(measurement.id);
        if (item?.action === EstimateRevisionItemAction.REMOVE) return true;
        if (item && createEstimateRevisionPieceFingerprint(original, originalPricing) !==
            createEstimateRevisionPieceFingerprint(
              (item.proposedPieceInput as Prisma.JsonObject) ?? original,
              (item.calculatedSnapshot as Prisma.JsonObject) ?? originalPricing,
            )) return true;
      }
    }
    if (revision) {
      const before = revision.originalTotals as Prisma.JsonObject;
      const after = revision.revisedTotals as Prisma.JsonObject;
      if (['units', 'rateT', 'priceT', 'taxRate', 'taxAmount', 'totalPayable',
        'customerPriceT', 'customerTaxRate', 'customerTaxAmount', 'customerTotalPayable']
        .some((field) => before[field] != null && after[field] != null &&
          !new Decimal(String(before[field])).eq(String(after[field])))) return true;
    }
    return false;
  }

  private async finishUnchangedRemeasurement(
    job: Prisma.InstallationJobGetPayload<{ include: typeof jobInclude }>,
    notes: string | undefined,
    actorId: number,
    tx: PrismaTransactionClient,
  ): Promise<boolean> {
    const quote = job.quotes[0];
    // Solo la primera remedición puede conservar la cotización preliminar.
    // Las revisiones ya enviadas, rechazadas o aprobadas conservan su historial.
    if (!quote || job.estimate.order || job.dealerMeasurementsAcceptedAt ||
        quote.approvalReason !== InstallationQuoteReason.REMEASUREMENT ||
        job.quotes.some((item) => item.submittedAt || item.approvedAt || item.approvals.length) ||
        job.measurements.some((measurement) => measurement.isManual) ||
        this.hasRemeasurementMaterialChanges(job)) return false;
    const baseline = [...job.quotes].reverse().find((item) =>
      item.status === InstallationQuoteStatus.SUPERSEDED && !item.needsRecalculation);
    if (!baseline || quote.needsRecalculation || quote.lines.length === 0 ||
        installationQuoteContent(quote) !== installationQuoteContent(baseline)) return false;

    // Elimina únicamente borradores nunca enviados, incluidos los creados por
    // versiones anteriores al pagar el depósito. La cotización original se conserva.
    for (const draft of job.quotes) {
      if (draft.id === baseline.id) continue;
      if (draft.status !== InstallationQuoteStatus.DRAFT) return false;
    }
    for (const draft of job.quotes) {
      if (draft.id !== baseline.id) await tx.installationQuote.delete({ where: { id: draft.id } });
    }
    const now = new Date();
    await tx.installationQuote.update({
      where: { id: baseline.id },
      data: {
        status: InstallationQuoteStatus.APPROVED,
        submittedAt: now,
        approvedAt: now,
        notes: notes?.trim() || quote.notes,
      },
    });
    await tx.installationJob.update({
      where: { id: job.id },
      data: { status: resolveApprovedPreOrderStage(job.permit, Boolean(job.estimate.paymentPlanSnapshot)) },
    });
    await tx.eventLog.create({
      data: {
        action: 'UPDATE', entityType: 'InstallationJob', entityId: job.id, userId: actorId,
        message: 'Remeasurement submitted without changes. Original quote retained; no new version or approvals required.',
      },
    });
    return true;
  }

  async submitQuote(
    jobId: number,
    dto: SubmitInstallationQuoteDto,
    user: AuthUser,
  ) {
    await this.findJob(jobId, user);
    if (!isPrivileged(user))
      throw new BadRequestException('Only company staff can submit a quote.');

    const unchanged = await this.withAgreementJobTransaction(jobId, async (tx) => {
      await this.assertQuoteWritable(jobId, tx);
      let current = await this.getJobRecord(jobId, tx);
      if (!current) throw new NotFoundException('Installation job not found.');
      const status = current.quotes[0]?.status;
      if (status === InstallationQuoteStatus.APPROVED) {
        throw new BadRequestException('The current installation quote is already ready. Only a changed draft requires submission.');
      }
      if ((status !== InstallationQuoteStatus.DRAFT && status !== InstallationQuoteStatus.SUPERSEDED) ||
          current.status === InstallationJobStatus.COMPLETED) {
        throw new BadRequestException('This quote is not awaiting submission.');
      }
      if (!current.dealerMeasurementsAcceptedAt && new Decimal(current.depositAmountSnapshot.toString()).gt(0)) {
        const depositPaid = current.payments.some((payment) =>
          payment.type === PaymentType.INSTALLATION_DEPOSIT && payment.status === PaymentStatus.PAID);
        const visitCompleted = current.appointments.some((appointment) =>
          appointment.type === InstallationAppointmentType.REMEASUREMENT &&
          appointment.status === InstallationAppointmentStatus.COMPLETED);
        if (!depositPaid || !visitCompleted) {
          throw new BadRequestException('Deposit payment and completed remeasurement are required before submitting the final quote.');
        }
      }
      if (!current.estimate.order && status === 'DRAFT' &&
          !current.revisions.some(r => r.quoteId === current.quotes[0].id) &&
          this.draftSourceRevision(jobId, current.quotes, current.revisions)) {
        await this.ensureDraftQuote(jobId, user.id, tx);
        current = (await this.getJobRecord(jobId, tx))!;
      }
      const pendingMeasurements = current.measurements.filter((measurement) =>
        measurement.status === InstallationMeasurementStatus.PENDING).length;
      if (pendingMeasurements > 0) {
        throw new BadRequestException(
          `${pendingMeasurements} opening(s) still require field measurement.`,
        );
      }

      if (current.quotes[0]?.needsRecalculation) {
        const draft = await this.ensureDraftQuote(jobId, user.id, tx);
        await this.rebuildAutomaticLines(jobId, draft.id, tx);
        await this.rebuildManualLines(draft.id, tx);
        await this.recalculateQuoteTotals(draft.id, tx);
        await tx.installationQuote.update({ where: { id: draft.id }, data: { needsRecalculation: false } });
        current = (await this.getJobRecord(jobId, tx))!;
      }
      const paidDeposit = !current.estimate.order && !current.dealerMeasurementsAcceptedAt &&
        current.payments.some(payment => payment.type === PaymentType.INSTALLATION_DEPOSIT &&
          paymentIsCovered(payment) && paidPrincipal(payment).gt(0));
      const before = paidDeposit
        ? await readInstallmentNoticeEligibility(tx, current.estimateId, [], { afterRemeasurement: true })
        : null;
      if (await this.finishUnchangedRemeasurement(current, dto.notes, user.id, tx)) {
        const message = `Remeasurement for Estimate #${current.estimate.number} is complete. Measurements and prices are unchanged; no approval is required.`;
        return { estimateId: current.estimateId, before, paidDeposit, notice: {
          recipientId: current.estimate.idUser, actorId: user.id, message, changedMessage: message,
          actionLabel: 'Open estimate', actionUrl: `/estimates/${current.estimateId}/edit`,
          dedupeKey: `installation:${jobId}:remeasurement-unchanged:owner`,
        } };
      }

      const quote = await this.ensureDraftQuote(jobId, user.id, tx);
      if (!current.estimate.order) {
        const revision = await this.ensureDraftRevision(
          jobId,
          quote,
          user.id,
          tx,
        );
        const linkedMeasurements = await tx.installationMeasurement.findMany({
          where: { jobId, isManual: false, OR: [
            { pieceId: { not: null } },
            { revisionItems: { some: { revisionId: revision.id, action: EstimateRevisionItemAction.ADD } } },
          ] },
          select: { id: true },
        });
        const existingItems = await tx.estimateRevisionItem.findMany({
          where: { revisionId: revision.id },
          select: { measurementId: true },
        });
        const existingMeasurementIds = new Set(
          existingItems.map((item) => item.measurementId),
        );
        for (const measurement of linkedMeasurements) {
          if (!existingMeasurementIds.has(measurement.id)) {
            await this.upsertMeasuredPieceRevision(
              jobId,
              measurement.id,
              quote,
              user.id,
              tx,
            );
          }
        }
        const completedRevision = await tx.estimateRevision.findUnique({
          where: { id: revision.id },
          include: { items: true },
        });
        if (
          !completedRevision ||
          completedRevision.items.length !== linkedMeasurements.length
        ) {
          throw new BadRequestException(
            'Every Estimate Piece occurrence must have a material revision result.',
          );
        }
        const revisedTotals = completedRevision.revisedTotals as {
          units?: number;
        };
        if (Number(revisedTotals.units ?? 0) < 1) {
          throw new BadRequestException(
            'The revised Estimate must contain at least one Piece.',
          );
        }
        await tx.estimateRevision.update({
          where: { id: revision.id },
          data: {
            status: EstimateRevisionStatus.PENDING_ADMIN_APPROVAL,
            submittedAt: new Date(),
          },
        });
      }
      const lineCount = await tx.installationQuoteLine.count({
        where: { quoteId: quote.id },
      });
      if (lineCount === 0)
        throw new BadRequestException(
          'The installation quote has no services.',
        );

      const submittedQuote = await tx.installationQuote.updateMany({
        where: {
          id: quote.id,
          status: InstallationQuoteStatus.DRAFT,
          needsRecalculation: false,
        },
        data: {
          status: InstallationQuoteStatus.PENDING_ADMIN_APPROVAL,
          submittedAt: new Date(),
          notes: dto.notes?.trim() || quote.notes,
        },
      });
      if (submittedQuote.count !== 1) {
        throw new BadRequestException(
          'The installation quote changed. Recalculate it before submitting.',
        );
      }
      await tx.installationJob.update({
        where: { id: jobId },
        data: { status: InstallationJobStatus.ADMIN_APPROVAL_PENDING },
      });
      return null;
    }, {
      installmentNotices: {
        notifications: this.notifications,
        status: async (outcome, tx) => {
          if (!outcome?.paidDeposit) return outcome?.notice;
          // The schedule and any signed agreement have been reconciled under the estimate lock.
          const after = await readInstallmentNoticeEligibility(tx, outcome.estimateId, [], { afterRemeasurement: true });
          await sendNewInstallmentNotices(tx, this.notifications, outcome.before, after, { remeasurement: outcome.notice });
          return undefined;
        },
      },
    });
    const result = await this.findJob(jobId, user);
    if (unchanged || isInstallationCanceled(result)) return result;
    const submittedQuote = result.quotes[0];
    await this.notifyInstallationAdmins({
      jobId,
      message: `Installation quote v${submittedQuote?.version ?? ''} for Estimate #${result.estimate.number} is awaiting admin approval.`,
      actionLabel: 'Review quote',
      dedupeKey: `installation:${jobId}:quote:${submittedQuote?.id ?? 'latest'}:admin-approval`,
      actorId: user.id,
    });
    return result;
  }

  // Releer la propuesta bajo el bloqueo del estimado antes de registrar cualquier decisión.
  private async reviewedQuote(
    jobId: number,
    reviewToken: string | undefined,
    user: AuthUser,
    stage: 'PENDING_ADMIN_APPROVAL' | 'PENDING_CUSTOMER_APPROVAL',
    tx: PrismaTransactionClient,
  ) {
    await this.assertQuoteWritable(jobId, tx);
    const job = await this.getJobRecord(jobId, tx);
    if (!job) throw new NotFoundException('Installation job not found.');
    const quote = job.quotes[0];
    if (!reviewToken || quote?.status !== stage || installationQuoteReviewToken(job, user) !== reviewToken) {
      throw new ConflictException(
        'This quote has been updated since you opened it. Please review the latest version before approving or rejecting it.',
      );
    }
    return { quote, revision: job.revisions.find(item => item.quoteId === quote.id) };
  }

  async adminDecision(
    jobId: number,
    dto: InstallationApprovalDto,
    user: AuthUser,
  ) {
    if (user.role?.name !== 'admin') {
      throw new BadRequestException(
        'Admin approval is required at this stage.',
      );
    }
    await this.findJob(jobId, user);

    const decidedQuoteId = await this.withAgreementJobTransaction(jobId, async (tx) => {
      const { quote } = await this.reviewedQuote(
        jobId, dto.reviewToken, user, InstallationQuoteStatus.PENDING_ADMIN_APPROVAL, tx,
      );

      await tx.installationQuoteApproval.create({
        data: {
          quoteId: quote.id,
          stage: InstallationApprovalStage.ADMIN,
          decision: dto.decision,
          comment: dto.comment?.trim() || null,
          actorId: user.id,
        },
      });

      const approved = dto.decision === InstallationApprovalDecision.APPROVED;
      await tx.installationQuote.update({
        where: { id: quote.id },
        data: {
          status: approved
            ? InstallationQuoteStatus.PENDING_CUSTOMER_APPROVAL
            : InstallationQuoteStatus.REJECTED,
        },
      });
      await tx.estimateRevision.updateMany({
        where: {
          quoteId: quote.id,
          status: EstimateRevisionStatus.PENDING_ADMIN_APPROVAL,
        },
        data: {
          status: approved
            ? EstimateRevisionStatus.PENDING_CUSTOMER_APPROVAL
            : EstimateRevisionStatus.REJECTED,
          rejectedAt: approved ? null : new Date(),
        },
      });
      await tx.installationJob.update({
        where: { id: jobId },
        data: {
          status: approved
            ? InstallationJobStatus.CUSTOMER_APPROVAL_PENDING
            : InstallationJobStatus.QUOTE_DRAFT,
        },
      });
      return quote.id;
    });
    const result = await this.findJob(jobId, user);
    if (isInstallationCanceled(result) || result.quotes[0]?.id !== decidedQuoteId) return result;
    const approved = dto.decision === InstallationApprovalDecision.APPROVED;
    await this.notifyInstallationOwner({
      ownerId: result.estimate.idUser,
      actorId: user.id,
      jobId,
      message: approved
        ? `Installation quote for Estimate #${result.estimate.number} was approved by admin and needs your response.`
        : `Installation quote for Estimate #${result.estimate.number} was returned for revision by admin.`,
      actionLabel: approved ? 'Review and respond' : 'View revision',
      dedupeKey: `installation:${jobId}:quote:${decidedQuoteId}:admin:${dto.decision}:owner`,
    });
    return result;
  }

  private revisionDecimal(value: unknown): Prisma.Decimal | null {
    return value == null || value === ''
      ? null
      : new Prisma.Decimal(String(value));
  }

  private revisionPieceData(
    input: Record<string, any>,
    pricing: RevisionPiecePricingSnapshot,
    qty: number,
    mark: string,
  ): Omit<Prisma.PieceUncheckedCreateInput, 'idEst'> {
    const price = new Decimal(pricing.price);
    const customerPrice = new Decimal(pricing.customerPrice);
    const quantity = new Decimal(qty);
    return {
      ...pieceDesignPersistence({ ...input, designSnapshot: pricing.designSnapshot, doorDesignSnapshot: pricing.doorDesignSnapshot }),
      regularPrice: new Prisma.Decimal(pricing.regularPrice ?? pricing.price),
      regularCustomerPrice: new Prisma.Decimal(pricing.regularCustomerPrice ?? pricing.customerPrice),
      promotionSnapshot: pricing.promotionSnapshot ? pricing.promotionSnapshot as Prisma.InputJsonValue : Prisma.DbNull,
      mark,
      idProd: Number(input.idProd),
      idBrand: Number(input.idBrand),
      idSyst: Number(input.idSyst),
      idConf: Number(input.idConf),
      idFC: Number(input.idFC),
      idCryst: input.idCryst == null ? null : Number(input.idCryst),
      idTint: input.idTint == null ? null : Number(input.idTint),
      idCoat: input.idCoat == null ? null : Number(input.idCoat),
      idPrivacy: input.idPrivacy == null ? null : Number(input.idPrivacy),
      screen: Boolean(input.screen),
      highBottom: Boolean(input.highBottom),
      highBottomPercent: this.revisionDecimal(pricing.highBottomPercent),
      idActiveOption:
        input.idActiveOption == null ? null : Number(input.idActiveOption),
      idPreparationOption:
        input.idPreparationOption == null
          ? null
          : Number(input.idPreparationOption),
      idSillOption:
        input.idSillOption == null ? null : Number(input.idSillOption),
      idReinforcementOption:
        input.idReinforcementOption == null
          ? null
          : Number(input.idReinforcementOption),
      width: this.revisionDecimal(input.width),
      height: this.revisionDecimal(input.height),
      heightLeft: this.revisionDecimal(input.heightLeft),
      heightRight: this.revisionDecimal(input.heightRight),
      legHeight: this.revisionDecimal(input.legHeight),
      sashHeight: this.revisionDecimal(input.sashHeight),
      windowHeight: this.revisionDecimal(input.windowHeight),
      doorWidth: this.revisionDecimal(input.doorWidth),
      doorHeight: this.revisionDecimal(input.doorHeight),
      leftSideliteWidth: this.revisionDecimal(input.leftSideliteWidth),
      rightSideliteWidth: this.revisionDecimal(input.rightSideliteWidth),
      leftPanels:
        input.leftPanels == null ? null : Math.trunc(Number(input.leftPanels)),
      rightPanels:
        input.rightPanels == null
          ? null
          : Math.trunc(Number(input.rightPanels)),
      panelCount:
        input.panelCount == null ? null : Math.trunc(Number(input.panelCount)),
      horizontalHeights: Array.isArray(input.horizontalHeights)
        ? this.jsonValue(input.horizontalHeights)
        : Prisma.JsonNull,
      qty,
      ...(pricing.networkPricing ? { networkPricing: pricing.networkPricing as unknown as Prisma.InputJsonValue } : {}),
      rate: new Prisma.Decimal(pricing.rate),
      price: new Prisma.Decimal(pricing.price),
      netProfit: new Prisma.Decimal(pricing.netProfit),
      markup: new Prisma.Decimal(pricing.markup),
      dealerMarkup: new Prisma.Decimal(pricing.dealerMarkupDecimal),
      subtotal: new Prisma.Decimal(price.mul(quantity).toFixed(2)),
      netProfitD: new Prisma.Decimal(
        customerPrice.minus(price).mul(quantity).toFixed(2),
      ),
      customerPrice: new Prisma.Decimal(pricing.customerPrice),
      customerSubtotal: new Prisma.Decimal(
        customerPrice.mul(quantity).toFixed(2),
      ),
      dpPosPsf: new Prisma.Decimal(pricing.dpPosPsf),
      dpNegPsf: new Prisma.Decimal(pricing.dpNegPsf),
    };
  }

  private async saveRevisionPiece(
    estimateId: number,
    input: Record<string, any>,
    pricing: RevisionPiecePricingSnapshot,
    qty: number,
    mark: string,
    tx: PrismaTransactionClient,
    existingPiece?: RevisionPieceRecord,
    frozenEnergy?: FrozenPieceEnergy,
  ) {
    const pieceData = this.revisionPieceData(input, pricing, qty, mark);
    // Revision JSON can outlive a deleted ordinary color. Only the editing
    // preference is discarded; the agreed product and its pricing stay intact.
    if (pieceData.frameColorBeforeDesignId != null && !await tx.frameColor.findUnique({
      where: { id: pieceData.frameColorBeforeDesignId }, select: { id: true },
    })) pieceData.frameColorBeforeDesignId = null;
    const product = await tx.product.findUnique({
      where: { id: pieceData.idProd }, select: { kind: true },
    });
    const data = {
      ...pieceData,
      ...(frozenEnergy ? {
        ...frozenEnergy,
        energySnapshot: stripEnergySnapshotMetadata(frozenEnergy.energySnapshot),
      } : await buildEnergyPersistence(tx, {
        ...pieceData, isLinear: product?.kind === 'LINEAR_MATERIAL',
      }, existingPiece)),
    };
    const saved = existingPiece
      ? await tx.piece.update({
          where: { id: existingPiece.id },
          data,
          select: { id: true },
        })
      : await tx.piece.create({
          data: { idEst: estimateId, ...data },
          select: { id: true },
        });
    const muntin = input.muntin as CreatePieceDto['muntin'];
    // Una remedición de dimensiones conserva también el muntin existente.
    const sameMuntin =
      existingPiece &&
      createEstimateRevisionPieceFingerprint({ muntin }) ===
        createEstimateRevisionPieceFingerprint({
          muntin: this.pieceInputFromPersisted(existingPiece, 1).muntin,
        });
    if (sameMuntin) {
      return tx.piece.findUniqueOrThrow({
        where: { id: saved.id },
        include: revisionPieceInclude,
      });
    }
    if (existingPiece) {
      await tx.pieceMuntin.deleteMany({ where: { pieceId: saved.id } });
    }
    const muntinCreate = this.muntinService.buildPieceMuntinCreateInput(muntin);
    if (muntin && muntinCreate) {
      await tx.pieceMuntin.create({
        data: {
          piece: { connect: { id: saved.id } },
          pattern: { connect: { id: muntin.idPattern } },
          ...(muntin.idType
            ? { type: { connect: { id: muntin.idType } } }
            : {}),
          totalLites: muntinCreate.totalLites,
          ...(muntin.panels.length > 0
            ? {
                panels: {
                  create: muntin.panels.map((panel) => ({
                    panelIndex: panel.panelIndex,
                    panelCode: panel.panelCode ?? null,
                    panelLabel: panel.panelLabel,
                    horizontalLites: panel.horizontalLites,
                    verticalLites: panel.verticalLites,
                  })),
                },
              }
            : {}),
        },
      });
    }
    return tx.piece.findUniqueOrThrow({
      where: { id: saved.id },
      include: revisionPieceInclude,
    });
  }

  private async applyEstimateRevision(
    revisionId: number,
    actorId: number,
    tx: PrismaTransactionClient,
  ) {
    const revision = await tx.estimateRevision.findUnique({
      where: { id: revisionId },
      include: {
        items: {
          orderBy: [{ originalPieceId: 'asc' }, { sourceUnitIndex: 'asc' }],
          include: { measurement: { select: { label: true } } },
        },
        estimate: {
          include: {
            order: true,
            pieces: { orderBy: { id: 'asc' }, include: revisionPieceInclude },
          },
        },
      },
    });
    if (!revision) throw new NotFoundException('Estimate revision not found.');
    if (revision.status !== EstimateRevisionStatus.PENDING_CUSTOMER_APPROVAL) {
      throw new BadRequestException(
        'This material revision is not awaiting customer approval.',
      );
    }
    if (revision.estimate.order) {
      throw new BadRequestException(
        'Estimate material cannot be revised after the Order is created.',
      );
    }

    const originalPieceById = new Map(
      revision.estimate.pieces.map((piece) => [piece.id, piece]),
    );
    const itemsByPiece = new Map<number, typeof revision.items>();
    for (const item of revision.items) {
      if (item.originalPieceId == null) continue;
      const current = itemsByPiece.get(item.originalPieceId) ?? [];
      current.push(item);
      itemsByPiece.set(item.originalPieceId, current);
    }

    for (const [originalPieceId, items] of itemsByPiece) {
      const originalPiece = originalPieceById.get(originalPieceId);
      if (!originalPiece) {
        throw new BadRequestException(
          `Original Piece #${originalPieceId} no longer exists.`,
        );
      }
      if (items.length !== originalPiece.qty) {
        throw new BadRequestException(
          `Piece "${originalPiece.mark}" does not have one revision result per unit.`,
        );
      }

      const unchanged = items.every(
        (item) => item.action === EstimateRevisionItemAction.UNCHANGED,
      );
      if (unchanged) {
        continue;
      }

      const groups = new Map<
        string,
        {
          input: Record<string, any>;
          pricing: RevisionPiecePricingSnapshot;
          items: typeof items;
        }
      >();
      for (const item of items) {
        if (item.action === EstimateRevisionItemAction.REMOVE) continue;
        const input = item.proposedPieceInput as Record<string, any> | null;
        const pricing = item.calculatedSnapshot as
          | (RevisionPiecePricingSnapshot & Prisma.JsonObject)
          | null;
        if (!input || !pricing) {
          throw new BadRequestException(
            `The proposal for "${originalPiece.mark}" is incomplete.`,
          );
        }
        const fingerprint = createEstimateRevisionPieceFingerprint(
          input,
          pricing,
        );
        const group = groups.get(fingerprint) ?? {
          input,
          pricing,
          items: [],
        };
        group.items.push(item);
        groups.set(fingerprint, group);
      }

      const resultingGroups = [...groups.values()].sort(
        (left, right) =>
          left.items[0].sourceUnitIndex - right.items[0].sourceUnitIndex,
      );
      // Conserva el registro original para las unidades sin cambios; si todas
      // cambiaron, lo reutiliza para el primer grupo en el orden original.
      const retainedGroup =
        resultingGroups.find((group) =>
          group.items.some(
            (item) => item.action === EstimateRevisionItemAction.UNCHANGED,
          ),
        ) ?? resultingGroups[0];
      const originalDefaultLabel =
        originalPiece.mark.trim() ||
        `#${revision.estimate.pieces.findIndex((piece) => piece.id === originalPieceId) + 1}`;

      // Evita colisiones de unitIndex al separar o retirar unidades del grupo.
      await tx.installationMeasurement.updateMany({
        where: {
          jobId: revision.installationJobId,
          id: { in: items.map((item) => item.measurementId) },
        },
        data: { pieceId: null },
      });
      for (const group of resultingGroups) {
        const requestedMark = String(group.input.mark ?? '').trim();
        const baseMark = requestedMark || originalPiece.mark;
        const mark =
          group === retainedGroup
            ? pieceMarkWithSuffix(baseMark, '')
            : pieceMarkWithSuffix(
                baseMark || originalDefaultLabel,
                `-${group.items[0].sourceUnitIndex}`,
              );
        const savedPiece = await this.saveRevisionPiece(
          revision.estimateId,
          group.input,
          group.pricing,
          group.items.length,
          mark,
          tx,
          group === retainedGroup ? originalPiece : undefined,
          {
            energyRatingId: group.pricing.energy?.energyRatingId ?? null,
            energySnapshot: group.pricing.energy?.energySnapshot ?? Prisma.DbNull,
          },
        );
        for (const [index, item] of group.items.entries()) {
          const automaticLabel = [
            '',
            originalPiece.mark.trim(),
            originalDefaultLabel,
            `${originalPiece.mark.trim()} (${item.sourceUnitIndex}/${originalPiece.qty})`.trim(),
          ].includes(item.measurement.label.trim());
          await tx.installationMeasurement.update({
            where: { id: item.measurementId },
            data: {
              pieceId: savedPiece.id,
              unitIndex: index + 1,
              ...(automaticLabel ? { label: mark || originalDefaultLabel } : {}),
              sourceSnapshot: this.sourceSnapshot(savedPiece),
            },
          });
        }
      }

      if (resultingGroups.length === 0) {
        await tx.piece.delete({ where: { id: originalPieceId } });
      }
    }

    const addedGroups = new Map<string, typeof revision.items>();
    for (const item of revision.items) {
      if (item.action !== EstimateRevisionItemAction.ADD) continue;
      if (item.originalPieceId != null || !item.proposedPieceInput || !item.calculatedSnapshot) {
        throw new BadRequestException('An added piece has an invalid revision result.');
      }
      const snapshot = item.originalSnapshot as Prisma.JsonObject;
      const key = `${snapshot.additionGroupKey ?? item.id}:${createEstimateRevisionPieceFingerprint(
        item.proposedPieceInput as Prisma.JsonObject, item.calculatedSnapshot as Prisma.JsonObject,
      )}:${String((item.proposedPieceInput as Prisma.JsonObject).mark ?? '')}`;
      const group = addedGroups.get(key) ?? [];
      group.push(item);
      addedGroups.set(key, group);
    }
    for (const items of addedGroups.values()) {
      const input = items[0].proposedPieceInput as Prisma.JsonObject;
      const pricing = items[0].calculatedSnapshot as RevisionPiecePricingSnapshot;
      const savedPiece = await this.saveRevisionPiece(
        revision.estimateId, input, pricing, items.length, String(input.mark ?? '').trim(), tx,
        undefined, {
          energyRatingId: pricing.energy?.energyRatingId ?? null,
          energySnapshot: pricing.energy?.energySnapshot ?? Prisma.DbNull,
        },
      );
      for (const [index, item] of items.entries()) {
        await tx.installationMeasurement.update({
          where: { id: item.measurementId },
          data: { pieceId: savedPiece.id, unitIndex: index + 1, sourceSnapshot: this.sourceSnapshot(savedPiece) },
        });
      }
    }

    const persistedPieces = await tx.piece.findMany({
      where: { idEst: revision.estimateId },
      select: {
        qty: true,
        rate: true,
        price: true,
        customerPrice: true,
        regularPrice: true, regularCustomerPrice: true, promotionSnapshot: true,
        networkPricing: true,
        dealerMarkup: true,
      },
    });
    if (persistedPieces.length === 0) {
      throw new BadRequestException(
        'The revised Estimate must contain at least one Piece.',
      );
    }
    const totals =
      this.pieceCalculator.calculateEstimateTotalsFromPersistedPieces(
        persistedPieces,
        new Decimal(revision.estimate.taxRate.toString()),
        new Decimal(revision.estimate.customerTaxRate.toString()),
      );
    await tx.estimate.update({
      where: { id: revision.estimateId },
      data: {
        ...totals,
        units: persistedPieces.reduce((sum, piece) => sum + piece.qty, 0),
      },
    });
    await tx.estimateRevision.updateMany({
      where: {
        installationJobId: revision.installationJobId,
        id: { not: revision.id },
        status: EstimateRevisionStatus.APPROVED,
      },
      data: { status: EstimateRevisionStatus.SUPERSEDED },
    });
    await tx.estimateRevision.update({
      where: { id: revision.id },
      data: {
        status: EstimateRevisionStatus.APPROVED,
        approvedAt: new Date(),
        appliedAt: new Date(),
      },
    });
    await tx.eventLog.create({
      data: {
        action: 'UPDATE',
        entityType: 'EstimateRevision',
        entityId: revision.id,
        userId: actorId,
        message: `Estimate revision v${revision.version} approved and applied to Estimate #${revision.estimate.number}.`,
      },
    });
  }

  async customerDecision(
    jobId: number,
    dto: InstallationApprovalDto,
    user: AuthUser,
  ) {
    const job = await this.findJob(jobId, user);
    if (job.estimate.idUser !== user.id) {
      throw new BadRequestException(
        'Only the estimate owner can approve this quote.',
      );
    }

    const decidedQuoteId = await this.withAgreementJobTransaction(jobId, async (tx) => {
      const { quote, revision: materialRevision } = await this.reviewedQuote(
        jobId, dto.reviewToken, user, InstallationQuoteStatus.PENDING_CUSTOMER_APPROVAL, tx,
      );

      await tx.installationQuoteApproval.create({
        data: {
          quoteId: quote.id,
          stage: InstallationApprovalStage.CUSTOMER,
          decision: dto.decision,
          comment: dto.comment?.trim() || null,
          actorId: user.id,
        },
      });

      const approved = dto.decision === InstallationApprovalDecision.APPROVED;
      if (materialRevision) {
        if (approved) {
          await this.applyEstimateRevision(materialRevision.id, user.id, tx);
        } else {
          await tx.estimateRevision.update({
            where: { id: materialRevision.id },
            data: {
              status: EstimateRevisionStatus.REJECTED,
              rejectedAt: new Date(),
            },
          });
        }
      }
      if (approved) {
        await tx.installationQuote.updateMany({
          where: {
            jobId,
            id: { not: quote.id },
            status: InstallationQuoteStatus.APPROVED,
          },
          data: { status: InstallationQuoteStatus.SUPERSEDED },
        });
      }

      await tx.installationQuote.update({
        where: { id: quote.id },
        data: {
          status: approved
            ? InstallationQuoteStatus.APPROVED
            : InstallationQuoteStatus.REJECTED,
          approvedAt: approved ? new Date() : null,
        },
      });

      const permit = await tx.installationPermit.findUnique({
        where: { jobId },
      });
      const [estimate, paidInstallation, paidInstallationBalance, progress] =
        await Promise.all([
          tx.estimate.findFirst({
            where: { installationJob: { id: jobId } },
            include: { order: { include: { status: true } }, customerCharges: true,
              user: { select: { dealerMode: true, role: { select: { name: true } } } } },
          }),
          tx.payment.findMany({
            where: {
              installationJobId: jobId,
              type: {
                in: [
                  PaymentType.INSTALLATION_DEPOSIT,
                  PaymentType.INSTALLATION,
                ],
              },
            },
          }),
          tx.payment.findMany({
            where: {
              installationJobId: jobId,
              type: PaymentType.INSTALLATION,
            },
          }),
          tx.installationJob.findUnique({
            where: { id: jobId },
            select: {
              status: true,
              completedAt: true,
              appointments: {
                where: {
                  type: InstallationAppointmentType.INSTALLATION,
                  status: {
                    in: [
                      InstallationAppointmentStatus.ACCEPTED,
                      InstallationAppointmentStatus.COMPLETED,
                    ],
                  },
                },
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: { status: true },
              },
            },
          }),
        ]);
      const paidInstallationTotal = new Decimal(
        paidInstallation.reduce((sum, p) => sum.add(paidPrincipal(p)).add(decimalAmount(p.refundCreditAmount)), new Decimal(0)),
      );
      const installationBalance = calculateInstallationBalance(
        estimate ? discountedInstallationTotal(estimate, { status: 'APPROVED', quotes: [quote], permit }).toString() : quote.total.toString(),
        [paidInstallationTotal],
      );
      const paidInstallationBalanceTotal = new Decimal(
        paidInstallationBalance.reduce((sum, p) => sum.add(paidPrincipal(p)).add(decimalAmount(p.refundCreditAmount)), new Decimal(0)),
      );

      let nextStatus: InstallationJobStatus = InstallationJobStatus.QUOTE_DRAFT;
      if (approved) {
        if (!estimate?.order) {
          nextStatus = resolveApprovedPreOrderStage(permit, Boolean(estimate?.paymentPlanSnapshot));
        } else if (
          ['Preparing for pickup', 'Ready to pick up', 'Delivered'].includes(
            estimate.order.status.name,
          ) ||
          paidInstallationBalanceTotal.gt(0)
        ) {
          nextStatus = installationBalance.gt(0)
            ? InstallationJobStatus.INSTALLATION_PAYMENT_PENDING
            : progress?.status === InstallationJobStatus.IN_PROGRESS
              ? InstallationJobStatus.IN_PROGRESS
              : progress?.completedAt ||
                  progress?.appointments[0]?.status ===
                    InstallationAppointmentStatus.COMPLETED
                ? InstallationJobStatus.COMPLETED
                : progress?.appointments[0]?.status ===
                    InstallationAppointmentStatus.ACCEPTED
                  ? InstallationJobStatus.SCHEDULED
                  : InstallationJobStatus.INSTALLATION_PAID;
        } else {
          nextStatus = InstallationJobStatus.MATERIAL_PAID;
        }
      }

      await tx.installationJob.update({
        where: { id: jobId },
        data: { status: nextStatus },
      });
      return quote.id;
    }, { installmentNotices: { notifications: this.notifications } });
    const result = await this.findJob(jobId, user);
    if (isInstallationCanceled(result) || result.quotes[0]?.id !== decidedQuoteId) return result;
    await this.notifyInstallationAdmins({
      jobId,
      message: `The project owner ${dto.decision === InstallationApprovalDecision.APPROVED ? 'approved' : 'rejected'} the installation quote for Estimate #${result.estimate.number}.`,
      actionLabel: 'Review project',
      dedupeKey: `installation:${jobId}:quote:${decidedQuoteId}:customer:${dto.decision}:admin`,
      actorId: user.id,
    });
    return result;
  }

  private async permitChangeAvailable(
    job: Prisma.InstallationJobGetPayload<{ include: typeof jobInclude }>,
    db: PrismaTransactionClient,
  ) {
    if (!canChangePermitResponsibility(job)) return false;
    // Consultar recibos y revisiones solo para candidatos. Un intento cancelado
    // puede conservar un abono anterior aunque ya no haya sesión activa.
    const estimate = await db.estimate.findUnique({
      where: { id: job.estimateId },
      select: {
        materialRevisions: { where: { activeSlot: 1 }, select: { id: true }, take: 1 },
        payments: { where: { type: { not: PaymentType.INSTALLATION_DEPOSIT } }, select: paymentReceiptCount },
      },
    });
    return Boolean(estimate && !estimate.materialRevisions?.length &&
      !estimate.payments.some(p => p._count?.receipts > 0));
  }

  private async configuredPermitFee(tx: PrismaTransactionClient) {
    const parameter = await tx.globalParameter.findUnique({
      where: { key: GlobalParameterKey.INSTALLATION_PERMIT_FEE },
    });
    if (!parameter || new Decimal(parameter.value.toString()).lte(0)) {
      throw new BadRequestException('Configure a positive Installation Permit Fee before requesting a permit.');
    }
    return parameter.value;
  }

  async changePermitResponsibility(jobId: number, dto: ChangePermitResponsibilityDto, user: AuthUser) {
    if (user.role?.name !== 'admin') throw new ForbiddenException('Only administrators can change permit responsibility.');
    const reason = dto.reason?.trim();
    if (!reason || reason.length > 120) throw new BadRequestException('Enter a reason for changing permit responsibility.');

    // La firma, los pagos y las revisiones toman el mismo bloqueo del estimado.
    // El cierre de esta transacción sincroniza las cuotas y los acuerdos vigentes.
    await this.withAgreementJobTransaction(jobId, async tx => {
      const job = await this.getJobRecord(jobId, tx);
      if (!job) throw new NotFoundException('Installation job not found.');
      if (job.quotes[0]?.id !== dto.expectedQuoteId || dto.permitRequested !== !job.permit ||
          !await this.permitChangeAvailable(job, tx)) {
        throw new ConflictException('Permit responsibility cannot be changed at this stage. Refresh the installation.');
      }

      // Sin permiso de la empresa, se utiliza el mismo estado que al elegir
      // gestión independiente en la solicitud original.
      let permit = null;
      if (job.permit) {
        await tx.installationPermit.delete({ where: { jobId } });
      } else {
        permit = await tx.installationPermit.create({ data: {
          jobId, status: InstallationPermitStatus.PAYMENT_PENDING,
          permitFeeSnapshot: await this.configuredPermitFee(tx),
        } });
      }
      // Hasta la aprobación, cambiar el permiso no debe adelantar la cita,
      // la toma de medidas ni la revisión al siguiente cobro.
      if (job.quotes[0].status === InstallationQuoteStatus.APPROVED) {
        const status = resolveApprovedPreOrderStage(permit, Boolean(job.estimate.paymentPlanSnapshot));
        if (status !== job.status) await tx.installationJob.update({ where: { id: jobId }, data: { status } });
      } else {
        // En un borrador reabierto, la sincronización normal espera la aprobación.
        // No mostrar cuotas calculadas con el permiso anterior en un intento cancelado.
        await discardUnpaidInstallmentCalculation(tx, job.estimateId, job.estimate.paymentPlanSnapshot);
      }
      await tx.eventLog.create({ data: {
        action: 'UPDATE', entityType: 'InstallationJob', entityId: jobId, userId: user.id,
        message: `Permit responsibility: ${permit ? 'customer to company' : 'company to customer'}. ${reason}`,
        tempLog: { create: {
          before: { permitFee: job.permit?.permitFeeSnapshot.toString() ?? null, notes: job.permit?.notes ?? null },
          after: { permitFee: permit?.permitFeeSnapshot.toString() ?? null },
          meta: { quoteId: dto.expectedQuoteId },
        } },
      } });
    });
    return this.findJob(jobId, user);
  }

  async updatePermit(
    jobId: number,
    dto: UpdateInstallationPermitDto,
    user: AuthUser,
  ) {
    if (!isPrivileged(user)) {
      throw new BadRequestException(
        'Only company staff can update permit processing.',
      );
    }
    const job = await this.findJob(jobId, user);

    await this.withAgreementJobTransaction(jobId, async (tx) => {
      // Recheck under the same estimate lock used by cancelInstallation.
      const current = await tx.installationJob.findUnique({
        where: { id: jobId },
        select: { estimateId: true, status: true, canceledAt: true, completedAt: true },
      });
      if (!current) throw new NotFoundException('Installation job not found.');
      if (isInstallationCanceled(current)) {
        throw new ConflictException('This installation was canceled. Permit information is read-only.');
      }
      await assertNoPendingMaterialRevision(tx, current.estimateId);
      const permit = await tx.installationPermit.findUnique({
        where: { jobId },
      });
      if (!permit)
        throw new BadRequestException(
          'This installation did not request a permit.',
        );
      const estimate = await tx.estimate.findFirst({
        where: { installationJob: { id: jobId } }, include: { order: { select: installationOrderSelect } },
      });
      const usesPaymentPlan = Boolean(estimate?.paymentPlanSnapshot);
      const materialPayment = await tx.payment.findFirst({
        where: {
          installationJobId: jobId,
          type: { in: [PaymentType.MATERIAL, PaymentType.INSTALLMENT] },
          OR: [
            { status: PaymentStatus.PAID },
            { stripeSessionId: { not: null } },
          ],
        },
        select: { id: true },
      });
      if (materialPayment && !usesPaymentPlan) {
        throw new BadRequestException(
          'Permit status and City Fee are frozen after material checkout starts.',
        );
      }
      if (
        dto.status === InstallationPermitStatus.PAYMENT_PENDING ||
        dto.status === InstallationPermitStatus.PAID
      ) {
        throw new BadRequestException(
          'Permit payment status is controlled by checkout.',
        );
      }
      if (!usesPaymentPlan && permit.status === InstallationPermitStatus.PAYMENT_PENDING) {
        throw new BadRequestException(
          'The Permit Fee must be paid before permit processing begins.',
        );
      }

      const allowedPermitTransitions: Record<
        InstallationPermitStatus,
        InstallationPermitStatus[]
      > = {
        [InstallationPermitStatus.PAYMENT_PENDING]: usesPaymentPlan ? [InstallationPermitStatus.SUBMITTED] : [],
        [InstallationPermitStatus.PAID]: [
          InstallationPermitStatus.PAID,
          InstallationPermitStatus.SUBMITTED,
        ],
        [InstallationPermitStatus.SUBMITTED]: [
          InstallationPermitStatus.SUBMITTED,
          InstallationPermitStatus.CHANGES_REQUIRED,
          InstallationPermitStatus.APPROVED,
          InstallationPermitStatus.REJECTED,
        ],
        [InstallationPermitStatus.CHANGES_REQUIRED]: [
          InstallationPermitStatus.CHANGES_REQUIRED,
          InstallationPermitStatus.SUBMITTED,
          InstallationPermitStatus.REJECTED,
        ],
        [InstallationPermitStatus.APPROVED]: [
          InstallationPermitStatus.APPROVED,
        ],
        [InstallationPermitStatus.REJECTED]: [
          InstallationPermitStatus.REJECTED,
          InstallationPermitStatus.SUBMITTED,
        ],
      };
      if (!allowedPermitTransitions[permit.status].includes(dto.status)) {
        throw new BadRequestException(
          `Permit cannot move from ${permit.status} to ${dto.status}.`,
        );
      }
      if (
        dto.cityFee !== undefined &&
        dto.status !== InstallationPermitStatus.APPROVED
      ) {
        throw new BadRequestException(
          'City Fee can only be entered when the permit is approved.',
        );
      }
      const cityFee = dto.cityFee === undefined ? permit.cityFee : dto.cityFee;
      if (
        dto.status === InstallationPermitStatus.APPROVED &&
        (cityFee == null ||
          !Number.isFinite(Number(cityFee)) ||
          Number(cityFee) < 0)
      ) {
        throw new BadRequestException(
          'A valid City Fee is required when the permit is approved.',
        );
      }

      const statusChanged = dto.status !== permit.status;
      const notes =
        dto.notes === undefined ? permit.notes : dto.notes?.trim() || null;
      const cityFeeChanged =
        dto.cityFee !== undefined &&
        (permit.cityFee == null ||
          !new Decimal(permit.cityFee.toString()).equals(dto.cityFee));
      if (usesPaymentPlan && cityFeeChanged) {
        const openCheckout = await tx.payment.findFirst({
          where: { idEst: estimate!.id, status: PaymentStatus.PENDING, stripeSessionId: { not: null } },
          select: { id: true },
        });
        if (openCheckout) throw new ConflictException('Cancel the open checkout before changing the City Fee.');
      }
      // Un reintento idéntico no cambia fechas, estado del trabajo ni notificaciones.
      if (
        !statusChanged &&
        !cityFeeChanged &&
        (notes ?? '') === (permit.notes ?? '')
      )
        return null;

      const updated = await tx.installationPermit.update({
        where: { jobId },
        data: {
          status: dto.status,
          ...(dto.cityFee !== undefined ? { cityFee: dto.cityFee } : {}),
          ...(dto.notes !== undefined ? { notes } : {}),
          ...(statusChanged && dto.status === InstallationPermitStatus.SUBMITTED
            ? { submittedAt: new Date() }
            : {}),
          ...(statusChanged && dto.status === InstallationPermitStatus.APPROVED
            ? { approvedAt: new Date() }
            : {}),
        },
      });

      const quote = await tx.installationQuote.findFirst({
        where: { jobId, status: InstallationQuoteStatus.APPROVED },
        orderBy: { version: 'desc' },
      });
      // El permiso no debe reabrir una instalación terminada, tampoco en órdenes antiguas.
      if (!usesPaymentPlan && !isInstallationCompleted({ ...current, estimate })) {
        const nextJobStatus = updated.status === InstallationPermitStatus.APPROVED &&
          updated.cityFee != null && quote
            ? InstallationJobStatus.MATERIAL_PAYMENT_PENDING
            : InstallationJobStatus.PERMIT_PROCESSING;
        await tx.installationJob.update({ where: { id: jobId }, data: { status: nextJobStatus } });
      }
      return {
        updatedAt: updated.updatedAt,
        hasOrder: Boolean(estimate?.order),
        materialPending: usesPaymentPlan
          ? job.status === InstallationJobStatus.MATERIAL_PAYMENT_PENDING
          : updated.status === InstallationPermitStatus.APPROVED && updated.cityFee != null && Boolean(quote),
      };
    }, {
      installmentNotices: {
        notifications: this.notifications,
        status: async (change, db) => {
          if (!change) return undefined;
          const permitMessage = `Permit status for Estimate #${job.estimate.number} changed to ${dto.status.toLowerCase().replaceAll('_', ' ')}.`;
          const cityFeeDue = !change.hasOrder && (await getPaymentSchedule(db, job.estimateId))?.next?.kind === 'CITY_FEE';
          const openMaterial = !change.hasOrder && change.materialPending;
          const message = cityFeeDue ? `City Fee for Estimate #${job.estimate.number} is ready for review and payment.` : permitMessage;
          return {
            recipientId: job.estimate.idUser, actorId: user.id, message, changedMessage: permitMessage,
            actionLabel: cityFeeDue ? 'Review City Fee' : openMaterial ? 'Open payment' : 'View permit',
            actionUrl: cityFeeDue || openMaterial ? `/estimates/${job.estimateId}/edit` : `/installations/${jobId}`,
            dedupeKey: `installation:${jobId}:permit:${change.updatedAt.toISOString()}:owner`,
          };
        },
      },
    });
    return this.findJob(jobId, user);
  }

  async proposeAppointment(
    jobId: number,
    dto: ProposeInstallationAppointmentDto,
    user: AuthUser,
  ) {
    const { replaceAppointmentId } = dto;
    if (replaceAppointmentId !== undefined) {
      if (user.role?.name !== 'admin') {
        throw new ForbiddenException('Only administrators can replace a pending remeasurement proposal.');
      }
      if (dto.type !== InstallationAppointmentType.REMEASUREMENT) {
        throw new BadRequestException('Only a pending remeasurement proposal can be replaced.');
      }
    }
    if (!isPrivileged(user)) {
      throw new BadRequestException(
        'Only company staff can propose appointment dates.',
      );
    }
    const job = await this.findJob(jobId, user);
    const installation = dto.type === InstallationAppointmentType.INSTALLATION;

    const startsAt = new Date(dto.startsAt);
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    if (endsAt && endsAt <= startsAt) {
      throw new BadRequestException('Appointment end must be after its start.');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${job.estimateId} FOR UPDATE`;
      // Cancellation takes the same lock and can leave the estimate active.
      const current = await tx.installationJob.findUnique({
        where: { id: jobId },
        select: {
          ...appointmentJobSelect,
          estimate: {
            select: {
              ...appointmentJobSelect.estimate.select,
              order: {
                select: { ...installationOrderSelect, deliveries: installation && { select: { type: true, status: true, payment: true } } },
              },
            },
          },
        },
      });
      if (!current || current.estimateId !== job.estimateId) {
        throw new NotFoundException('Installation job not found.');
      }
      await this.assertAccess(current, user);
      if (!isInstallationCanceled(current) && current.status === job.status) {
        if (!installation && current.status === InstallationJobStatus.DEPOSIT_PAYMENT_PENDING) {
          throw new BadRequestException('The installation deposit must be paid before scheduling remeasurement.');
        }
        if (installation && current.status === InstallationJobStatus.INSTALLATION_PAYMENT_PENDING) {
          throw new BadRequestException('Installation must be paid before scheduling its appointment.');
        }
      }
      assertAppointmentStage(current, dto.type);
      if (installation) {
        await assertScheduleMilestone(tx, job.estimateId, 'INSTALL');
        if (!deliveryCoveredForScheduling(current.estimate.order?.deliveries ?? [])) {
          throw new BadRequestException(
            'The delivery charge must be paid before scheduling installation.',
          );
        }
      }
      const activeAppointments = await tx.installationAppointment.findMany({
        where: {
          jobId,
          type: dto.type,
          status: {
            in: [
              InstallationAppointmentStatus.PROPOSED,
              InstallationAppointmentStatus.ACCEPTED,
              InstallationAppointmentStatus.RESCHEDULE_REQUESTED,
            ],
          },
        },
        select: { id: true, status: true, startsAt: true },
      });
      const blockingAppointment = activeAppointments.find(
        (item) =>
          item.status === InstallationAppointmentStatus.PROPOSED ||
          item.status === InstallationAppointmentStatus.ACCEPTED,
      );
      if (replaceAppointmentId !== undefined) {
        // Responding takes the same estimate lock. Never replace a newer proposal or an accepted date.
        if (current.status !== InstallationJobStatus.MEASUREMENT_SCHEDULING ||
            activeAppointments.length !== 1 || blockingAppointment?.id !== replaceAppointmentId ||
            blockingAppointment.status !== InstallationAppointmentStatus.PROPOSED) {
          throw new ConflictException(PROPOSAL_NOT_PENDING);
        }
        if (!(startsAt.getTime() > Date.now()) || startsAt.getTime() === blockingAppointment.startsAt.getTime()) {
          throw new BadRequestException('Choose a different future date or time for remeasurement.');
        }
        const replaced = await tx.installationAppointment.updateMany({
          where: { id: replaceAppointmentId, jobId, type: dto.type, status: InstallationAppointmentStatus.PROPOSED },
          data: { status: InstallationAppointmentStatus.SUPERSEDED },
        });
        if (replaced.count !== 1) throw new ConflictException(PROPOSAL_NOT_PENDING);
        await this.notifications.retireAppointmentProposal(tx, current.estimate.idUser, jobId, replaceAppointmentId);
      } else if (blockingAppointment) {
        const currentState =
          blockingAppointment.status === InstallationAppointmentStatus.PROPOSED
            ? 'A date is already awaiting the project owner response.'
            : 'The current appointment has already been accepted.';
        throw new ConflictException(
          `${currentState} A new date can only be proposed after the project owner requests rescheduling.`,
        );
      } else {
        await tx.installationAppointment.updateMany({
          where: {
            jobId,
            type: dto.type,
            status: InstallationAppointmentStatus.RESCHEDULE_REQUESTED,
          },
          data: { status: InstallationAppointmentStatus.SUPERSEDED },
        });
      }
      const createdAppointment = await tx.installationAppointment.create({
        data: {
          jobId,
          type: dto.type,
          startsAt,
          endsAt,
          note: dto.note?.trim() || null,
          proposedById: user.id,
        },
      });
      await tx.installationJob.update({
        where: { id: jobId },
        data: {
          status:
            dto.type === InstallationAppointmentType.REMEASUREMENT
              ? InstallationJobStatus.MEASUREMENT_SCHEDULING
              : InstallationJobStatus.SCHEDULING,
        },
      });
      const appointmentLabel = installation ? 'Installation' : 'Remeasurement';
      await this.notifications.createAndSend({
        recipientId: current.estimate.idUser,
        actorId: user.id,
        message: replaceAppointmentId !== undefined
          ? `Remeasurement date updated for Estimate #${current.estimate.number}. Please review the new proposal.`
          : `${appointmentLabel} date proposed for Estimate #${current.estimate.number}.`,
        actionUrl: `/installations/${jobId}`,
        actionLabel: 'Respond to schedule',
        dedupeKey: `installation:${jobId}:appointment:${createdAppointment.id}:proposed:owner`,
      }, tx);
    }, INSTALLATION_TRANSACTION_OPTIONS);
    return this.findJob(jobId, user);
  }

  async respondAppointment(
    appointmentId: number,
    dto: RespondInstallationAppointmentDto,
    user: AuthUser,
  ) {
    const appointment = await this.prisma.installationAppointment.findUnique({
      where: { id: appointmentId },
      select: {
        jobId: true,
        job: { select: { estimateId: true, estimate: { select: { idUser: true } } } },
      },
    });
    if (!appointment || appointment.job.estimate.idUser !== user.id) {
      throw new NotFoundException('Installation appointment not found.');
    }

    const { jobId, job: { estimateId } } = appointment;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
      const current = await tx.installationAppointment.findUnique({
        where: { id: appointmentId },
        select: {
          jobId: true,
          type: true,
          status: true,
          proposedById: true,
          job: { select: appointmentJobSelect },
        },
      });
      if (!current || current.jobId !== jobId || current.job.estimateId !== estimateId ||
          current.job.estimate.idUser !== user.id) {
        throw new NotFoundException('Installation appointment not found.');
      }
      assertAppointmentStage(current.job, current.type);
      if (current.status !== InstallationAppointmentStatus.PROPOSED) {
        throw new ConflictException(PROPOSAL_NOT_PENDING);
      }
      const accepted = dto.response === InstallationAppointmentResponse.ACCEPT;
      const response = await tx.installationAppointment.updateMany({
        where: { id: appointmentId, jobId, status: InstallationAppointmentStatus.PROPOSED },
        data: {
          status: accepted
            ? InstallationAppointmentStatus.ACCEPTED
            : InstallationAppointmentStatus.RESCHEDULE_REQUESTED,
          responseNote: dto.note?.trim() || null,
          respondedById: user.id,
          respondedAt: new Date(),
        },
      });
      if (response.count !== 1) throw new ConflictException(PROPOSAL_NOT_PENDING);
      const remeasurement = current.type === InstallationAppointmentType.REMEASUREMENT;
      await tx.installationJob.update({
        where: { id: jobId },
        data: {
          status: accepted
            ? remeasurement
              ? InstallationJobStatus.MEASUREMENT_SCHEDULED
              : InstallationJobStatus.SCHEDULED
            : remeasurement
              ? InstallationJobStatus.MEASUREMENT_SCHEDULING
              : InstallationJobStatus.SCHEDULING,
        },
      });

      const notice = {
        message: `The project owner ${accepted ? 'accepted' : 'requested a new date for'} the ${remeasurement ? 'remeasurement' : 'installation'} appointment for Estimate #${current.job.estimate.number}.`,
        actionUrl: `/installations/${jobId}`,
        actionLabel: 'Review response',
        dedupeKey: `installation:${jobId}:appointment:${appointmentId}:response:${dto.response}`,
      };
      await this.notifications.createAndSend({
        ...notice, recipientId: current.proposedById, actorId: user.id,
      }, tx);
      await this.notifications.createAndSendToRoles(
        ['admin'],
        { ...notice, dedupeKey: `${notice.dedupeKey}:admin` },
        { excludeUserIds: [current.proposedById, user.id], db: tx },
      );
    }, INSTALLATION_TRANSACTION_OPTIONS);
    return this.findJob(jobId, user);
  }

  async startJob(jobId: number, user: AuthUser) {
    if (!isPrivileged(user)) {
      throw new BadRequestException(
        'Only company staff can start an installation.',
      );
    }
    const job = await this.findJob(jobId, user);
    assertInstallationNotCompleted(job);
    if (job.status !== InstallationJobStatus.SCHEDULED) {
      throw new BadRequestException(
        'Installation requires an accepted schedule before it can start.',
      );
    }
    const order = job.estimate.order;
    if (!order) {
      throw new BadRequestException(
        'The material order is required before installation can start.',
      );
    }
    assertStartDelivery(order);

    const approvedQuote = job.quotes.find(
      (quote) => quote.status === InstallationQuoteStatus.APPROVED,
    );
    if (!approvedQuote) {
      throw new BadRequestException('No approved installation quote exists.');
    }
    const paymentSchedule = await assertScheduleMilestone(this.prisma, job.estimateId, 'INSTALL');
    if (!paymentSchedule && !legacyStartCovered(job, approvedQuote)) {
      throw new BadRequestException(
        'Installation must be fully paid before work can start.',
      );
    }

    await this.withAgreementJobTransaction(jobId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${order.id} FOR UPDATE`;
      const current = await this.requireActiveInstallation(jobId, tx, 'start');
      const currentPermit = await tx.installationPermit.findUnique({ where: { jobId } });
      if (currentPermit && currentPermit.status !== InstallationPermitStatus.APPROVED) {
        throw new BadRequestException('The company-managed permit must be approved before installation can start.');
      }
      this.assertInstallationStage(current, job);
      const deliveryOverride = assertStartDelivery(current.estimate.order);
      await assertScheduleMilestone(tx, job.estimateId, 'INSTALL');
      const inProgress = await tx.orderStatus.findUnique({
        where: { name: 'Installation in progress' },
      });
      if (!inProgress) {
        throw new Error(
          'Order status "Installation in progress" is not seeded.',
        );
      }
      await tx.order.update({
        where: { id: order.id },
        data: { statusId: inProgress.id, updateStatus: new Date() },
      });
      if (
        deliveryOverride &&
        deliveryOverride.status !== DeliveryStatus.COMPLETED
      ) {
        await tx.orderDelivery.update({
          where: { id: deliveryOverride.id },
          data: {
            status: DeliveryStatus.COMPLETED,
            completedAt: new Date(),
          },
        });
      }
      await tx.installationJob.update({
        where: { id: jobId },
        data: { status: InstallationJobStatus.IN_PROGRESS },
      });
      await tx.eventLog.create({
        data: {
          action: 'START',
          entityType: 'InstallationJob',
          entityId: jobId,
          userId: user.id,
          message: `Installation started for Order #${order.number}.`,
        },
      });
    });
    const result = await this.findJob(jobId, user);
    await this.notifyInstallationOwner({
      ownerId: result.estimate.idUser,
      actorId: user.id,
      jobId,
      message: `Installation started for Order #${result.estimate.order?.number}.`,
      actionLabel: 'Open order',
      actionUrl: `/orders/${result.estimate.order?.id}`,
      dedupeKey: `installation:${jobId}:started:owner`,
    });
    return result;
  }

  async completeJob(jobId: number, user: AuthUser) {
    if (!isPrivileged(user)) {
      throw new BadRequestException(
        'Only company staff can complete an installation.',
      );
    }
    const job = await this.findJob(jobId, user);
    assertInstallationNotCompleted(job);
    if (
      job.status !== InstallationJobStatus.IN_PROGRESS ||
      job.estimate.order?.status.name !== 'Installation in progress'
    ) {
      if (job.estimate.order?.status.name === 'Installation in progress') throw installationStageChanged();
      throw new BadRequestException(
        'Only an installation in progress can be marked Installed.',
      );
    }
    await this.withAgreementJobTransaction(jobId, async (tx) => {
      const current = await this.requireActiveInstallation(jobId, tx, 'complete');
      this.assertInstallationStage(current, job);
      const installed = await tx.orderStatus.findUnique({
        where: { name: 'Installed' },
      });
      if (!installed) {
        throw new Error('Order status "Installed" is not seeded.');
      }
      await tx.installationAppointment.updateMany({
        where: {
          jobId,
          type: InstallationAppointmentType.INSTALLATION,
          status: InstallationAppointmentStatus.ACCEPTED,
        },
        data: { status: InstallationAppointmentStatus.COMPLETED },
      });
      await tx.installationJob.update({
        where: { id: jobId },
        data: {
          status: InstallationJobStatus.COMPLETED,
          completedAt: new Date(),
        },
      });
      await tx.order.update({
        where: { id: job.estimate.order!.id },
        data: { statusId: installed.id, updateStatus: new Date() },
      });
      await tx.eventLog.create({
        data: {
          action: 'COMPLETE',
          entityType: 'InstallationJob',
          entityId: jobId,
          userId: user.id,
          message: `Installation completed for Order #${job.estimate.order!.number}.`,
        },
      });
    }, {
      installmentNotices: {
        notifications: this.notifications,
        status: () => ({
          recipientId: job.estimate.idUser, actorId: user.id,
          message: `Installation completed for Order #${job.estimate.order!.number}.`,
          changedMessage: `The status of your order #${job.estimate.order!.number} has changed to "Installed".`,
          actionLabel: 'Open order', actionUrl: `/orders/${job.estimate.order!.id}`,
          dedupeKey: `installation:${jobId}:completed:owner`,
        }),
      },
    });
    return this.findJob(jobId, user);
  }

  async refreshUnpaidDealerMeasurements(
    estimateId: number,
    tx: PrismaTransactionClient,
  ): Promise<void> {
    const job = await tx.installationJob.findUnique({
      where: { estimateId },
      include: jobInclude,
    });
    if (!job?.dealerMeasurementsAcceptedAt || isInstallationCanceled(job)) return;
    assertInstallationNotCompleted(job);
    if (!canEditUnpaidWaivedInstallation(job)) {
      throw new BadRequestException('This installation is locked for estimate changes.');
    }
    if (!job.estimate.pieces.length) {
      throw new BadRequestException('Remove installation before deleting every estimate piece.');
    }

    const retainedIds: number[] = [];
    for (const piece of job.estimate.pieces) {
      for (let unitIndex = 1; unitIndex <= piece.qty; unitIndex += 1) {
        const data = {
          ...this.measurementCreateFromPiece(piece, unitIndex),
          status: InstallationMeasurementStatus.COMPLETED,
          measuredById: null,
          measuredAt: null,
        };
        const measurement = await tx.installationMeasurement.upsert({
          where: { jobId_pieceId_unitIndex: { jobId: job.id, pieceId: piece.id, unitIndex } },
          create: { jobId: job.id, ...data },
          update: data,
        });
        retainedIds.push(measurement.id);
      }
    }
    await tx.installationMeasurement.deleteMany({
      where: { jobId: job.id, id: { notIn: retainedIds } },
    });

    // El precio todavía no se ha pagado. Actualiza la propuesta sin atribuir
    // una aprobación nueva ni volver a exigir depósito o visita de remedición.
    const quoteId = job.quotes[0].id;
    await tx.installationQuote.update({
      where: { id: quoteId }, data: { status: InstallationQuoteStatus.DRAFT },
    });
    await this.rebuildAutomaticLines(job.id, quoteId, tx);
    const quote = await this.recalculateQuoteTotals(quoteId, tx);
    const lineCount = await tx.installationQuoteLine.count({ where: { quoteId } });
    if (!lineCount || new Decimal(quote.total.toString()).lte(0)) {
      throw new BadRequestException('No installation price could be calculated. Review the installation-service mappings.');
    }
    await tx.installationQuote.update({
      where: { id: quoteId },
      data: { status: InstallationQuoteStatus.APPROVED, needsRecalculation: false },
    });
  }

  // Adaptadores internos: reutilizan el guardado/las reglas existentes. No exponen rutas ni cambian permisos.
  materialRevisionPieceInput(piece: RevisionPieceRecord, qty = piece.qty) {
    return this.pieceInputFromPersisted(piece, qty);
  }

  materialRevisionPricing(calculated: CalculatedPieceCombined, tx: PrismaTransactionClient) {
    return this.calculatedRevisionSnapshot(calculated, tx);
  }

  persistMaterialRevisionPiece(estimateId: number, input: CreatePieceDto, pricing: RevisionPiecePricingSnapshot,
    tx: PrismaTransactionClient, original?: RevisionPieceRecord, frozenEnergy?: FrozenPieceEnergy) {
    return this.saveRevisionPiece(estimateId, input, pricing, input.qty, input.mark.trim(), tx, original, frozenEnergy);
  }

  async stageMaterialRevisionInstallation(
    estimateId: number,
    changes: Array<{ key: string; piece: RevisionPieceRecord; original?: RevisionPieceRecord; removed?: boolean }>,
    actorId: number,
    tx: PrismaTransactionClient,
    prepared?: any,
  ) {
    const job = await tx.installationJob.findUnique({
      where: { estimateId },
      include: {
        estimate: { select: { order: { select: installationOrderSelect } } },
        measurements: true, quotes: { orderBy: { version: 'desc' }, take: 1, include: { lines: true, coverageSnapshot: true } },
      },
    });
    if (!job || isInstallationCanceled(job)) return null;
    assertInstallationNotCompleted(job);
    const changedMeasurementIds: number[] = [];
    const removedMeasurementIds: number[] = [];
    const measurementKeys = new Map<number, string>();
    const measurementIds = new Map<string, number>();
    for (const change of changes) {
      const removed = job.measurements.filter(measurement =>
        measurement.pieceId === change.piece.id &&
        (change.removed || measurement.unitIndex > change.piece.qty));
      for (const measurement of removed) {
        // Las mediciones pueden estar citadas por revisiones/cotizaciones anteriores.
        // Se retiran de las unidades actuales conservando ese historial.
        await tx.installationMeasurement.update({ where: { id: measurement.id }, data: { pieceId: null } });
        removedMeasurementIds.push(measurement.id);
      }
      if (change.removed) continue;
      for (let unitIndex = 1; unitIndex <= change.piece.qty; unitIndex++) {
        const original = job.measurements.find(m => m.pieceId === change.piece.id && m.unitIndex === unitIndex);
        const data = this.measurementCreateFromPiece(change.piece, unitIndex);
        const previousMark = change.original?.mark?.trim() ?? '';
        const automaticLabel = !original || ['', previousMark,
          `${previousMark} (${unitIndex}/${change.original?.qty ?? change.piece.qty})`.trim(),
        ].includes(original.label?.trim() ?? '');
        // Cantidad/etiqueta no deben sobrescribir medidas de campo conservadas de una revisión rechazada.
        const changed = !original || !change.original ||
          change.original.idProd !== change.piece.idProd ||
          change.original.idSyst !== change.piece.idSyst || change.original.idConf !== change.piece.idConf ||
          didInstallationMeasurementPricingInputChange(this.measurementCreateFromPiece(change.original, unitIndex), data);
        const saved = original
          ? await tx.installationMeasurement.update({
              where: { id: original.id },
              data: changed
                ? { ...data, ...(automaticLabel ? {} : { label: original.label }), measuredAt: null, measuredById: null }
                : { ...(automaticLabel ? { label: data.label } : {}), sourceSnapshot: data.sourceSnapshot },
            })
          : await tx.installationMeasurement.create({ data: { jobId: job.id, ...data } });
        const key = `${change.key}:${unitIndex}`;
        measurementKeys.set(saved.id, key);
        measurementIds.set(key, saved.id);
        if (changed) changedMeasurementIds.push(saved.id);
      }
    }
    if (!changedMeasurementIds.length && !removedMeasurementIds.length) return null;
    if (prepared === null) throw new ConflictException('The installation units changed after this revision was prepared. No changes were applied.');
    const quote = await this.ensureDraftQuote(job.id, actorId, tx, true);
    let nextStatus = [InstallationJobStatus.MEASUREMENT_SCHEDULING, InstallationJobStatus.MEASUREMENT_SCHEDULED,
      InstallationJobStatus.MEASUREMENT_PENDING, InstallationJobStatus.DEPOSIT_PAYMENT_PENDING].includes(job.status as any)
      ? job.status : changedMeasurementIds.length ? InstallationJobStatus.MEASUREMENT_PENDING : InstallationJobStatus.QUOTE_DRAFT;
    if (prepared) {
      // Aprobación/firma: aplica exclusivamente los importes guardados, nunca las tarifas del día.
      const snapshot = prepared.quote;
      const data: any = {};
      for (const key of ['baseSubtotal', 'adjustedSubtotal', 'serviceMinimumAdjustment', 'minimumAdjustment', 'installationSurcharge', 'total'])
        data[key] = new Prisma.Decimal(String(snapshot[key] ?? 0));
      data.serviceMinimumsSnapshot = snapshot.serviceMinimumsSnapshot ?? Prisma.JsonNull;
      data.providerCostSnapshot = snapshot.providerCostSnapshot ?? Prisma.DbNull;
      data.profileRateAdjustmentsSnapshot = snapshot.profileRateAdjustmentsSnapshot ?? Prisma.DbNull;
      data.needsRecalculation = false;
      await tx.installationQuote.update({ where: { id: quote.id }, data });
      await tx.installationQuoteLine.deleteMany({ where: { quoteId: quote.id } });
      for (const stored of snapshot.lines ?? []) {
        const { id, quoteId, createdAt, updatedAt, revisionMeasurementKey, ...line } = stored;
        if (removedMeasurementIds.includes(line.measurementId))
          throw new ConflictException('The approved installation still contains a removed unit. Prepare the revision again.');
        if (revisionMeasurementKey && !measurementIds.has(revisionMeasurementKey))
          throw new ConflictException('A revised installation unit could not be linked. No changes were applied.');
        await tx.installationQuoteLine.create({ data: {
          ...line, quoteId: quote.id,
          measurementId: revisionMeasurementKey ? measurementIds.get(revisionMeasurementKey)! : line.measurementId,
          ruleSnapshot: line.ruleSnapshot ?? Prisma.JsonNull,
          timeSnapshot: line.timeSnapshot ?? Prisma.DbNull,
          rateAdjustmentSnapshot: line.rateAdjustmentSnapshot ?? Prisma.DbNull,
        } });
      }
      if (snapshot.coverageSnapshot?.data) await tx.installationQuoteCoverageSnapshot.upsert({
        where: { quoteId: quote.id },
        create: { quoteId: quote.id, data: snapshot.coverageSnapshot.data },
        update: { data: snapshot.coverageSnapshot.data },
      });
      nextStatus = prepared.status;
    } else {
      if (removedMeasurementIds.length) await tx.installationQuoteLine.deleteMany({
        where: { quoteId: quote.id, measurementId: { in: removedMeasurementIds } },
      });
      // Solo se cotizan las unidades nuevas/cambiadas; las demás líneas mantienen sus precios.
      if (changedMeasurementIds.length) await this.rebuildAutomaticLines(job.id, quote.id, tx, changedMeasurementIds);
      await this.recalculateQuoteTotals(quote.id, tx, job.quotes[0]?.serviceMinimumsSnapshot);
    }
    await tx.installationJob.update({ where: { id: job.id }, data: { status: nextStatus } });
    const result = await tx.installationQuote.findUniqueOrThrow({
      where: { id: quote.id }, include: { lines: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }, coverageSnapshot: true },
    });
    return {
      status: nextStatus,
      quote: {
        ...result,
        lines: result.lines.map(line => ({ ...line,
          ...(measurementKeys.has(line.measurementId) ? { revisionMeasurementKey: measurementKeys.get(line.measurementId) } : {}),
        })),
      },
    };
  }

  async refreshAfterEstimateChange(
    estimateId: number,
    actor: AuthUser,
    transaction?: PrismaTransactionClient,
  ): Promise<void> {
    const existingJob = await (transaction ?? this.prisma).installationJob.findUnique({
      where: { estimateId },
      select: { id: true, status: true, canceledAt: true, dealerMeasurementsAcceptedAt: true },
    });
    if (!existingJob || isInstallationCanceled(existingJob) ||
      existingJob.dealerMeasurementsAcceptedAt) {
      return;
    }

    const refresh = async (tx: PrismaTransactionClient) => {
      const estimate = await tx.estimate.findUnique({
        where: { id: estimateId },
        include: {
          pieces: {
            orderBy: { id: 'asc' },
            include: revisionPieceInclude,
          },
        },
      });
      if (!estimate) return;

      const measurements = await tx.installationMeasurement.findMany({
        where: { jobId: existingJob.id, pieceId: { not: null } },
        orderBy: { unitIndex: 'asc' },
      });

      const currentPieceIds = new Set(estimate.pieces.map((piece) => piece.id));
      await tx.installationMeasurement.deleteMany({
        where: {
          jobId: existingJob.id,
          pieceId: { not: null, notIn: [...currentPieceIds] },
        },
      });

      for (const piece of estimate.pieces) {
        const pieceMeasurements = measurements.filter(
          (measurement) => measurement.pieceId === piece.id,
        );

        for (const extra of pieceMeasurements.filter(
          (measurement) => measurement.unitIndex > piece.qty,
        )) {
          await tx.installationMeasurement.delete({ where: { id: extra.id } });
        }

        for (let unitIndex = 1; unitIndex <= piece.qty; unitIndex += 1) {
          const current = pieceMeasurements.find(
            (measurement) => measurement.unitIndex === unitIndex,
          );
          if (!current) {
            await tx.installationMeasurement.create({
              data: {
                jobId: existingJob.id,
                ...this.measurementCreateFromPiece(piece, unitIndex),
              },
            });
          } else if (current.status === InstallationMeasurementStatus.PENDING) {
            await tx.installationMeasurement.update({
              where: { id: current.id },
              data: {
                label:
                  piece.qty > 1
                    ? `${piece.mark} (${unitIndex}/${piece.qty})`
                    : piece.mark,
                sourceSnapshot: this.sourceSnapshot(piece),
                widthIn: piece.width,
                heightIn: piece.height,
                heightLeftIn: piece.heightLeft,
                heightRightIn: piece.heightRight,
                legHeightIn: piece.legHeight,
                sashHeightIn: piece.sashHeight,
                windowHeightIn: piece.windowHeight,
                doorWidthIn: piece.doorWidth,
                doorHeightIn: piece.doorHeight,
                leftSideliteWidthIn: piece.leftSideliteWidth,
                rightSideliteWidthIn: piece.rightSideliteWidth,
                leftPanels: piece.leftPanels,
                rightPanels: piece.rightPanels,
                panelCount: this.panelCountFromPiece(piece),
                horizontalHeights: Array.isArray(piece.horizontalHeights)
                  ? this.jsonValue(piece.horizontalHeights)
                  : Prisma.JsonNull,
                lengthIn:
                  piece.prod.kind === ProductKind.LINEAR_MATERIAL
                    ? piece.width
                    : null,
              },
            });
          }
        }
      }

      const quote = await this.ensureDraftQuote(existingJob.id, actor.id, tx);
      await this.rebuildAutomaticLines(existingJob.id, quote.id, tx);
      await this.recalculateQuoteTotals(quote.id, tx);
      const pendingMeasurements = await tx.installationMeasurement.count({
        where: {
          jobId: existingJob.id,
          status: InstallationMeasurementStatus.PENDING,
        },
      });
      const nextStatus =
        existingJob.status === InstallationJobStatus.DEPOSIT_PAYMENT_PENDING
          ? InstallationJobStatus.DEPOSIT_PAYMENT_PENDING
          : existingJob.status ===
                InstallationJobStatus.MEASUREMENT_SCHEDULING ||
              existingJob.status === InstallationJobStatus.MEASUREMENT_SCHEDULED
            ? existingJob.status
            : pendingMeasurements > 0
              ? InstallationJobStatus.MEASUREMENT_PENDING
              : InstallationJobStatus.QUOTE_DRAFT;
      await tx.installationJob.update({
        where: { id: existingJob.id },
        data: { status: nextStatus },
      });
    };
    if (transaction) await refresh(transaction);
    else await withAgreementTransaction(this.prisma, estimateId, refresh, INSTALLATION_TRANSACTION_OPTIONS);
  }

  async getPaymentContext(
    estimateId: number,
    type: PaymentType,
    sequence: number | undefined,
    installationDepositTermsAccepted: boolean | undefined,
    user: AuthUser,
    tx: PrismaTransactionClient,
    options: Parameters<typeof getCheckoutPaymentContext>[6] = {},
  ) {
    return getCheckoutPaymentContext(estimateId, type, sequence, installationDepositTermsAccepted, user, tx, options);
  }

  private async beginRemeasurementAfterDeposit(
    tx: PrismaTransactionClient,
    jobId: number,
  ) {
    const preliminary = await tx.installationQuote.findFirst({
      where: { jobId },
      orderBy: { version: 'desc' },
      include: {
        lines: { select: quoteLineSnapshotSelect, orderBy: { id: 'asc' } },
      },
    });
    if (!preliminary || preliminary.status !== InstallationQuoteStatus.DRAFT) {
      throw new Error(
        `Installation Job #${jobId} has no preliminary draft quote for remeasurement.`,
      );
    }

    await tx.installationQuote.update({
      where: { id: preliminary.id },
      data: { status: InstallationQuoteStatus.SUPERSEDED },
    });
    // La cotización inicial queda congelada como referencia. El borrador se
    // crea solamente cuando se modifica una medida, pieza o servicio.
    await tx.installationJob.update({
      where: { id: jobId },
      data: { status: InstallationJobStatus.MEASUREMENT_SCHEDULING },
    });
  }

  async markPaymentPaid(
    tx: PrismaTransactionClient,
    payment: {
      type: PaymentType;
      installationJobId: number | null;
      extraChargeId: number | null;
      deliveryId?: number | null;
    },
  ): Promise<boolean> {
    if (payment.type === PaymentType.INSTALLATION_DEPOSIT) {
      if (!payment.installationJobId) {
        throw new Error('Paid installation deposit has no installation job.');
      }
      const job = await tx.installationJob.findUnique({
        where: { id: payment.installationJobId },
        select: { status: true },
      });
      if (!job) {
        throw new Error(
          `Installation Job #${payment.installationJobId} not found.`,
        );
      }
      if (job.status !== InstallationJobStatus.DEPOSIT_PAYMENT_PENDING) {
        return false;
      }
      await this.beginRemeasurementAfterDeposit(tx, payment.installationJobId);
      return true;
    } else if (payment.type === PaymentType.PERMIT) {
      if (!payment.installationJobId) {
        throw new Error('Paid permit has no installation job.');
      }
      const job = await tx.installationJob.findUnique({
        where: { id: payment.installationJobId },
        include: { permit: true },
      });
      if (!job) {
        throw new Error(
          `Installation Job #${payment.installationJobId} not found.`,
        );
      }
      if (isInstallationCanceled(job)) return false;
      if (!job.permit) {
        throw new Error(
          `Installation Job #${payment.installationJobId} has no permit.`,
        );
      }

      let changed = false;
      let permit = job.permit;
      if (permit.status === InstallationPermitStatus.PAYMENT_PENDING) {
        permit = await tx.installationPermit.update({
          where: { jobId: payment.installationJobId },
          data: { status: InstallationPermitStatus.PAID, paidAt: new Date() },
        });
        changed = true;
      } else if (!permit.paidAt) {
        permit = await tx.installationPermit.update({
          where: { jobId: payment.installationJobId },
          data: { paidAt: new Date() },
        });
        changed = true;
      }

      if (job.status === InstallationJobStatus.PERMIT_PAYMENT_PENDING) {
        await tx.installationJob.update({
          where: { id: payment.installationJobId },
          data: { status: resolveApprovedPreOrderStage(permit) },
        });
        changed = true;
      }
      return changed;
    } else if (payment.type === PaymentType.MATERIAL) {
      if (!payment.installationJobId) return false;
      const job = await tx.installationJob.findUnique({
        where: { id: payment.installationJobId },
        select: { status: true },
      });
      if (!job) {
        throw new Error(
          `Installation Job #${payment.installationJobId} not found.`,
        );
      }
      if (job.status !== InstallationJobStatus.MATERIAL_PAYMENT_PENDING) {
        return false;
      }
      await tx.installationJob.update({
        where: { id: payment.installationJobId },
        data: { status: InstallationJobStatus.MATERIAL_PAID },
      });
      return true;
    } else if (payment.type === PaymentType.INSTALLATION) {
      if (!payment.installationJobId) {
        throw new Error('Paid installation balance has no installation job.');
      }
      const progress = await tx.installationJob.findUnique({
        where: { id: payment.installationJobId },
        select: {
          status: true,
          completedAt: true,
          appointments: {
            where: {
              type: InstallationAppointmentType.INSTALLATION,
              status: {
                in: [
                  InstallationAppointmentStatus.ACCEPTED,
                  InstallationAppointmentStatus.COMPLETED,
                ],
              },
            },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { status: true },
          },
        },
      });
      if (!progress) {
        throw new Error(
          `Installation Job #${payment.installationJobId} not found.`,
        );
      }
      if (
        progress.status !== InstallationJobStatus.INSTALLATION_PAYMENT_PENDING
      ) {
        return false;
      }
      const restoredStatus =
        progress.completedAt ||
        progress.appointments[0]?.status ===
          InstallationAppointmentStatus.COMPLETED
          ? InstallationJobStatus.COMPLETED
          : progress.appointments[0]?.status ===
              InstallationAppointmentStatus.ACCEPTED
            ? InstallationJobStatus.SCHEDULED
            : InstallationJobStatus.INSTALLATION_PAID;
      await tx.installationJob.update({
        where: { id: payment.installationJobId },
        data: { status: restoredStatus },
      });
      return true;
    } else if (payment.type === PaymentType.DELIVERY) {
      if (!payment.deliveryId) {
        throw new Error('Paid delivery has no delivery record.');
      }
      const delivery = await tx.orderDelivery.findUnique({
        where: { id: payment.deliveryId },
      });
      if (!delivery) {
        throw new Error(`Delivery #${payment.deliveryId} not found.`);
      }
      if (delivery.status === DeliveryStatus.PAYMENT_DUE) {
        await tx.orderDelivery.update({
          where: { id: payment.deliveryId },
          data: {
            status: DeliveryStatus.READY_TO_SCHEDULE,
            paidAt: new Date(),
          },
        });
        return true;
      }
      if (!delivery.paidAt) {
        await tx.orderDelivery.update({
          where: { id: payment.deliveryId },
          data: { paidAt: new Date() },
        });
        return true;
      }
      return false;
    } else if (payment.type === PaymentType.EXTRA) {
      if (!payment.extraChargeId) {
        throw new Error('Paid extra charge has no extra charge record.');
      }
      const extraCharge = await tx.orderExtraCharge.findUnique({
        where: { id: payment.extraChargeId },
      });
      if (!extraCharge) {
        throw new Error(`Extra Charge #${payment.extraChargeId} not found.`);
      }
      if (extraCharge.status !== OrderExtraChargeStatus.PAYMENT_DUE) {
        if (
          extraCharge.status === OrderExtraChargeStatus.PAID &&
          !extraCharge.paidAt
        ) {
          await tx.orderExtraCharge.update({
            where: { id: payment.extraChargeId },
            data: { paidAt: new Date() },
          });
          return true;
        }
        return false;
      }
      await tx.orderExtraCharge.update({
        where: { id: payment.extraChargeId },
        data: {
          status: OrderExtraChargeStatus.PAID,
          paidAt: new Date(),
        },
      });
      return true;
    }

    return false;
  }

  async markOrderReady(tx: PrismaTransactionClient, estimateId: number) {
    if (await getPaymentSchedule(tx, estimateId)) { await refreshScheduledInstallation(tx, estimateId); return; }
    const job = await tx.installationJob.findUnique({
      where: { estimateId },
      include: {
        estimate: { include: { customerCharges: true, user: { select: { dealerMode: true, role: { select: { name: true } } } } } },
        permit: true,
        quotes: {
          where: { status: InstallationQuoteStatus.APPROVED },
          orderBy: { version: 'desc' },
          take: 1,
          include: { lines: true },
        },
        payments: {
          where: {
            type: {
              in: [PaymentType.INSTALLATION_DEPOSIT, PaymentType.INSTALLATION],
            },
            OR: [{ status: PaymentStatus.PAID }, { netPaidBaseAmount: { not: null } }],
          },
        },
      },
    });
    if (job && job.status === InstallationJobStatus.MATERIAL_PAID) {
      const credit = job.payments.reduce(
        (sum, payment) => sum.add(paidPrincipal(payment)).add(decimalAmount(payment.refundCreditAmount)),
        new Decimal(0),
      );
      const quote = job.quotes[0];
      await tx.installationJob.update({
        where: { id: job.id },
        data: {
          status:
            quote && credit.gte(discountedInstallationTotal(job.estimate, job))
              ? InstallationJobStatus.INSTALLATION_PAID
              : InstallationJobStatus.INSTALLATION_PAYMENT_PENDING,
        },
      });
    }
  }

  // This is only the installation lock. Estimate access, payment history,
  // status and pending material revisions are checked separately.
  async installationAllowsMaterialEdit(
    estimateId: number,
    tx: PrismaTransactionClient = this.prisma,
  ): Promise<boolean> {
    const job = await tx.installationJob.findUnique({
      where: { estimateId },
      select: {
        status: true,
        completedAt: true,
        dealerMeasurementsAcceptedAt: true,
        estimate: { select: {
          status: { select: { name: true } }, order: { select: installationOrderSelect },
          payments: { select: estimatePaymentLockSelect },
        } },
        quotes: { orderBy: { version: 'desc' }, take: 1,
          select: { status: true, approvalReason: true, submittedAt: true } },
        payments: {
          where: { type: PaymentType.INSTALLATION_DEPOSIT },
          select: { status: true, stripeSessionId: true },
        },
      },
    });
    if (!job) return true;
    if (isInstallationCompleted(job)) return false;
    if (canEditUnpaidWaivedInstallation(job)) return true;
    const depositCheckoutStarted = job.payments.some(
      (payment) =>
        payment.status === PaymentStatus.PAID ||
        Boolean(payment.stripeSessionId),
    );
    return canOwnerEditInstallationEstimate(job.status, depositCheckoutStarted);
  }

  async assertEstimateEditAllowed(
    estimateId: number,
    user: AuthUser,
    customerDetailsOnly = false,
    tx: PrismaTransactionClient = this.prisma,
  ): Promise<void> {
    if (await this.installationAllowsMaterialEdit(estimateId, tx)) return;
    throw new BadRequestException(
      'This estimate is locked after payment starts or while an installation revision is in progress. Material changes must use the Estimate revision workflow.',
    );
  }
}
