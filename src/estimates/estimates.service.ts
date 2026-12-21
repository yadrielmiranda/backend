import { createNetworkSnapshot, networkAccountTaxRate, networkSnapshot, networkPresentation, canAccessOwner, descendantIds } from '@/dealer-network/dealer-network';
import { normalizeAddressLine2 } from '@/common/address-line2';
import { customerTaxInput } from './calculation/customer-tax';
import { withReviewedBalance } from '@/payments/payment-accounting';
import { networkParentSelect } from '@/dealer-network/network-access';
import { DuplicateEstimateDto } from './dto/duplicate-estimate.dto';
import { assertEstimateDuplicationAccess, estimateDuplicationInclude } from './estimate-duplication';
import { resolveNewPlan, getPaymentSchedule, type PaymentPlanReads } from '@/payment-plans/payment-schedule';
import { estimatePaymentShortcut } from './estimate-payment-shortcut';
import { PaymentsService } from '@/payments/payments.service';
import {
  CANCELED_ESTIMATE, assertEstimateLifecycleAccess, assertEstimateNotCanceled,
  assertNoEstimatePaymentHistory, hasEstimatePaymentHistory, isMaterialPaymentLocked,
  estimatePaymentLockSelect, paymentBlockingEstimateExpiry, paymentReceiptCount,
  estimateLifecycleAction, needsPaymentReconciliation,
} from './estimate-lifecycle-policy';
import { firstPaymentExpiresAt } from './estimate-payment-expiry';
import { canDeleteEstimateInstallation } from './estimate-deletion-policy';
import { canViewEstimateFulfillment, fulfillmentState, reportFulfillmentSummary } from '@/deliveries/estimate-fulfillment-policy';
import { isUUID } from 'class-validator';
import { type DealerEarningsSummary, validateSavedEarningsPlan } from '@/common/dealer-earnings';
import type { NetworkProfitBreakdown } from '@/common/network-profit-breakdown';
import { buildDetailProfitReport } from '@/common/material-profit-presentation';
import { buildMaterialEarningsReportForRead, referralReportOrderInclude, referralReportMaterialRelations, type ReferralCostsSummary, type ReferralMaterialProfitsSummary } from '@/referrals/referral-report';
import { loadActiveEarningsPlan } from '@/earnings-plans/earnings-plan';
import { canRefreshDraftEarningsPlan, refreshDraftEarningsPlan } from '@/earnings-plans/estimate-earnings-plan';
import { ContractStorageService } from '@/contracts/contract-storage.service';
import { assertNoPendingMaterialRevision } from './material-revisions/material-revision-policy';
import { invalidateChangedAgreements, withAgreementTransaction } from '@/contracts/agreement-content';
import { buildEnergyPersistence } from '@/energy-ratings/energy-rating-lookup';
import { withStoredPieceDesign, pieceDesignPersistence } from '@/pieces/piece-design';
import { calculateEstimateDiscount, estimateDiscountConfig, hasDiscountableInstallation, type EstimateDiscountConfig, type EstimateDiscountSummary } from './discounts/estimate-discount';
import { UpdateEstimateDiscountDto } from './dto/estimate-discount.dto';
import { ForbiddenException } from '@nestjs/common';
import { PromotionsService } from '@/promotions/promotions.service';
import { savedPromotions, promotionDeadline, effectiveExpiry, promotionExpired, expiredPromotionMessage } from '@/promotions/promotion-pricing';
// @/estimates/estimates.service.ts
import {
  Injectable,
  NotFoundException,
  InternalServerErrorException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import {
  Estimate,
  EstimateStatus,
  Prisma,
  PrismaClient,
  GlobalParameterKey,
  Piece,
  Order,
  BrandingType,
  Branding,
  InstallationJobStatus,
  PaymentStatus,
  DealerMode,
} from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { UpsertPieceDto } from './dto/upsert-piece.dto';
import {
  CreateEstimateHeaderDto,
  UpdateEstimateHeaderDto,
} from './dto/estimate-header.dto';
import { CreatePieceDto } from '@/pieces/dto/create-piece.dto';
import { UpdatePieceMarkDto } from './dto/update-piece-mark.dto';

// --- Importación Estándar ---
import Decimal from 'decimal.js';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { isPrivileged } from '@/auth/utils/is-privileged';
import { EstimatePdfService } from './pdf/estimate-pdf.service';
import { EstimateDimensionValidationService } from './dimensions/estimate-dimension-validation.service';
import { EstimateMuntinService } from './muntins/estimate-muntin.service';
import {
  EstimatePieceCalculatorService,
  EstimatePieceDimensionsNotAllowedException,
  type CalculatedPieceCombined,
} from './calculation/estimate-piece-calculator.service';
import { EstimateAuditSnapshotBuilder } from './audit/estimate-audit-snapshot.builder';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import {
  buildEstimateInstallationSummary,
  estimateInstallationSummarySelect,
  type EstimateInstallationReportSummary,
} from './reporting/estimate-installation-summary';
import {
  attachEstimatePieceDiagramMetadata,
  type EstimatePieceDiagramMetadata,
} from './reporting/estimate-piece-diagram-metadata';
import {
  buildExternalDealerPresentation,
  type ExternalDealerPresentation,
} from './reporting/estimate-report-issuer';
import {
  EstimateCustomerChargesService,
  type EstimateCustomerChargeSummary,
} from './estimate-customer-charges.service';

// Logs (EventLog + TempLog)
import { LogsService } from '@/logs/logs.service';
// Cron Jobs
import { Cron, CronExpression } from '@nestjs/schedule';

// Prisma Transaction Client Type
type PrismaTransactionClient = Omit<
  PrismaClient,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

type BulkPieceAttributeUpdate = {
  idFC?: number;
  idTint?: number;
  idCoat?: number;
};

const estimateInstallationLifecycleSelect = {
  ...estimateInstallationSummarySelect,
  dealerMeasurementsAcceptedAt: true,
  _count: { select: { quotes: true } },
  quotes: {
    ...estimateInstallationSummarySelect.quotes,
    select: {
      ...estimateInstallationSummarySelect.quotes.select,
      approvalReason: true,
      submittedAt: true,
    },
  },
} satisfies Prisma.InstallationJobSelect;

// Resolve the lock before filtering payment fields for the viewer. Receipt counts
// are only needed on the server, including when the last attempt was canceled.
function estimatePaymentState(payments: Prisma.PaymentGetPayload<{ include: typeof paymentReceiptCount }>[]) {
  return {
    materialPaymentLocked: isMaterialPaymentLocked(payments),
    payments: payments.map(({ _count, ...payment }) => withReviewedBalance(payment)),
  };
}

// --- Tipos con Relaciones (para salida final) ---
type PieceWithRelations = Piece & {
  prod: Prisma.ProductGetPayload<{}>;
  bran: Prisma.BrandGetPayload<{}>;
  syst: Prisma.SystemGetPayload<{}>;
  conf: Prisma.ConfigGetPayload<{
    include: {
      category: true;
    };
  }>;
  fColor: Prisma.FrameColorGetPayload<{}>;
  cryst: Prisma.CrystalGetPayload<{}> | null;
  tin: Prisma.TintGetPayload<{}> | null;
  coat: Prisma.CoatingGetPayload<{}> | null;
  privacyOption: Prisma.PrivacyGetPayload<{}> | null;

  activeOption: Prisma.ActiveOptionGetPayload<{}> | null;
  preparationOption: Prisma.PreparationOptionGetPayload<{}> | null;
  sillOption: Prisma.SillOptionGetPayload<{}> | null;
  reinforcementOption: Prisma.ReinforcementOptionGetPayload<{}> | null;

  pieceMuntin: Prisma.PieceMuntinGetPayload<{
    include: {
      pattern: true;
      type: true;
      panels: true;
    };
  }> | null;
  diagramMetadata?: EstimatePieceDiagramMetadata;
};

// incluyo order para que el front sepa si ya fue ordenado
export type EstimateWithRelations = Estimate & {
  fulfillmentSummary?: ReturnType<typeof reportFulfillmentSummary>;
  lifecycleAction?: ReturnType<typeof estimateLifecycleAction>;
  materialPaymentLocked?: boolean;
  firstPaymentExpiresAt?: Date | null;
  installationAllowsMaterialEdit?: boolean;
  networkProfitBreakdown?: NetworkProfitBreakdown | null;
  dealerEarnings?: DealerEarningsSummary | null;
  materialProfits?: ReferralMaterialProfitsSummary | null;
  referralCosts?: ReferralCostsSummary;
  manualDiscountSummary?: EstimateDiscountSummary | null;
  paymentSchedule?: Awaited<ReturnType<typeof getPaymentSchedule>>;
  user: Prisma.UserGetPayload<{
    include: { role: true };
  }>;
  pieces: PieceWithRelations[];
  order?: Order | null;
  status?: EstimateStatus | null;
  payments?: Prisma.PaymentGetPayload<{}>[];
  installationJob?: Pick<
    Prisma.InstallationJobGetPayload<{}>,
    'id' | 'status'
  > & { canDeleteWithEstimate?: boolean } | null;
  installationSummary?: EstimateInstallationReportSummary | null;
  customerChargesSummary?: EstimateCustomerChargeSummary | null;
  branding?: Branding | null;
  companyBranding?: Branding | null;
  externalDealerPresentation?: ExternalDealerPresentation | null;
};

// vistas de PDF disponibles en la UI
export type PdfView =
  | 'client'
  | 'dealer_internal'
  | 'dealer_public'
  | 'dealer_public_total'
  | 'admin';

@Injectable()
export class EstimatesService {
  constructor(
    private prisma: PrismaService,
    private logs: LogsService,
    private estimatePdfService: EstimatePdfService,
    private dimensionValidationService: EstimateDimensionValidationService,
    private pieceCalculator: EstimatePieceCalculatorService,
    private muntinService: EstimateMuntinService,
    private installationWorkflow: InstallationWorkflowService,
    private customerChargesService: EstimateCustomerChargesService,
    private promotions: PromotionsService,
    private paymentsService: PaymentsService,
  ) {}

  private decimalOrNull(value: string | number | null | undefined) {
    return value == null || value === '' ? null : new Prisma.Decimal(value);
  }

  private intOrNull(value: number | string | null | undefined) {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }

  private jsonArrayOrNull(
    value: unknown,
  ): Prisma.InputJsonValue | typeof Prisma.JsonNull {
    if (!Array.isArray(value)) return Prisma.JsonNull;

    return value
      .map((item) => Number(item))
      .filter((item) => Number.isFinite(item)) as Prisma.InputJsonValue;
  }

  /**
   * Convierte una pieza ya calculada en los campos escalares
   * que se almacenan en Piece.
   *
   * No incluye idEst ni PieceMuntin.
   */
  private buildCalculatedPiecePersistenceData(
    piece: CalculatedPieceCombined,
  ): Omit<Prisma.PieceUncheckedCreateInput, 'idEst'> {
    return {
      ...pieceDesignPersistence(piece),
      ...(piece.networkPricing ? { networkPricing: piece.networkPricing as unknown as Prisma.InputJsonValue } : {}),
      mark: piece.mark,
      screen: piece.screen ?? false,
      highBottom: piece.highBottom ?? false,
      highBottomPercent: piece.highBottomPercent
        ? new Prisma.Decimal(piece.highBottomPercent.toFixed(4))
        : null,

      qty: piece.qty,

      idActiveOption: piece.idActiveOption ?? null,
      idPreparationOption: piece.idPreparationOption ?? null,
      idSillOption: piece.idSillOption ?? null,
      idReinforcementOption: piece.idReinforcementOption ?? null,

      rate: new Prisma.Decimal(piece.rate.toFixed(2)),
      price: new Prisma.Decimal(piece.price.toFixed(2)),
            regularPrice: new Prisma.Decimal((piece.regularPrice ?? piece.price).toFixed(2)),
            regularCustomerPrice: new Prisma.Decimal((piece.regularCustomerPrice ?? piece.customerPrice).toFixed(2)),
            promotionSnapshot: piece.promotionSnapshot ? piece.promotionSnapshot as unknown as Prisma.InputJsonValue : Prisma.DbNull,
      markup: new Prisma.Decimal(piece.markup.toFixed(18)),
      subtotal: new Prisma.Decimal(piece.subtotal.toFixed(2)),
      dealerMarkup: new Prisma.Decimal(piece.dealerMarkupDecimal.toFixed(4)),
      netProfit: new Prisma.Decimal(piece.netProfit.toFixed(2)),
      netProfitD: new Prisma.Decimal(piece.netProfitD.toFixed(2)),
      customerPrice: new Prisma.Decimal(piece.customerPrice.toFixed(2)),
      customerSubtotal: new Prisma.Decimal(piece.customerSubtotal.toFixed(2)),

      width: this.decimalOrNull(piece.width),
      height: this.decimalOrNull(piece.height),
      heightLeft: this.decimalOrNull(piece.heightLeft),
      heightRight: this.decimalOrNull(piece.heightRight),
      legHeight: this.decimalOrNull(piece.legHeight),
      sashHeight: this.decimalOrNull((piece as any).sashHeight),
      windowHeight: this.decimalOrNull((piece as any).windowHeight),

      doorWidth: this.decimalOrNull((piece as any).doorWidth),
      doorHeight: this.decimalOrNull((piece as any).doorHeight),
      leftSideliteWidth: this.decimalOrNull((piece as any).leftSideliteWidth),
      rightSideliteWidth: this.decimalOrNull((piece as any).rightSideliteWidth),

      leftPanels: this.intOrNull((piece as any).leftPanels),
      rightPanels: this.intOrNull((piece as any).rightPanels),
      panelCount: this.intOrNull((piece as any).panelCount),
      horizontalHeights: this.jsonArrayOrNull((piece as any).horizontalHeights),

      idProd: piece.idProd,
      idBrand: piece.idBrand,
      idSyst: piece.idSyst,
      idConf: piece.idConf,
      idFC: piece.idFC,
      idCryst: piece.idCryst ?? null,
      idTint: piece.idTint ?? null,
      idCoat: piece.idCoat ?? null,
      idPrivacy: piece.idPrivacy ?? null,

      dpPosPsf: new Prisma.Decimal(piece.dpPosPsf.toFixed(2)),
      dpNegPsf: new Prisma.Decimal(piece.dpNegPsf.toFixed(2)),
    };
  }

  /** Adds the frozen energy values without changing the existing price calculation. */
  private async buildPiecePersistenceWithEnergy(
    tx: PrismaTransactionClient,
    piece: CalculatedPieceCombined,
    existingPiece?: Piece,
  ) {
    const product = await tx.product.findUnique({
      where: { id: piece.idProd }, select: { kind: true },
    });
    return {
      ...this.buildCalculatedPiecePersistenceData(piece),
      ...await buildEnergyPersistence(tx, {
        ...piece, isLinear: product?.kind === 'LINEAR_MATERIAL',
      }, existingPiece),
    };
  }

  /**
   * Elimina el muntin anterior de una pieza y crea el nuevo,
   * cuando la pieza calculada contiene configuración de muntin.
   */
  private async replacePieceMuntin(
    tx: PrismaTransactionClient,
    pieceId: number,
    muntin: CalculatedPieceCombined['muntin'],
  ): Promise<void> {
    await tx.pieceMuntin.deleteMany({
      where: { pieceId },
    });

    if (!muntin) return;

    const muntinCreate = this.muntinService.buildPieceMuntinCreateInput(muntin);

    if (!muntinCreate) return;

    await tx.pieceMuntin.create({
      data: {
        piece: {
          connect: { id: pieceId },
        },
        pattern: {
          connect: { id: muntin.idPattern },
        },
        ...(muntin.idType
          ? {
              type: {
                connect: { id: muntin.idType },
              },
            }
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

  /**
   * Obtiene el Estimate con las mismas relaciones que utiliza
   * la pantalla de edición.
   */
  private async getEstimateWithRelationsInTransaction(
    tx: PrismaTransactionClient,
    estimateId: number,
  ) {
    await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
    const estimate = await tx.estimate.findUnique({
      where: { id: estimateId },
      include: {
        user: {
          include: {
            role: true,
            parentDealer: { select: networkParentSelect },
          },
        },
        status: true,
        order: { include: referralReportOrderInclude },
        materialRevisions: referralReportMaterialRelations.materialRevisions,
        payments: { include: paymentReceiptCount },
        customerCharges: true,
        installationJob: { select: estimateInstallationLifecycleSelect },
        pieces: {
          orderBy: { id: 'asc' },
          include: {
            prod: true,
            bran: true,
            syst: true,
            conf: {
              include: {
                category: true,
              },
            },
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
                panels: {
                  orderBy: { panelIndex: 'asc' },
                },
              },
            },
          },
        },
      },
    });
    if (!estimate) return null;
    await refreshDraftEarningsPlan(tx, estimate);
    const { customerCharges: _customerCharges, ...estimateResult } = estimate;
    return {
      ...estimateResult,
      firstPaymentExpiresAt: firstPaymentExpiresAt(estimate),
      ...estimatePaymentState(estimate.payments),
      ...await buildDetailProfitReport(tx, estimate),
      dealerNetwork: networkPresentation(estimate),
      installationJob: estimate.installationJob
        ? { id: estimate.installationJob.id, status: estimate.installationJob.status,
            canDeleteWithEstimate: canDeleteEstimateInstallation(estimate, estimate.installationJob) }
        : null,
      paymentSchedule: await getPaymentSchedule(tx, estimateId),
    };
  }

  /**
   * Confirma propiedad, estado editable y ausencia de Order.
   */
  private async assertEstimateCanBeEdited(
    estimate: {
      id: number;
      promotionLockedAt?: Date | null;
      promotionExpiresAt?: Date | null;
      expiresAt?: Date | null;
      number: string;
      idUser: number;
      status?: {
        name: string;
      } | null;
      order?: {
        id: number;
      } | null;
      materialPaymentLocked?: boolean;
      payments?: Parameters<typeof isMaterialPaymentLocked>[0];
    } | null,
    estimateId: number,
    userId: number,
    tx: PrismaTransactionClient,
    recalculating = false,
    customerDetailsOnly = false,
  ): Promise<AuthUser> {
    const actor = await tx.user.findUnique({
      where: { id: userId },
      include: { role: true },
    });
    if (!actor) throw new NotFoundException('User not found.');

    const actorUser = {
      id: actor.id,
      role: { name: actor.role.name as AuthUser['role']['name'] },
    } satisfies AuthUser;

    if (!estimate || !await canAccessOwner(tx, estimate.idUser, actorUser)) {
      throw new NotFoundException(`Estimate #${estimateId} not found/denied.`);
    }

    await assertNoPendingMaterialRevision(tx, estimateId);
    if (estimateDiscountConfig((estimate as any).manualDiscount)?.lockedAt) throw new BadRequestException('This estimate preserves a paid additional discount. Use the measured revision workflow for material changes.');
    if (estimate.promotionLockedAt) throw new BadRequestException('This estimate preserves paid promotion terms. Material changes must use the measured Estimate revision workflow.');
    if (!recalculating && promotionExpired(estimate)) throw new BadRequestException(expiredPromotionMessage);

    if (estimate.status?.name !== 'Active') {
      throw new BadRequestException(
        `Estimate #${estimate.number} cannot be edited because its status is ${
          estimate.status?.name ?? 'UNKNOWN'
        }.`,
      );
    }

    if (estimate.order) {
      throw new BadRequestException(
        `Estimate #${estimate.number} already has an order and cannot be edited.`,
      );
    }

    if (estimate.materialPaymentLocked ?? isMaterialPaymentLocked(estimate.payments ?? [])) {
      throw new BadRequestException(
        `Estimate #${estimate.number} cannot be edited because its payment process has already started.`,
      );
    }

    await this.installationWorkflow.assertEstimateEditAllowed(
      estimateId,
      actorUser,
      customerDetailsOnly,
      tx,
    );
    return actorUser;
  }

  private resolveBaseMarkupForUser(user: {
    markupOverride: Prisma.Decimal | null;
    role: { name: string; markup: Prisma.Decimal };
  }): Decimal {
    return user.markupOverride !== null
      ? new Decimal(user.markupOverride.toString())
      : new Decimal(user.role.markup.toString());
  }

  private promotionsForSavedPiece(
    estimate: Pick<Estimate, 'promotionLockedAt'>,
    piece: Pick<Piece, 'promotionSnapshot'>,
  ) {
    // Conserva la promoción de esta pieza; Recalculate renueva todas las piezas.
    return savedPromotions({
      promotionLockedAt: estimate.promotionLockedAt,
      promotionContext: piece.promotionSnapshot ? [piece.promotionSnapshot] : [],
    });
  }

  /**
   * Suma las piezas ya guardadas y actualiza los totales
   * del encabezado del Estimate.
   */
  private async updateEstimateTotalsFromPersistedPieces(
    tx: PrismaTransactionClient,
    estimateId: number,
    factoryTaxRate: Decimal,
    customerTaxRate: Decimal,
  ): Promise<void> {
    const persistedPieces = await tx.piece.findMany({
      where: {
        idEst: estimateId,
      },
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

    const estimateTotals =
      this.pieceCalculator.calculateEstimateTotalsFromPersistedPieces(
        persistedPieces,
        factoryTaxRate,
        customerTaxRate,
      );

    const totalUnits = persistedPieces.reduce(
      (sum, piece) => sum + piece.qty,
      0,
    );

    const header = await tx.estimate.findUniqueOrThrow({ where: { id: estimateId } });
    const promotionExpiresAt = promotionDeadline(persistedPieces);
    await tx.estimate.update({
      where: { id: estimateId },
      data: {
        promotionExpiresAt,
        promotionContext: persistedPieces.flatMap((p) => p.promotionSnapshot ? [p.promotionSnapshot] : []) as Prisma.InputJsonValue,
        expiresAt: effectiveExpiry(header.standardExpiresAt ?? header.expiresAt, promotionExpiresAt),
        ...(header.dealerNetworkSnapshot ? { networkBillingPriceT: 0, networkRootPriceT: 0, networkSubdealerPriceT: 0 } : {}),
        ...estimateTotals,
        units: totalUnits,
      },
    });
  }

  /**
   * Convierte una pieza persistida en el DTO completo
   * requerido por el calculador.
   */
  private buildPieceDtoFromPersistedPiece(
    piece: Piece & { pieceMuntin: Prisma.PieceMuntinGetPayload<{ include: { panels: true } }> | null },
    dealerMarkupPercent: number,
    preserveDesign = true,
  ): CreatePieceDto {
    const extendedPiece = piece as PieceWithRelations & {
      sashHeight?: Prisma.Decimal | null;
      windowHeight?: Prisma.Decimal | null;

      doorWidth?: Prisma.Decimal | null;
      doorHeight?: Prisma.Decimal | null;
      leftSideliteWidth?: Prisma.Decimal | null;
      rightSideliteWidth?: Prisma.Decimal | null;

      leftPanels?: number | null;
      rightPanels?: number | null;
      panelCount?: number | null;
      horizontalHeights?: Prisma.JsonValue | null;
    };

    const horizontalHeights = Array.isArray(extendedPiece.horizontalHeights)
      ? extendedPiece.horizontalHeights
          .map((value) => Number(value))
          .filter((value) => Number.isFinite(value))
      : null;

    const input: CreatePieceDto = {
      mark: piece.mark,

      idProd: piece.idProd,
      idBrand: piece.idBrand,
      idSyst: piece.idSyst,
      idConf: piece.idConf,
      idFC: piece.idFC,
      idDoorDesign: piece.idDoorDesign ?? null,
      idDesign: piece.idDesign ?? null,
      idDesignColor: piece.idDesignColor ?? null,
      frameColorBeforeDesignId: piece.frameColorBeforeDesignId ?? null,

      width: piece.width === null ? null : piece.width.toString(),

      height: piece.height === null ? null : piece.height.toString(),

      heightLeft:
        piece.heightLeft === null ? null : piece.heightLeft.toString(),

      heightRight:
        piece.heightRight === null ? null : piece.heightRight.toString(),

      legHeight: piece.legHeight === null ? null : piece.legHeight.toString(),

      sashHeight:
        extendedPiece.sashHeight === null ||
        extendedPiece.sashHeight === undefined
          ? null
          : extendedPiece.sashHeight.toString(),

      windowHeight:
        extendedPiece.windowHeight === null ||
        extendedPiece.windowHeight === undefined
          ? null
          : extendedPiece.windowHeight.toString(),

      doorWidth:
        extendedPiece.doorWidth === null ||
        extendedPiece.doorWidth === undefined
          ? null
          : extendedPiece.doorWidth.toString(),

      doorHeight:
        extendedPiece.doorHeight === null ||
        extendedPiece.doorHeight === undefined
          ? null
          : extendedPiece.doorHeight.toString(),

      leftSideliteWidth:
        extendedPiece.leftSideliteWidth === null ||
        extendedPiece.leftSideliteWidth === undefined
          ? null
          : extendedPiece.leftSideliteWidth.toString(),

      rightSideliteWidth:
        extendedPiece.rightSideliteWidth === null ||
        extendedPiece.rightSideliteWidth === undefined
          ? null
          : extendedPiece.rightSideliteWidth.toString(),

      leftPanels: extendedPiece.leftPanels ?? null,
      rightPanels: extendedPiece.rightPanels ?? null,
      panelCount: extendedPiece.panelCount ?? null,
      horizontalHeights,

      idCryst: piece.idCryst ?? null,
      idTint: piece.idTint ?? null,
      idCoat: piece.idCoat ?? null,
      idPrivacy: piece.idPrivacy ?? null,
      screen: piece.screen ?? false,
      highBottom: piece.highBottom ?? false,

      idActiveOption: piece.idActiveOption ?? null,
      idPreparationOption: piece.idPreparationOption ?? null,
      idSillOption: piece.idSillOption ?? null,
      idReinforcementOption: piece.idReinforcementOption ?? null,

      muntin: piece.pieceMuntin
        ? {
            idPattern: piece.pieceMuntin.patternId,
            idType: piece.pieceMuntin.typeId ?? null,

            panels: piece.pieceMuntin.panels.map((panel) => ({
              panelIndex: panel.panelIndex,

              panelCode: panel.panelCode ?? undefined,

              panelLabel:
                panel.panelLabel ??
                panel.panelCode ??
                `Panel ${panel.panelIndex}`,

              horizontalLites: panel.horizontalLites,

              verticalLites: panel.verticalLites,
            })),
          }
        : null,

      qty: piece.qty,

      // El calculador recibe porcentaje, por ejemplo 15.
      dealerMarkup: dealerMarkupPercent,
    };
    return preserveDesign ? withStoredPieceDesign(input, piece) : input;
  }

  private async getEstimateExpirationDate(tx: PrismaTransactionClient) {
    const validDaysParam = await tx.globalParameter.findUnique({
      where: { key: GlobalParameterKey.ESTIMATE_VALID_DAYS },
    });

    const validDays = validDaysParam ? Number(validDaysParam.value) : 30;

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + validDays);

    return expiresAt;
  }

  private async expireOldActiveEstimates(
    tx: PrismaTransactionClient | PrismaService = this.prisma,
  ) {
    const expiredStatus = await (tx as any).estimateStatus.findUnique({
      where: { name: 'Expired' },
      select: { id: true },
    });

    const activeStatus = await (tx as any).estimateStatus.findUnique({
      where: { name: 'Active' },
      select: { id: true },
    });

    if (!expiredStatus || !activeStatus) {
      throw new InternalServerErrorException(
        'EstimateStatus "Active" or "Expired" not seeded.',
      );
    }

    await (tx as any).estimate.updateMany({
      where: {
        statusId: activeStatus.id,
        order: null,
        payments: { none: paymentBlockingEstimateExpiry },
        expiresAt: {
          lt: new Date(),
        },
      },
      data: {
        statusId: expiredStatus.id,
      },
    });
  }

  @Cron(CronExpression.EVERY_HOUR)
  async expireOldActiveEstimatesJob() {
    await this.expireOldActiveEstimates();
  }

  // --- calculateAndReturnPieceMetrics (Public) ---
  async calculateAndReturnPieceMetrics(
    pieceDto: CreatePieceDto,
    userId: number,
    estimateId?: number,
    pieceId?: number,
  ): Promise<any> {
    if (pieceId !== undefined && !estimateId) {
      throw new BadRequestException('pieceId requires an estimateId.');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { role: true },
    });
    if (!user) throw new NotFoundException('User not found');

    const cache = this.pieceCalculator.createCalculationCache();
    let effectiveMarkupDecimal = this.resolveBaseMarkupForUser(user);
    let existingPiece: Parameters<typeof buildEnergyPersistence>[2];
    if (estimateId) {
      const estimate = await this.prisma.estimate.findUnique({
        where: { id: estimateId },
        include: { status: true, order: true, payments: { select: estimatePaymentLockSelect } },
      });
      await this.assertEstimateCanBeEdited(
        estimate,
        estimateId,
        userId,
        this.prisma as PrismaTransactionClient,
      );
      cache.networkSnapshot = networkSnapshot(estimate);
      effectiveMarkupDecimal = new Decimal(
        estimate!.ownerMarkupSnapshot.toString(),
      );
      if (pieceId !== undefined) {
        const piece = await this.prisma.piece.findFirst({
          where: { id: pieceId, idEst: estimateId },
          select: {
            promotionSnapshot: true,
            idBrand: true, idProd: true, idSyst: true, idConf: true,
            idCryst: true, idTint: true, idCoat: true, idPrivacy: true,
            energyRatingId: true, energySnapshot: true,
            idDesign: true, idDesignColor: true, designSnapshot: true,
            idDoorDesign: true, doorDesignSnapshot: true,
            idFC: true, frameColorBeforeDesignId: true,
          },
        });
        if (!piece) {
          throw new NotFoundException(
            `Piece #${pieceId} was not found in Estimate #${estimateId}.`,
          );
        }
        cache.promotions = this.promotionsForSavedPiece(estimate!, piece);
        existingPiece = piece;
        withStoredPieceDesign(pieceDto, piece);
      } else {
        // Las piezas nuevas usan las ofertas vigentes del dueño del Estimate.
        cache.promotions = await this.promotions.eligible(estimate!.idUser);
      }
    } else {
      if (user.parentDealerId) {
        const tax = await this.prisma.globalParameter.findUniqueOrThrow({ where: { key: GlobalParameterKey.SALES_TAX } });
        cache.networkSnapshot = await createNetworkSnapshot(this.prisma, user, tax.value.toString());
        effectiveMarkupDecimal = new Decimal(cache.networkSnapshot!.rootMarkup);
      }
      cache.promotions = await this.promotions.eligible(user.id);
    }
    const calculated: CalculatedPieceCombined =
      await this.pieceCalculator.calculatePieceMetrics(
        pieceDto,
        effectiveMarkupDecimal,
        this.prisma as PrismaTransactionClient,
        cache,
      );

    const product = await this.prisma.product.findUnique({
      where: { id: calculated.idProd }, select: { kind: true },
    });
    const energy = await buildEnergyPersistence(this.prisma, {
      ...calculated, isLinear: product?.kind === 'LINEAR_MATERIAL',
    }, existingPiece);

    return {
      ...calculated,
      energyRatingId: energy.energyRatingId,
      energySnapshot: energy.energySnapshot === Prisma.DbNull ? null : energy.energySnapshot,
      muntin: calculated.muntin ?? null,
      highBottom: calculated.highBottom,
      highBottomPercent: calculated.highBottomPercent
        ? new Prisma.Decimal(calculated.highBottomPercent.toFixed(4))
        : null,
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
  }

  // =====================================================
  // BRANDING para reporte (dealer usa su branding, si no company)
  // =====================================================
  private async resolveBrandingForEstimate(
    estimate: any,
    tx: PrismaTransactionClient | PrismaService = this.prisma,
  ) {
    const roleName = estimate?.user?.role?.name ?? null;

    // comentario en español: el dealer usa su branding; si no existe, usamos Company.
    if (roleName === 'dealer') {
      const dealerId = estimate?.idUser;
      if (Number.isFinite(dealerId)) {
        const dealerBranding = await (tx as any).branding.findFirst({
          where: {
            type: BrandingType.DEALER,
            userId: dealerId,
            isActive: true,
          },
        });

        if (dealerBranding) return dealerBranding;
      }
    }

    // comentario en español: Company es el branding predeterminado del sistema.
    return (tx as any).branding.findFirst({
      where: {
        type: BrandingType.COMPANY,
        isActive: true,
      },
    });
  }

  private async resolveCompanyBranding(
    tx: PrismaTransactionClient | PrismaService = this.prisma,
  ) {
    return (tx as any).branding.findFirst({
      where: {
        type: BrandingType.COMPANY,
        isActive: true,
      },
    });
  }

  // --- estimate (Get Single) ---
  async estimate(
    where: Prisma.EstimateWhereUniqueInput,
    { refreshDraftPlan = true, customerTaxPercent }: { refreshDraftPlan?: boolean; customerTaxPercent?: string } = {},
    viewer?: AuthUser,
  ): Promise<EstimateWithRelations | null> {
    const persisted = await this.prisma.estimate.findUnique({
      where,
      include: {
        user: { include: { role: true, parentDealer: { select: networkParentSelect } } },
        status: true,
        order: { include: referralReportOrderInclude },
        fulfillment: { select: { choice: true, quote: true } },
        materialRevisions: referralReportMaterialRelations.materialRevisions,
        payments: { include: paymentReceiptCount },
        customerCharges: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        },
        installationJob: { select: {
          ...estimateInstallationLifecycleSelect,
          quotes: {
            ...estimateInstallationLifecycleSelect.quotes,
            select: {
              ...estimateInstallationLifecycleSelect.quotes.select,
              revision: { select: { status: true, revisedTotals: true } },
            },
          },
        } },
        pieces: {
          orderBy: { id: 'asc' },
          include: {
            prod: true,
            bran: true,
            syst: true,
            conf: {
              include: {
                category: true,
              },
            },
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
                panels: {
                  orderBy: { panelIndex: 'asc' },
                },
              },
            },
          },
        },
      },
    });

    if (!persisted) return null;
    const estimate = customerTaxPercent === undefined ? persisted : { ...persisted };

    // A tax preview only changes this response. Use the same saved unit prices
    // and guards as a header save, without syncing a plan or persisting totals.
    if (customerTaxPercent !== undefined) {
      if (!viewer || !await canAccessOwner(this.prisma, estimate.idUser, viewer)) {
        throw new NotFoundException(`Estimate with ID #${estimate.id} not found.`);
      }
      if (!['dealer', 'operator', 'admin'].includes(viewer?.role?.name ?? '') ||
          !(estimate.dealerModeSnapshot || estimate.dealerNetworkSnapshot)) throw new ForbiddenException();
      const rate = customerTaxInput({ customerTaxPercent });
      await this.assertEstimateCanBeEdited(estimate, estimate.id, viewer.id, this.prisma);
      if (!rate.eq(estimate.customerTaxRate.toString())) {
        const totals = this.pieceCalculator.calculateEstimateTotalsFromPersistedPieces(
          estimate.pieces, new Decimal(estimate.taxRate.toString()), rate,
        );
        estimate.customerTaxRate = totals.customerTaxRate;
        estimate.customerTaxAmount = totals.customerTaxAmount;
        estimate.customerTotalPayable = totals.customerTotalPayable;
      }
    } else if (refreshDraftPlan && canRefreshDraftEarningsPlan(estimate)) {
      await this.prisma.$transaction(tx => refreshDraftEarningsPlan(tx, estimate));
    }

    const [branding, companyBranding, pieces] = await Promise.all([
      this.resolveBrandingForEstimate(
        estimate,
        this.prisma as PrismaTransactionClient,
      ),
      this.resolveCompanyBranding(this.prisma as PrismaTransactionClient),
      attachEstimatePieceDiagramMetadata(this.prisma, estimate.pieces),
    ]);

    const installationSummary = buildEstimateInstallationSummary(
      estimate.installationJob,
    );
    const customerChargesSummary = this.customerChargesService.buildSummary({
      estimate,
      installation: installationSummary,
      charges: estimate.customerCharges,
    });
    const installationJob = estimate.installationJob
      ? {
          id: estimate.installationJob.id,
          status: estimate.installationJob.status,
          canDeleteWithEstimate: canDeleteEstimateInstallation(estimate, estimate.installationJob),
        }
      : null;

    const { customerCharges: _customerCharges, fulfillment: _fulfillment, ...estimateResult } = estimate;
    const fulfillmentSummary = viewer && ['admin', 'dealer', 'client'].includes(viewer.role?.name ?? '') &&
      canViewEstimateFulfillment(estimate, viewer) ? reportFulfillmentSummary(estimate) : null;
    // A non-owner operator cannot fetch the installation. Its report quote
    // excludes rejected revisions, so use the same lock as a material update.
    const operatorView = viewer?.role?.name === 'operator' && viewer.id !== estimate.idUser;
    const revision = estimate.installationJob?.quotes?.[0]?.revision;
    const proposed = !operatorView && installationSummary && revision &&
      (revision.status === 'PENDING_ADMIN_APPROVAL' || revision.status === 'PENDING_CUSTOMER_APPROVAL');

    return {
      ...(estimateResult as any),
      ...(proposed && { editorRevision: revision.revisedTotals }),
      ...(viewer && { lifecycleAction: estimateLifecycleAction(estimate, viewer) }),
      firstPaymentExpiresAt: firstPaymentExpiresAt(estimate),
      ...(fulfillmentSummary && { fulfillmentSummary }),
      ...(operatorView && {
        installationAllowsMaterialEdit: !installationJob ||
          await this.installationWorkflow.installationAllowsMaterialEdit(estimate.id),
      }),
      ...estimatePaymentState(estimate.payments),
      ...await buildDetailProfitReport(this.prisma, estimate),
      dealerNetwork: networkPresentation(estimate),
      paymentSchedule: await getPaymentSchedule(this.prisma, estimate.id),
      pieces,
      installationJob,
      installationSummary,
      customerChargesSummary,
      manualDiscountSummary: calculateEstimateDiscount(estimate),
      branding,
      companyBranding,
      externalDealerPresentation: buildExternalDealerPresentation(estimate, branding),
    } as EstimateWithRelations;
  }

  // --- estimates (Get List) ---
  async estimates(params: { where?: Prisma.EstimateWhereInput; viewer?: AuthUser }) {
    const viewer = params.viewer;
    const paymentLinkViewer = viewer?.role?.name === 'dealer' ? viewer : undefined;
    const reads: PaymentPlanReads = {};
    const estimates = await this.prisma.estimate.findMany({
      where: params.where,
      include: {
        user: {
          include: {
            role: true,
            parentDealer: { select: networkParentSelect },
          },
        },
        status: true,
        order: { include: referralReportOrderInclude },
        ...referralReportMaterialRelations,
        payments: { include: paymentReceiptCount },
        ...(paymentLinkViewer ? {
          fulfillment: { select: { choice: true, revision: true, quote: true } },
          customerCharges: true,
        } : {}),
        installationJob: { select: {
          ...estimateInstallationLifecycleSelect,
          ...(viewer && { completedAt: true }),
          quotes: {
            ...estimateInstallationLifecycleSelect.quotes,
            ...(viewer && {
              where: undefined,
              select: { ...estimateInstallationLifecycleSelect.quotes.select, version: true },
            }),
          },
        } },
      },
      orderBy: { date: 'desc' },
    });

    // Billing uses the latest quote. Only rejected quotes need a second, batched
    // lookup to preserve the original summary, discount and deletion rules.
    const rejected = estimates.flatMap(({ installationJob: job }) =>
      job?.quotes[0]?.status === 'REJECTED' ? [job.id] : []);
    const previous = rejected.length ? await this.prisma.installationJob.findMany({
      where: { id: { in: rejected } },
      select: { id: true, quotes: estimateInstallationLifecycleSelect.quotes },
    }) : [];
    const reportQuotes = new Map(previous.map(job => [job.id, job.quotes]));
    return Promise.all(estimates.map(async (row) => {
      const job = row.installationJob;
      const estimate = job?.quotes[0]?.status === 'REJECTED'
        ? { ...row, installationJob: { ...job, quotes: reportQuotes.get(job.id) ?? [] } } : row;
      // These relations only inform the list action. Never publish quote/address or receipt data.
      const { fulfillment: _fulfillment, customerCharges: _charges, ...result } = estimate;
      let paymentShortcut: Awaited<ReturnType<typeof estimatePaymentShortcut>> = null;
      const projectShortcut = viewer && (!isPrivileged(viewer) || viewer.id === row.idUser);
      if (projectShortcut) {
        try {
          paymentShortcut = await estimatePaymentShortcut(this.prisma, reads, row, viewer);
        } catch {
          // A damaged historical plan must not grant payment or hide the other estimates.
        }
      }
      let paymentLinkReadiness: { paymentLinkFulfillmentReady?: boolean } = {};
      if (paymentLinkViewer?.id === estimate.idUser && estimate.dealerModeSnapshot === DealerMode.INTERNAL &&
          estimate.status?.name === 'Active' && !estimate.order) {
        let ready = false;
        try {
          const state = fulfillmentState(estimate);
          ready = !state.eligible || (state.locked && !state.choice) ||
            (state.choice === 'INSTALLATION' && Object.values(InstallationJobStatus).includes(estimate.installationJob?.status)) ||
            ((state.choice === 'PICKUP' || state.choice === 'DELIVERY') && isUUID(state.revision ?? ''));
        } catch {
          // An incomplete saved choice must not fail the whole list or enable the action.
        }
        paymentLinkReadiness = { paymentLinkFulfillmentReady: ready };
      }
      return {
        ...result,
        firstPaymentExpiresAt: firstPaymentExpiresAt(estimate),
        ...estimatePaymentState(estimate.payments),
        ...paymentLinkReadiness,
        ...(viewer && { lifecycleAction: estimateLifecycleAction(estimate, viewer) }),
        ...(projectShortcut && { paymentShortcut }),
        ...buildMaterialEarningsReportForRead(estimate),
        dealerNetwork: networkPresentation(estimate),
        manualDiscountSummary: calculateEstimateDiscount(estimate),
        installationSummary: buildEstimateInstallationSummary(estimate.installationJob),
        installationJob: estimate.installationJob
          ? { id: estimate.installationJob.id, status: estimate.installationJob.status,
              canDeleteWithEstimate: canDeleteEstimateInstallation(estimate, estimate.installationJob) } : null,
      };
    }));
  }

  async findAllForUser(user: AuthUser) {
    if (isPrivileged(user)) {
      return this.estimates({ where: {}, viewer: user });
    }

    return this.estimates({
      where: { idUser: { in: await descendantIds(this.prisma, user) } },
      viewer: user,
    });
  }

  async findOneForUser(id: number, user: AuthUser, options?: { refreshDraftPlan: boolean; customerTaxPercent?: string }) {
    const estimate = await this.estimate({ id }, options, user);
    if (!estimate)
      throw new NotFoundException(`Estimate with ID #${id} not found.`);

    if (isPrivileged(user)) return estimate;

    if (!await canAccessOwner(this.prisma, estimate.idUser, user)) {
      throw new NotFoundException(`Estimate with ID #${id} not found.`);
    }

    return estimate;
  }

  // =====================================================
  // FLUJO PERSISTENTE
  // =====================================================

  /**
   * Crea inmediatamente un Estimate vacío en DB.
   * Las piezas se agregarán posteriormente una por una.
   */
  async createEmptyEstimate(
    dto: CreateEstimateHeaderDto,
    userId: number,
  ): Promise<EstimateWithRelations> {
    return this.prisma.$transaction(async (tx) => {
      // Ordena la creación con los cambios administrativos del plan de ganancias.
      await tx.$queryRaw`SELECT id FROM User WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          parentDealerId: true,
          networkTaxRate: true,
          networkSuspended: true,
          isTaxExempt: true,
          markupOverride: true,
          dealerMode: true,
          dealerEarningsPlanId: true,
          role: {
            select: {
              name: true,
              markup: true,
            },
          },
        },
      });

      if (!user) {
        throw new NotFoundException('User not found');
      }

      const taxParameter = await tx.globalParameter.findUnique({
        where: {
          key: GlobalParameterKey.SALES_TAX,
        },
      });

      if (!taxParameter) {
        throw new InternalServerErrorException('SALES_TAX config missing.');
      }

      const activeStatus = await tx.estimateStatus.findUnique({
        where: {
          name: 'Active',
        },
        select: {
          id: true,
        },
      });

      if (!activeStatus) {
        throw new InternalServerErrorException(
          'EstimateStatus "Active" not seeded.',
        );
      }

      const expiresAt = await this.getEstimateExpirationDate(
        tx as PrismaTransactionClient,
      );

      if (dto.customerTaxPercent !== undefined && user.role.name !== 'dealer') throw new ForbiddenException();
      const customerTaxRate = customerTaxInput(dto) ?? new Decimal(0);

      const network = await createNetworkSnapshot(tx, user, taxParameter.value.toString());
      const factoryTaxRate = networkAccountTaxRate(user, taxParameter.value.toString());
      const ownerMarkupSnapshot = network ? new Decimal(network.rootMarkup) : this.resolveBaseMarkupForUser(user);
      const ownerIsDealer = user.role.name === 'dealer';
      const earningsPlan = ownerIsDealer && !user.parentDealerId && user.dealerMode === DealerMode.INTERNAL
        ? await loadActiveEarningsPlan(tx, user.dealerEarningsPlanId) : null;

      const estimateTotals = this.pieceCalculator.calculateEstimateTotals(
        [],
        factoryTaxRate,
        customerTaxRate,
      );

      const sequence = await tx.estimateSequence.create({
        data: {},
      });

      const nextNumber = String(190909 + sequence.id);

      const paymentPlanSnapshot = await resolveNewPlan(tx, network?.billingAccountId ?? userId);
      const createdBase = await tx.estimate.create({
        data: {
          ...(network ? { dealerNetworkSnapshot: network as unknown as Prisma.InputJsonValue, networkBillingPriceT: 0, networkRootPriceT: 0, networkSubdealerPriceT: 0 } : {}),
          paymentPlanSnapshot: paymentPlanSnapshot as unknown as Prisma.InputJsonValue,
          ...(earningsPlan ? { dealerEarningsPlanSnapshot: earningsPlan } : {}),
          number: nextNumber,
          name: dto.name,
          expiresAt,
          standardExpiresAt: expiresAt,
          promotionContext: [],

          customerFirstName: dto.customerFirstName ?? null,
          customerLastName: dto.customerLastName ?? null,
          customerEmail: dto.customerEmail ?? null,
          customerPhone: dto.customerPhone ?? null,
          customerStreet: dto.customerStreet ?? null,
          customerAddressLine2: normalizeAddressLine2(dto.customerAddressLine2) ?? null,
          customerCity: dto.customerCity ?? null,
          customerState: dto.customerState ?? null,
          customerPostalCode: dto.customerPostalCode ?? null,

          units: 0,

          dealerModeSnapshot: ownerIsDealer ? user.dealerMode : null,
          ownerMarkupSnapshot: new Prisma.Decimal(
            ownerMarkupSnapshot.toFixed(18),
          ),

          rateT: estimateTotals.rateT,
          priceT: estimateTotals.priceT,
          netProfit: estimateTotals.netProfit,

          taxRate: estimateTotals.taxRate,
          taxAmount: estimateTotals.taxAmount,
          totalPayable: estimateTotals.totalPayable,

          customerPriceT: estimateTotals.customerPriceT,
          customerTaxRate: estimateTotals.customerTaxRate,
          customerTaxAmount: estimateTotals.customerTaxAmount,
          customerTotalPayable: estimateTotals.customerTotalPayable,

          netProfitD: estimateTotals.netProfitD,

          status: {
            connect: {
              id: activeStatus.id,
            },
          },

          user: {
            connect: {
              id: userId,
            },
          },
        },
        select: {
          id: true,
        },
      });

      const createdEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        createdBase.id,
      );

      if (!createdEstimate) {
        throw new InternalServerErrorException(
          'Estimate could not be loaded after creation.',
        );
      }

      await this.logs.log({
        action: 'CREATE',
        entityType: 'Estimate',
        entityId: createdEstimate.id,
        userId,
        message: `Estimate created (#${createdEstimate.number})`,
        before: null,
        after: EstimateAuditSnapshotBuilder.build(createdEstimate),
        meta: {
          source: 'EstimatesService.createEmptyEstimate',
        },
      }, tx);

      return createdEstimate as EstimateWithRelations;
    });
  }

  async duplicateEstimate(id: number, dto: DuplicateEstimateDto, actor: AuthUser) {
    // No usar findOneForUser: sus sincronizaciones modificarían el original.
    const readSource = (db: PrismaTransactionClient) => db.estimate.findUnique({
      where: { id }, include: estimateDuplicationInclude,
    });
    const before = await readSource(this.prisma);
    assertEstimateDuplicationAccess(before, actor, !!before && await canAccessOwner(this.prisma, before.idUser, actor));
    if (typeof dto.includeInstallation !== 'boolean') {
      throw new BadRequestException('Choose whether to include installation.');
    }
    if (dto.includeInstallation && (!before.installationJob ||
        before.installationJob.status === InstallationJobStatus.CANCELED)) {
      throw new ConflictException('This estimate does not include installation. Duplicate materials only.');
    }
    // La validación externa se hace antes de abrir la transacción y antes de crear datos.
    const coverage = dto.includeInstallation
      ? await this.installationWorkflow.prepareDuplicateInstallation(before.installationJob!)
      : null;

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${id} FOR UPDATE`;
      const source = await readSource(tx);
      assertEstimateDuplicationAccess(source, actor, !!source && await canAccessOwner(tx, source.idUser, actor));
      if (coverage && JSON.stringify(source.installationJob) !== JSON.stringify(before.installationJob)) {
        throw new ConflictException('The installation changed while preparing the copy. Please try again.');
      }
      await assertNoPendingMaterialRevision(tx, id);
      await tx.$queryRaw`SELECT id FROM User WHERE id = ${source.idUser} FOR UPDATE`;
      const owner = await tx.user.findUniqueOrThrow({
        where: { id: source.idUser }, include: { role: true },
      });
      assertEstimateDuplicationAccess({ ...source, user: owner }, actor, await canAccessOwner(tx, owner.id, actor));

      const ownerIsDealer = owner.role.name === 'dealer';
      const earningsPlan = ownerIsDealer && !owner.parentDealerId && owner.dealerMode === DealerMode.INTERNAL
        ? await loadActiveEarningsPlan(tx, owner.dealerEarningsPlanId) : null;

      const activeStatus = await tx.estimateStatus.findUnique({ where: { name: 'Active' } });
      if (!activeStatus) throw new InternalServerErrorException('EstimateStatus "Active" not seeded.');
      const taxParameter = await tx.globalParameter.findUnique({ where: { key: GlobalParameterKey.SALES_TAX } });
      if (!taxParameter) throw new InternalServerErrorException('SALES_TAX config missing.');
      const network = await createNetworkSnapshot(tx, owner, taxParameter.value.toString());
      const ownerMarkup = network ? new Decimal(network.rootMarkup) : this.resolveBaseMarkupForUser(owner);
      const paymentPlan = await resolveNewPlan(tx, network?.billingAccountId ?? owner.id);

      const cache = this.pieceCalculator.createCalculationCache();
      cache.networkSnapshot = network;
      cache.promotions = await this.promotions.eligible(owner.id, tx);
      const calculated: CalculatedPieceCombined[] = [];
      for (const piece of source.pieces) {
        calculated.push(await this.pieceCalculator.calculatePieceMetrics(
          this.buildPieceDtoFromPersistedPiece(piece, Number(piece.dealerMarkup) * 100, false),
          ownerMarkup, tx, cache,
        ));
      }
      const totals = this.pieceCalculator.calculateEstimateTotals(
        calculated,
        networkAccountTaxRate(owner, taxParameter.value.toString()),
        new Decimal(source.customerTaxRate.toString()),
      );
      const standardExpiresAt = await this.getEstimateExpirationDate(tx);
      const promotionExpiresAt = promotionDeadline(calculated);
      const sequence = await tx.estimateSequence.create({ data: {} });
      // Lista explícita: firmas, pagos, descuentos aprobados y estados anteriores no se heredan.
      const created = await tx.estimate.create({
        data: {
          ...(network ? { dealerNetworkSnapshot: network as unknown as Prisma.InputJsonValue, networkBillingPriceT: 0, networkRootPriceT: 0, networkSubdealerPriceT: 0 } : {}),
          ...totals,
          number: String(190909 + sequence.id),
          name: dto.name?.trim() || `${source.name.slice(0, 248)} (copy)`,
          idUser: owner.id,
          statusId: activeStatus.id,
          units: calculated.reduce((total, piece) => total + piece.qty, 0),
          customerFirstName: source.customerFirstName,
          customerLastName: source.customerLastName,
          customerEmail: source.customerEmail,
          customerPhone: source.customerPhone,
          customerStreet: source.customerStreet,
          customerAddressLine2: source.customerAddressLine2,
          customerCity: source.customerCity,
          customerState: source.customerState,
          customerPostalCode: source.customerPostalCode,
          dealerModeSnapshot: ownerIsDealer ? owner.dealerMode : null,
          ownerMarkupSnapshot: new Prisma.Decimal(ownerMarkup.toFixed(18)),
          paymentPlanSnapshot: paymentPlan as unknown as Prisma.InputJsonValue,
          ...(earningsPlan ? { dealerEarningsPlanSnapshot: earningsPlan } : {}),
          standardExpiresAt,
          promotionExpiresAt,
          expiresAt: effectiveExpiry(standardExpiresAt, promotionExpiresAt),
          promotionContext: calculated.flatMap(piece => piece.promotionSnapshot ? [piece.promotionSnapshot] : []) as Prisma.InputJsonValue,
        },
        select: { id: true, number: true },
      });
      for (const piece of calculated) {
        const saved = await tx.piece.create({
          data: { ...await this.buildPiecePersistenceWithEnergy(tx, piece), idEst: created.id },
          select: { id: true },
        });
        await this.replacePieceMuntin(tx, saved.id, piece.muntin);
      }
      if (coverage) {
        await this.installationWorkflow.duplicateInstallationInTransaction(
          created.id, source.installationJob!, actor, coverage, tx,
        );
      }
      if (ownerIsDealer) {
        // CITY_FEE pertenece al trámite anterior; los cargos CUSTOM son del dealer.
        const charges = source.customerCharges.filter(charge =>
          charge.source === 'CUSTOM' || (coverage && charge.source !== 'CITY_FEE'),
        );
        if (charges.length) await tx.estimateCustomerCharge.createMany({
          data: charges.map(charge => {
            const internalSystemCharge = owner.dealerMode === DealerMode.INTERNAL && charge.origin === 'SYSTEM';
            const allowedInternalPricing = (charge.pricingMode === 'PERCENTAGE' || charge.pricingMode === 'AMOUNT') &&
              new Decimal(charge.pricingValue.toString()).gte(0);
            return {
              estimateId: created.id,
              origin: charge.origin,
              source: charge.source,
              sourceKey: charge.sourceKey,
              sourceRefId: charge.sourceRefId,
              description: charge.description,
              pricingMode: internalSystemCharge && !allowedInternalPricing ? 'AMOUNT' : charge.pricingMode,
              pricingValue: internalSystemCharge && !allowedInternalPricing ? new Prisma.Decimal(0) : charge.pricingValue,
              usedInCustomerQuote: internalSystemCharge ? true : charge.usedInCustomerQuote,
              systemAmountSnapshot: charge.systemAmountSnapshot,
              sortOrder: charge.sortOrder,
            };
          }),
        });
      }
      await this.logs.log({
        action: 'CREATE', entityType: 'Estimate', entityId: created.id, userId: actor.id,
        message: `Estimate #${created.number} duplicated from #${source.number}.`,
        after: { ...created, idUser: owner.id, units: calculated.reduce((total, piece) => total + piece.qty, 0) },
        meta: { source: 'EstimatesService.duplicateEstimate', sourceEstimateId: id, includeInstallation: dto.includeInstallation },
      }, tx);
      return created;
    }, { timeout: 90000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  /**
   * Actualiza únicamente los datos del encabezado.
   * Nunca crea, actualiza ni elimina piezas.
   */
  async updateManualDiscount(estimateId: number, dto: UpdateEstimateDiscountDto, actor: AuthUser) {
    if (actor.role?.name !== 'admin') throw new ForbiddenException('Only administrators can change an estimate discount.');
    const separateDiscounts = dto.material !== undefined || dto.installation !== undefined;
    const entries: Array<{ scope: 'MATERIAL' | 'INSTALLATION'; type: 'PERCENTAGE' | 'AMOUNT'; value: string }> = [];
    const addRule = (scope: unknown, type: unknown, value: unknown) => {
      if (scope != null && scope !== 'MATERIAL' && scope !== 'INSTALLATION') {
        throw new BadRequestException('Additional discounts can apply only to material or installation totals.');
      }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 ||
          (value > 0 && !estimateDiscountConfig({ scope, type, value: String(value) }))) {
        throw new BadRequestException('Choose a valid discount scope, type and value. Percentages cannot exceed 100%.');
      }
      if (value > 0) entries.push({ scope: scope as 'MATERIAL' | 'INSTALLATION', type: type as 'PERCENTAGE' | 'AMOUNT', value: String(value) });
    };
    if (separateDiscounts) {
      if (dto.material === undefined || dto.installation === undefined || dto.scope !== undefined || dto.type !== undefined || dto.value !== undefined) {
        throw new BadRequestException('Send both material and installation discounts, using null for a discount to remove. Do not mix discount formats.');
      }
      for (const [scope, rule] of [['MATERIAL', dto.material], ['INSTALLATION', dto.installation]] as const) {
        if (rule !== null) addRule(scope, rule?.type, rule?.value);
      }
    } else {
      // Existing clients keep their previous replace-one-discount behavior.
      addRule(dto.scope, dto.type, dto.value);
    }
    const metadata = { updatedById: actor.id, updatedAt: new Date().toISOString() };
    const material = entries.find((entry) => entry.scope === 'MATERIAL');
    const config: EstimateDiscountConfig | null = entries.length === 0 ? null
      : entries.length === 1 ? {
          ...entries[0], ...metadata,
          ...(material ? { materialDiscountBasis: 'BEFORE_TAX' as const } : {}),
        }
      : {
          scope: 'MULTIPLE',
          material: { type: material!.type, value: material!.value },
          installation: { type: entries[1].type, value: entries[1].value },
          materialDiscountBasis: 'BEFORE_TAX', ...metadata,
        };
    await withAgreementTransaction(this.prisma, estimateId, async (tx) => {
      const estimate = await this.getEstimateWithRelationsInTransaction(tx, estimateId);
      await this.assertEstimateCanBeEdited(estimate, estimateId, actor.id, tx);
      if (estimate!.payments.some((p) => ['PENDING', 'PAID', 'REFUNDED'].includes(p.status))) {
        throw new BadRequestException('The discount cannot change after payment or while checkout is pending. Cancel the unpaid checkout first.');
      }
      if (config) {
        const job = await tx.installationJob.findUnique({
          where: { estimateId },
          include: { quotes: { orderBy: { version: 'desc' }, take: 1 }, permit: true },
        });
        if (entries.some((entry) => entry.scope === 'INSTALLATION') && !hasDiscountableInstallation(job)) {
          throw new BadRequestException('Include installation with a positive calculated total before applying an installation discount.');
        }
        for (const entry of entries) {
          const summary = calculateEstimateDiscount({ ...estimate!, manualDiscount: {
            ...entry, ...(entry.scope === 'MATERIAL' ? { materialDiscountBasis: 'BEFORE_TAX' } : {}),
          } }, job);
          if (!summary || Number(summary.base) <= 0) throw new BadRequestException('The selected total has no amount to discount.');
          if (entry.type === 'AMOUNT' && Number(entry.value) > Number(summary.base)) throw new BadRequestException('The discount cannot exceed the selected total.');
        }
      }
      await tx.estimate.update({ where: { id: estimateId }, data: {
        manualDiscount: config ?? Prisma.DbNull,
      } });
      await tx.eventLog.create({ data: {
        action: 'UPDATE', entityType: 'Estimate', entityId: estimateId, userId: actor.id,
        message: config ? `Additional discount: ${entries.map((entry) => `${entry.value} ${entry.type} on ${entry.scope}`).join('; ')}.` : 'Additional discount removed.',
      } });
    });
    return this.findOneForUser(estimateId, actor);
  }

  async updateEstimateHeader(
    estimateId: number,
    dto: UpdateEstimateHeaderDto,
    userId: number,
  ): Promise<EstimateWithRelations> {
    return withAgreementTransaction(this.prisma, estimateId, async (tx) => {
      const beforeEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      const customerTaxRate = customerTaxInput(dto);
      const taxChanged = customerTaxRate !== undefined && beforeEstimate != null &&
        !customerTaxRate.eq(beforeEstimate.customerTaxRate.toString());
      const actor = await this.assertEstimateCanBeEdited(
        beforeEstimate,
        estimateId,
        userId,
        tx as PrismaTransactionClient,
        false,
        !taxChanged,
      );
      if (dto.customerTaxPercent !== undefined &&
          (!['dealer', 'operator', 'admin'].includes(actor.role.name) ||
            !(beforeEstimate.dealerModeSnapshot || beforeEstimate.dealerNetworkSnapshot))) {
        throw new ForbiddenException();
      }

      const headerData: Prisma.EstimateUpdateInput = {
        ...(dto.name !== undefined
          ? {
              name: dto.name,
            }
          : {}),

        ...(dto.customerFirstName !== undefined
          ? {
              customerFirstName: dto.customerFirstName,
            }
          : {}),

        ...(dto.customerLastName !== undefined
          ? {
              customerLastName: dto.customerLastName,
            }
          : {}),

        ...(dto.customerEmail !== undefined
          ? {
              customerEmail: dto.customerEmail,
            }
          : {}),

        ...(dto.customerPhone !== undefined
          ? {
              customerPhone: dto.customerPhone,
            }
          : {}),

        ...(dto.customerStreet !== undefined
          ? {
              customerStreet: dto.customerStreet,
            }
          : {}),

        ...(dto.customerAddressLine2 !== undefined
          ? { customerAddressLine2: normalizeAddressLine2(dto.customerAddressLine2) }
          : {}),

        ...(dto.customerCity !== undefined
          ? {
              customerCity: dto.customerCity,
            }
          : {}),

        ...(dto.customerState !== undefined
          ? {
              customerState: dto.customerState,
            }
          : {}),

        ...(dto.customerPostalCode !== undefined
          ? {
              customerPostalCode: dto.customerPostalCode,
            }
          : {}),
      };

      if (Object.keys(headerData).length > 0) {
        await tx.estimate.update({
          where: {
            id: estimateId,
          },
          data: headerData,
        });
      }

      // Contact-only saves must preserve the amounts of previously signed versions.
      if (taxChanged) {
        await this.updateEstimateTotalsFromPersistedPieces(
          tx as PrismaTransactionClient, estimateId,
          new Decimal(beforeEstimate.taxRate.toString()), customerTaxRate,
        );
      }

      const updatedEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      if (!updatedEstimate) {
        throw new NotFoundException(
          `Estimate #${estimateId} not found after header update.`,
        );
      }

      await this.logs.log({
        action: 'UPDATE',
        entityType: 'Estimate',
        entityId: updatedEstimate.id,
        userId,
        message: `Estimate header updated (#${updatedEstimate.number})`,
        before: EstimateAuditSnapshotBuilder.build(beforeEstimate),
        after: EstimateAuditSnapshotBuilder.build(updatedEstimate),
        meta: {
          source: 'EstimatesService.updateEstimateHeader',
        },
      });

      return updatedEstimate as EstimateWithRelations;
    });
  }

  /**
   * Calcula y guarda una pieza nueva.
   * Después actualiza los totales del Estimate.
   */
  async addPieceToEstimate(
    estimateId: number,
    dto: CreatePieceDto,
    userId: number,
  ): Promise<EstimateWithRelations> {
    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
      },
      include: {
        role: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return withAgreementTransaction(this.prisma, estimateId, async (tx) => {
      const beforeEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      await this.assertEstimateCanBeEdited(
        beforeEstimate,
        estimateId,
        userId,
        tx as PrismaTransactionClient,
      );

      const effectiveMarkupDecimal = new Decimal(
        beforeEstimate!.ownerMarkupSnapshot.toString(),
      );

      const cache = this.pieceCalculator.createCalculationCache();
      cache.networkSnapshot = networkSnapshot(beforeEstimate);
      cache.promotions = await this.promotions.eligible(
        beforeEstimate!.idUser,
        tx,
      );

      const calculatedPiece = await this.pieceCalculator.calculatePieceMetrics(
        dto,
        effectiveMarkupDecimal,
        tx as PrismaTransactionClient,
        cache,
      );

      const pieceData =
        await this.buildPiecePersistenceWithEnergy(tx, calculatedPiece);

      const createdPiece = await tx.piece.create({
        data: {
          ...pieceData,
          idEst: estimateId,
        },
        select: {
          id: true,
        },
      });

      await this.replacePieceMuntin(
        tx as PrismaTransactionClient,
        createdPiece.id,
        calculatedPiece.muntin,
      );

      const factoryTaxRate = new Decimal(beforeEstimate!.taxRate.toString());

      const customerTaxRate = new Decimal(
        beforeEstimate!.customerTaxRate.toString(),
      );

      await this.updateEstimateTotalsFromPersistedPieces(
        tx as PrismaTransactionClient,
        estimateId,
        factoryTaxRate,
        customerTaxRate,
      );

      await this.installationWorkflow.refreshUnpaidDealerMeasurements(estimateId, tx as PrismaTransactionClient);

      const updatedEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      if (!updatedEstimate) {
        throw new NotFoundException(
          `Estimate #${estimateId} not found after adding piece.`,
        );
      }

      await this.logs.log({
        action: 'UPDATE',
        entityType: 'Estimate',
        entityId: updatedEstimate.id,
        userId,
        message: `Piece added to Estimate #${updatedEstimate.number}`,
        before: EstimateAuditSnapshotBuilder.build(beforeEstimate),
        after: EstimateAuditSnapshotBuilder.build(updatedEstimate),
        meta: {
          source: 'EstimatesService.addPieceToEstimate',
          pieceId: createdPiece.id,
        },
      });

      return updatedEstimate as EstimateWithRelations;
    });
  }

  /**
   * Recalcula y actualiza una pieza existente.
   * Después actualiza los totales del Estimate.
   */
  async updatePieceInEstimate(
    estimateId: number,
    pieceId: number,
    dto: CreatePieceDto,
    userId: number,
  ): Promise<EstimateWithRelations> {
    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
      },
      include: {
        role: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return withAgreementTransaction(this.prisma, estimateId, async (tx) => {
      const beforeEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      await this.assertEstimateCanBeEdited(
        beforeEstimate,
        estimateId,
        userId,
        tx as PrismaTransactionClient,
      );

      const effectiveMarkupDecimal = new Decimal(
        beforeEstimate!.ownerMarkupSnapshot.toString(),
      );

      const existingPiece = beforeEstimate!.pieces.find(
        (piece) => piece.id === pieceId,
      );

      if (!existingPiece) {
        throw new NotFoundException(
          `Piece #${pieceId} was not found in Estimate #${estimateId}.`,
        );
      }

      const cache = this.pieceCalculator.createCalculationCache();
      cache.networkSnapshot = networkSnapshot(beforeEstimate);
      cache.promotions = this.promotionsForSavedPiece(
        beforeEstimate!,
        existingPiece,
      );
      withStoredPieceDesign(dto, existingPiece);

      const calculatedPiece = await this.pieceCalculator.calculatePieceMetrics(
        dto,
        effectiveMarkupDecimal,
        tx as PrismaTransactionClient,
        cache,
      );

      const pieceData =
        await this.buildPiecePersistenceWithEnergy(tx, calculatedPiece, existingPiece);

      await tx.piece.update({
        where: {
          id: pieceId,
        },
        data: pieceData,
      });

      await this.replacePieceMuntin(
        tx as PrismaTransactionClient,
        pieceId,
        calculatedPiece.muntin,
      );

      const factoryTaxRate = new Decimal(beforeEstimate!.taxRate.toString());

      const customerTaxRate = new Decimal(
        beforeEstimate!.customerTaxRate.toString(),
      );

      await this.updateEstimateTotalsFromPersistedPieces(
        tx as PrismaTransactionClient,
        estimateId,
        factoryTaxRate,
        customerTaxRate,
      );

      await this.installationWorkflow.refreshUnpaidDealerMeasurements(estimateId, tx as PrismaTransactionClient);

      const updatedEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      if (!updatedEstimate) {
        throw new NotFoundException(
          `Estimate #${estimateId} not found after updating piece.`,
        );
      }

      await this.logs.log({
        action: 'UPDATE',
        entityType: 'Estimate',
        entityId: updatedEstimate.id,
        userId,
        message: `Piece updated in Estimate #${updatedEstimate.number}`,
        before: EstimateAuditSnapshotBuilder.build(beforeEstimate),
        after: EstimateAuditSnapshotBuilder.build(updatedEstimate),
        meta: {
          source: 'EstimatesService.updatePieceInEstimate',
          pieceId,
        },
      });

      return updatedEstimate as EstimateWithRelations;
    });
  }

  /** Explicitly refreshes energy values without recalculating prices or payment plans. */
  async refreshEnergyRatings(estimateId: number, userId: number): Promise<EstimateWithRelations> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
      const before = await this.getEstimateWithRelationsInTransaction(tx, estimateId);
      await this.assertEstimateCanBeEdited(before, estimateId, userId, tx);
      for (const piece of before!.pieces) {
        const energy = await buildEnergyPersistence(tx, {
          ...piece, isLinear: piece.prod.kind === 'LINEAR_MATERIAL',
        });
        await tx.piece.update({ where: { id: piece.id }, data: energy });
      }
      const after = await this.getEstimateWithRelationsInTransaction(tx, estimateId);
      if (!after) throw new NotFoundException(`Estimate #${estimateId} not found.`);
      await invalidateChangedAgreements(tx, estimateId);
      await this.logs.log({
        action: 'UPDATE', entityType: 'Estimate', entityId: estimateId, userId,
        message: `Energy ratings refreshed in Estimate #${after.number}`,
        before: EstimateAuditSnapshotBuilder.build(before),
        after: EstimateAuditSnapshotBuilder.build(after),
        meta: { source: 'EstimatesService.refreshEnergyRatings' },
      });
      return after;
    }, { timeout: 30000 });
  }

  /**
   * Cambia solamente el Mark de una pieza.
   * Los importes y la configuración técnica permanecen intactos.
   */
  async updatePieceMarkInEstimate(
    estimateId: number,
    pieceId: number,
    dto: UpdatePieceMarkDto,
    userId: number,
  ): Promise<EstimateWithRelations> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
      const beforeEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      await this.assertEstimateCanBeEdited(
        beforeEstimate,
        estimateId,
        userId,
        tx as PrismaTransactionClient,
      );

      const existingPiece = beforeEstimate!.pieces.find(
        (piece) => piece.id === pieceId,
      );

      if (!existingPiece) {
        throw new NotFoundException(
          `Piece #${pieceId} was not found in Estimate #${estimateId}.`,
        );
      }

      await tx.piece.update({
        where: { id: pieceId },
        data: { mark: dto.mark },
      });

      const updatedEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      if (!updatedEstimate) {
        throw new NotFoundException(
          `Estimate #${estimateId} not found after updating the Piece Mark.`,
        );
      }

      await this.logs.log({
        action: 'UPDATE',
        entityType: 'Estimate',
        entityId: updatedEstimate.id,
        userId,
        message: `Piece Mark updated in Estimate #${updatedEstimate.number}`,
        before: EstimateAuditSnapshotBuilder.build(beforeEstimate),
        after: EstimateAuditSnapshotBuilder.build(updatedEstimate),
        meta: {
          source: 'EstimatesService.updatePieceMarkInEstimate',
          pieceId,
        },
      });

      return updatedEstimate as EstimateWithRelations;
    });
  }

  /**
   * Aplica el mismo Dealer Markup a todas las piezas
   * mediante una sola transacción.
   */
  async applyGeneralDealerMarkupToEstimate(
    estimateId: number,
    dealerMarkupPercent: number,
    userId: number,
  ): Promise<EstimateWithRelations> {
    if (!Number.isFinite(dealerMarkupPercent) || dealerMarkupPercent < 0) {
      throw new BadRequestException(
        'Dealer Markup must be greater than or equal to zero.',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
      },
      include: {
        role: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return withAgreementTransaction(this.prisma, estimateId, async (tx) => {
      const beforeEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      await this.assertEstimateCanBeEdited(
        beforeEstimate,
        estimateId,
        userId,
        tx as PrismaTransactionClient,
      );

      const effectiveMarkupDecimal = new Decimal(
        beforeEstimate!.ownerMarkupSnapshot.toString(),
      );

      if (!beforeEstimate!.pieces.length) {
        throw new BadRequestException(
          'Add at least one Piece before applying General Dealer Markup.',
        );
      }

      const cache = this.pieceCalculator.createCalculationCache();
      cache.networkSnapshot = networkSnapshot(beforeEstimate);

      const calculatedPieces: Array<{
        pieceId: number;
        calculatedPiece: CalculatedPieceCombined;
      }> = [];

      // Primero calculamos todas las piezas.
      // Si una falla, todavía no se ha modificado ninguna.
      for (const persistedPiece of beforeEstimate!.pieces) {
        cache.promotions = this.promotionsForSavedPiece(
          beforeEstimate!,
          persistedPiece,
        );
        const pieceDto = this.buildPieceDtoFromPersistedPiece(
          persistedPiece,
          dealerMarkupPercent,
        );

        const calculatedPiece =
          await this.pieceCalculator.calculatePieceMetrics(
            pieceDto,
            effectiveMarkupDecimal,
            tx as PrismaTransactionClient,
            cache,
          );

        calculatedPieces.push({
          pieceId: persistedPiece.id,
          calculatedPiece,
        });
      }

      // Las actualizaciones comienzan solamente después
      // de que todas las piezas fueron calculadas.
      for (const item of calculatedPieces) {
        const pieceData = this.buildCalculatedPiecePersistenceData(
          item.calculatedPiece,
        );

        await tx.piece.update({
          where: {
            id: item.pieceId,
          },
          data: pieceData,
        });

        await this.replacePieceMuntin(
          tx as PrismaTransactionClient,
          item.pieceId,
          item.calculatedPiece.muntin,
        );
      }

      const factoryTaxRate = new Decimal(beforeEstimate!.taxRate.toString());

      const customerTaxRate = new Decimal(
        beforeEstimate!.customerTaxRate.toString(),
      );

      await this.updateEstimateTotalsFromPersistedPieces(
        tx as PrismaTransactionClient,
        estimateId,
        factoryTaxRate,
        customerTaxRate,
      );

      await this.installationWorkflow.refreshUnpaidDealerMeasurements(estimateId, tx as PrismaTransactionClient);

      const updatedEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      if (!updatedEstimate) {
        throw new NotFoundException(
          `Estimate #${estimateId} not found after applying General Dealer Markup.`,
        );
      }

      await this.logs.log({
        action: 'UPDATE',
        entityType: 'Estimate',
        entityId: updatedEstimate.id,
        userId,

        message: `General Dealer Markup applied to Estimate #${updatedEstimate.number}`,

        before: EstimateAuditSnapshotBuilder.build(beforeEstimate),

        after: EstimateAuditSnapshotBuilder.build(updatedEstimate),

        meta: {
          source: 'EstimatesService.applyGeneralDealerMarkupToEstimate',

          dealerMarkupPercent,
          updatedPieceCount: calculatedPieces.length,
        },
      });

      return updatedEstimate as EstimateWithRelations;
    });
  }

  /**
   * Aplica Frame Color, Tint o Coating a todas las piezas
   * mediante una sola transacción.
   */
  async applyBulkPieceAttributeToEstimate(
    estimateId: number,
    changes: BulkPieceAttributeUpdate,
    userId: number,
  ): Promise<EstimateWithRelations> {
    const providedChanges = [
      changes.idFC !== undefined,
      changes.idTint !== undefined,
      changes.idCoat !== undefined,
    ].filter(Boolean).length;

    if (providedChanges !== 1) {
      throw new BadRequestException(
        'Exactly one bulk Piece attribute must be provided.',
      );
    }

    for (const [field, value] of Object.entries(changes)) {
      if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
        throw new BadRequestException(`${field} must be a positive integer.`);
      }
    }

    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
      },
      include: {
        role: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return withAgreementTransaction(this.prisma, estimateId, async (tx) => {
      const beforeEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      await this.assertEstimateCanBeEdited(
        beforeEstimate,
        estimateId,
        userId,
        tx as PrismaTransactionClient,
      );

      const effectiveMarkupDecimal = new Decimal(
        beforeEstimate!.ownerMarkupSnapshot.toString(),
      );

      if (!beforeEstimate!.pieces.length) {
        throw new BadRequestException(
          'Add at least one Piece before applying a bulk update.',
        );
      }

      const cache = this.pieceCalculator.createCalculationCache();
      cache.networkSnapshot = networkSnapshot(beforeEstimate);

      const calculatedPieces: Array<{
        pieceId: number;
        calculatedPiece: CalculatedPieceCombined;
      }> = [];

      // Primero se calculan todas las piezas.
      // Si alguna falla, todavía no se ha modificado ninguna.
      for (const persistedPiece of beforeEstimate!.pieces) {
        cache.promotions = this.promotionsForSavedPiece(
          beforeEstimate!,
          persistedPiece,
        );
        const currentDealerMarkupPercent =
          Number(persistedPiece.dealerMarkup.toString()) * 100;

        const pieceDto = this.buildPieceDtoFromPersistedPiece(
          persistedPiece,
          currentDealerMarkupPercent,
        );

        const isLinearMaterial = persistedPiece.prod.kind === 'LINEAR_MATERIAL';

        if (changes.idFC !== undefined) {
          pieceDto.idFC = changes.idFC;
        }

        if (changes.idTint !== undefined) {
          pieceDto.idTint = isLinearMaterial ? null : changes.idTint;
        }

        if (changes.idCoat !== undefined) {
          pieceDto.idCoat = isLinearMaterial ? null : changes.idCoat;
        }

        const calculatedPiece =
          await this.pieceCalculator.calculatePieceMetrics(
            pieceDto,
            effectiveMarkupDecimal,
            tx as PrismaTransactionClient,
            cache,
          );

        calculatedPieces.push({
          pieceId: persistedPiece.id,
          calculatedPiece,
        });
      }

      // Las actualizaciones comienzan únicamente después
      // de calcular correctamente todas las piezas.
      for (const item of calculatedPieces) {
        const pieceData = await this.buildPiecePersistenceWithEnergy(
          tx,
          item.calculatedPiece,
          beforeEstimate!.pieces.find((piece) => piece.id === item.pieceId),
        );

        await tx.piece.update({
          where: {
            id: item.pieceId,
          },
          data: pieceData,
        });

        await this.replacePieceMuntin(
          tx as PrismaTransactionClient,
          item.pieceId,
          item.calculatedPiece.muntin,
        );
      }

      const factoryTaxRate = new Decimal(beforeEstimate!.taxRate.toString());

      const customerTaxRate = new Decimal(
        beforeEstimate!.customerTaxRate.toString(),
      );

      await this.updateEstimateTotalsFromPersistedPieces(
        tx as PrismaTransactionClient,
        estimateId,
        factoryTaxRate,
        customerTaxRate,
      );

      await this.installationWorkflow.refreshUnpaidDealerMeasurements(estimateId, tx as PrismaTransactionClient);

      const updatedEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      if (!updatedEstimate) {
        throw new NotFoundException(
          `Estimate #${estimateId} not found after applying the bulk Piece update.`,
        );
      }

      await this.logs.log({
        action: 'UPDATE',
        entityType: 'Estimate',
        entityId: updatedEstimate.id,
        userId,
        message: `Bulk Piece attribute updated in Estimate #${updatedEstimate.number}`,
        before: EstimateAuditSnapshotBuilder.build(beforeEstimate),
        after: EstimateAuditSnapshotBuilder.build(updatedEstimate),
        meta: {
          source: 'EstimatesService.applyBulkPieceAttributeToEstimate',
          changes,
          updatedPieceCount: calculatedPieces.length,
        },
      });

      return updatedEstimate as EstimateWithRelations;
    });
  }

  /**
   * Elimina una pieza existente.
   * PieceMuntin se elimina automáticamente por ON DELETE CASCADE.
   */
  async deletePieceFromEstimate(
    estimateId: number,
    pieceId: number,
    userId: number,
  ): Promise<EstimateWithRelations> {
    return withAgreementTransaction(this.prisma, estimateId, async (tx) => {
      const beforeEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      await this.assertEstimateCanBeEdited(
        beforeEstimate,
        estimateId,
        userId,
        tx as PrismaTransactionClient,
      );

      const existingPiece = beforeEstimate!.pieces.find(
        (piece) => piece.id === pieceId,
      );

      if (!existingPiece) {
        throw new NotFoundException(
          `Piece #${pieceId} was not found in Estimate #${estimateId}.`,
        );
      }

      await tx.piece.delete({
        where: {
          id: pieceId,
        },
      });

      const factoryTaxRate = new Decimal(beforeEstimate!.taxRate.toString());

      const customerTaxRate = new Decimal(
        beforeEstimate!.customerTaxRate.toString(),
      );

      await this.updateEstimateTotalsFromPersistedPieces(
        tx as PrismaTransactionClient,
        estimateId,
        factoryTaxRate,
        customerTaxRate,
      );

      await this.installationWorkflow.refreshUnpaidDealerMeasurements(estimateId, tx as PrismaTransactionClient);

      const updatedEstimate = await this.getEstimateWithRelationsInTransaction(
        tx as PrismaTransactionClient,
        estimateId,
      );

      if (!updatedEstimate) {
        throw new NotFoundException(
          `Estimate #${estimateId} not found after deleting piece.`,
        );
      }

      await this.logs.log({
        action: 'UPDATE',
        entityType: 'Estimate',
        entityId: updatedEstimate.id,
        userId,
        message: `Piece deleted from Estimate #${updatedEstimate.number}`,
        before: EstimateAuditSnapshotBuilder.build(beforeEstimate),
        after: EstimateAuditSnapshotBuilder.build(updatedEstimate),
        meta: {
          source: 'EstimatesService.deletePieceFromEstimate',
          pieceId,
        },
      });

      return updatedEstimate as EstimateWithRelations;
    });
  }

  async cancelEstimate(estimateId: number, actor: AuthUser) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
      const estimate = await tx.estimate.findUnique({
        where: { id: estimateId }, include: { status: true, order: true },
      });
      assertEstimateLifecycleAccess(estimate, actor);
      if (!estimate) throw new NotFoundException('Estimate not found.');
      if (estimate.order) throw new BadRequestException('An estimate with an order cannot be canceled here.');
      if (estimate.status.name === CANCELED_ESTIMATE) return { id: estimate.id, status: estimate.status };
      if (!['Active', 'Expired'].includes(estimate.status.name))
        throw new BadRequestException('Only active or expired estimates without payments can be canceled.');
      await assertNoPendingMaterialRevision(tx, estimateId);
      const canceledStatus = await tx.estimateStatus.findUnique({ where: { name: CANCELED_ESTIMATE } });
      if (!canceledStatus) throw new InternalServerErrorException('EstimateStatus "Canceled" not seeded. Apply the pending migration.');
      await this.paymentsService.closeCheckoutsForEstimateCancellation(tx, estimateId);
      await tx.estimate.update({ where: { id: estimateId }, data: { statusId: canceledStatus.id } });
      await this.logs.log({
        action: 'UPDATE', entityType: 'Estimate', entityId: estimate.id, userId: actor.id,
        message: `Estimate canceled (#${estimate.number})`,
        before: { status: estimate.status.name }, after: { status: CANCELED_ESTIMATE },
        meta: { source: 'EstimatesService.cancelEstimate' },
      }, tx);
      return { id: estimate.id, status: canceledStatus };
    }, { timeout: 30_000 });
  }

  reactivateEstimate(estimateId: number, user: AuthUser) {
    return this.recalculateEstimate(estimateId, user, true);
  }

  // Reactivar nunca es solo cambiar el estado: usa el recálculo completo.
  async recalculateEstimate(
    estimateId: number,
    user: AuthUser,
    reactivating = false,
  ): Promise<EstimateWithRelations> {
    const dbUser = await this.prisma.user.findUnique({
      where: { id: user.id },
      include: { role: true },
    });

    if (!dbUser) throw new NotFoundException('User not found');

    const result = await withAgreementTransaction(this.prisma, estimateId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
      const beforeEstimate = await tx.estimate.findUnique({
        where: { id: estimateId },
        include: {
          user: { include: { role: true } },
          status: true,
          order: true,
          payments: { include: { receipts: { select: { id: true }, take: 1 } } },
          pieces: {
            orderBy: { id: 'asc' },
            include: {
              prod: { select: { name: true } },
              syst: { select: { name: true } },
              conf: { select: { conf: true } },
              activeOption: true,
              preparationOption: true,
              sillOption: true,
              reinforcementOption: true,
              pieceMuntin: {
                include: {
                  pattern: true,
                  type: true,
                  panels: {
                    orderBy: { panelIndex: 'asc' },
                  },
                },
              },
            },
          },
        },
      });

      if (!beforeEstimate) {
        throw new NotFoundException(`Estimate #${estimateId} not found.`);
      }

      if (!await canAccessOwner(tx, beforeEstimate.idUser, user)) {
        throw new NotFoundException(`Estimate #${estimateId} not found.`);
      }

      if (estimateDiscountConfig(beforeEstimate.manualDiscount)?.lockedAt) throw new BadRequestException('Paid additional discount terms cannot be recalculated.');
      if (beforeEstimate.promotionLockedAt) throw new BadRequestException('Paid promotion terms cannot be recalculated.');
      const statusName = beforeEstimate.status?.name ?? 'UNKNOWN';

      if (reactivating) {
        assertEstimateLifecycleAccess(beforeEstimate, user);
        if (statusName !== CANCELED_ESTIMATE)
          throw new BadRequestException('Only canceled estimates can be reactivated.');
        if (beforeEstimate.order) throw new BadRequestException('An estimate with an order cannot be reactivated.');
        assertNoEstimatePaymentHistory(beforeEstimate.payments);
        if (needsPaymentReconciliation(beforeEstimate.payments, 'reactivate'))
          throw new BadRequestException('Reconcile the pending payment before reactivating this estimate.');
        await assertNoPendingMaterialRevision(tx, estimateId);
      } else if (statusName === 'Active') {
        // Mantiene el recálculo manual bajo las mismas restricciones que
        // cualquier otra modificación de un Estimate activo.
        await this.assertEstimateCanBeEdited(
          beforeEstimate,
          estimateId,
          user.id,
          tx as PrismaTransactionClient,
          true,
        );
      } else if (statusName === 'Expired') {
        if (isMaterialPaymentLocked(beforeEstimate.payments) ||
            beforeEstimate.payments.some(payment => payment.status === PaymentStatus.PAID || payment.stripeSessionId)) {
          throw new BadRequestException(
            `Estimate #${beforeEstimate.number} cannot be recalculated because its payment process has already started.`,
          );
        }

        if (beforeEstimate.order) {
          throw new BadRequestException(
            `Estimate #${estimateId} already has an order and cannot be recalculated.`,
          );
        }
      } else {
        throw new BadRequestException(
          `Only active or expired estimates can be recalculated. Current status: ${statusName}.`,
        );
      }

      // Recalculate renueva el precio con el markup vigente del dueño,
      // también cuando lo ejecuta un administrador u operador.
      let effectiveMarkupDecimal = this.resolveBaseMarkupForUser(beforeEstimate.user);

      const activeStatus = await tx.estimateStatus.findUnique({
        where: { name: 'Active' },
        select: { id: true },
      });

      if (!activeStatus) {
        throw new InternalServerErrorException(
          'EstimateStatus "Active" not seeded.',
        );
      }

      const taxParameter = await tx.globalParameter.findUnique({
        where: { key: GlobalParameterKey.SALES_TAX },
      });

      if (!taxParameter) {
        throw new InternalServerErrorException('SALES_TAX config missing.');
      }
      const network = await createNetworkSnapshot(tx, beforeEstimate.user, taxParameter.value.toString());
      if (network) effectiveMarkupDecimal = new Decimal(network.rootMarkup);

      // Reading or sharing never reclassifies an estimate. A standalone role/mode
      // transition is captured only by an explicit, permitted recalculate.
      const standaloneTerms: Prisma.EstimateUpdateInput = {};
      if (!network && beforeEstimate.dealerNetworkSnapshot == null) {
        const nextMode = beforeEstimate.user.role.name === 'dealer'
          ? beforeEstimate.user.dealerMode ?? DealerMode.EXTERNAL : null;
        const modeChanged = (beforeEstimate.dealerModeSnapshot ?? null) !== nextMode;
        standaloneTerms.dealerModeSnapshot = nextMode;
        if (modeChanged) {
          standaloneTerms.paymentPlanSnapshot = await resolveNewPlan(tx, beforeEstimate.idUser) as unknown as Prisma.InputJsonValue;
        }
        if (nextMode === DealerMode.INTERNAL) {
          if (modeChanged || beforeEstimate.dealerEarningsPlanSnapshot == null) {
            standaloneTerms.dealerEarningsPlanSnapshot = await loadActiveEarningsPlan(tx, beforeEstimate.user.dealerEarningsPlanId);
          } else {
            // Keep a valid saved arrangement even when the catalog or assignment changed.
            validateSavedEarningsPlan(beforeEstimate.dealerEarningsPlanSnapshot);
          }
        } else if (modeChanged) {
          standaloneTerms.dealerEarningsPlanSnapshot = Prisma.DbNull;
        }
      }

      const expiresAt = await this.getEstimateExpirationDate(
        tx as PrismaTransactionClient,
      );

      const factoryTaxRate = networkAccountTaxRate(beforeEstimate.user, taxParameter.value.toString());

      const customerTaxRate = new Decimal(beforeEstimate.customerTaxRate.toString());

      const pieceDtos: UpsertPieceDto[] = beforeEstimate.pieces.map((p) => ({
        id: p.id,
        mark: p.mark,
        idProd: p.idProd,
        idBrand: p.idBrand,
        idSyst: p.idSyst,
        idConf: p.idConf,
        idFC: p.idFC,
        idDoorDesign: p.idDoorDesign ?? null,
        idDesign: p.idDesign ?? null,
        idDesignColor: p.idDesignColor ?? null,
        frameColorBeforeDesignId: p.frameColorBeforeDesignId ?? null,

        width: p.width == null ? null : p.width.toString(),
        height: p.height == null ? null : p.height.toString(),
        heightLeft: p.heightLeft == null ? null : p.heightLeft.toString(),
        heightRight: p.heightRight == null ? null : p.heightRight.toString(),
        legHeight: p.legHeight == null ? null : p.legHeight.toString(),
        sashHeight:
          (p as any).sashHeight == null
            ? null
            : (p as any).sashHeight.toString(),
        windowHeight:
          (p as any).windowHeight == null
            ? null
            : (p as any).windowHeight.toString(),
        doorWidth:
          (p as any).doorWidth == null ? null : (p as any).doorWidth.toString(),
        doorHeight:
          (p as any).doorHeight == null
            ? null
            : (p as any).doorHeight.toString(),
        leftSideliteWidth:
          (p as any).leftSideliteWidth == null
            ? null
            : (p as any).leftSideliteWidth.toString(),
        rightSideliteWidth:
          (p as any).rightSideliteWidth == null
            ? null
            : (p as any).rightSideliteWidth.toString(),
        leftPanels: (p as any).leftPanels ?? null,
        rightPanels: (p as any).rightPanels ?? null,
        panelCount: (p as any).panelCount ?? null,
        horizontalHeights: Array.isArray((p as any).horizontalHeights)
          ? ((p as any).horizontalHeights as number[])
          : null,

        idCryst: p.idCryst ?? null,
        idTint: p.idTint ?? null,
        idCoat: p.idCoat ?? null,
        idPrivacy: p.idPrivacy ?? null,
        screen: p.screen ?? false,
        highBottom: (p as any).highBottom ?? false,

        idActiveOption: p.idActiveOption ?? null,
        idPreparationOption: p.idPreparationOption ?? null,
        idSillOption: p.idSillOption ?? null,
        idReinforcementOption: p.idReinforcementOption ?? null,

        muntin: p.pieceMuntin
          ? {
              idPattern: p.pieceMuntin.patternId,
              idType: p.pieceMuntin.typeId ?? null,
              panels: p.pieceMuntin.panels.map((panel) => ({
                panelIndex: panel.panelIndex,
                panelCode: panel.panelCode ?? undefined,
                panelLabel: panel.panelLabel,
                horizontalLites: panel.horizontalLites,
                verticalLites: panel.verticalLites,
              })),
            }
          : null,

        qty: p.qty,

        //  en DB está guardado como decimal 0.15, pero el cálculo espera 15
        dealerMarkup: Number(p.dealerMarkup ?? 0) * 100,
      }));
      const cache = this.pieceCalculator.createCalculationCache();
      cache.networkSnapshot = network;
      cache.promotions = await this.promotions.eligible(beforeEstimate.idUser, tx);
      const calculatedPieces: CalculatedPieceCombined[] = [];

      for (const p of pieceDtos) {
        const storedPiece = beforeEstimate.pieces.find(piece => piece.id === p.id);
        withStoredPieceDesign(p, storedPiece);
        try {
          const result = await this.pieceCalculator.calculatePieceMetrics(
            p,
            effectiveMarkupDecimal,
            tx as PrismaTransactionClient,
            cache,
          );
          calculatedPieces.push(result);
        } catch (error) {
          if (!reactivating && error instanceof EstimatePieceDimensionsNotAllowedException) {
            const pieceLabel = p.mark?.trim() || `ID #${p.id}`;
            const inch = (value: string | null | undefined) => value == null ? null : `${value}″`;
            const width = inch(p.width);
            const height = inch(p.height);
            const dimensions = [
              [width, height].filter(Boolean).join(" × "),
              p.heightLeft != null && `H-L ${inch(p.heightLeft)}`,
              p.heightRight != null && `H-R ${inch(p.heightRight)}`,
              p.doorHeight != null && `Door H ${inch(p.doorHeight)}`,
              p.windowHeight != null && `Window H ${inch(p.windowHeight)}`,
            ].filter(Boolean).join(", ");
            const detail = [storedPiece?.prod?.name, storedPiece?.syst?.name, storedPiece?.conf?.conf, dimensions]
              .filter(Boolean).join(" · ");
            const heading = detail ? `${pieceLabel} (${detail})` : pieceLabel;
            throw new BadRequestException(`Piece ${heading}: the entered dimensions are not allowed. Please review the measurements.`);
          }
          throw error;
        }
      }

      const estimateTotals = this.pieceCalculator.calculateEstimateTotals(
        calculatedPieces,
        factoryTaxRate,
        customerTaxRate,
      );

      const totalUnits = calculatedPieces.reduce(
        (sum, p) => sum + (p.qty || 0),
        0,
      );

      // El checkout abandonado pudo congelar cuotas. Sin cobros ni recibos,
      // las cuotas vuelven a calcularse sobre el total vigente, conservando el plan.
      const reactivatedPlan = reactivating && beforeEstimate.paymentPlanSnapshot
        ? { ...(beforeEstimate.paymentPlanSnapshot as Prisma.JsonObject) } : null;
      if (reactivatedPlan) {
        delete reactivatedPlan.locked;
        delete reactivatedPlan.adjustments;
        delete reactivatedPlan.legacyPaymentCredits;
      }

      for (const p of calculatedPieces) {
        const pieceId = (p as UpsertPieceDto).id;

        if (!pieceId) continue;

        await tx.piece.update({
          where: { id: pieceId },
          data: {
            ...pieceDesignPersistence(p),
            mark: p.mark,
            screen: p.screen ?? false,
            highBottom: p.highBottom ?? false,
            highBottomPercent: p.highBottomPercent
              ? new Prisma.Decimal(p.highBottomPercent.toFixed(4))
              : null,
            qty: p.qty,

            idActiveOption: p.idActiveOption ?? null,
            idPreparationOption: p.idPreparationOption ?? null,
            idSillOption: p.idSillOption ?? null,
            idReinforcementOption: p.idReinforcementOption ?? null,

            ...(p.networkPricing ? { networkPricing: p.networkPricing as unknown as Prisma.InputJsonValue } : {}),
            rate: new Prisma.Decimal(p.rate.toFixed(2)),
            price: new Prisma.Decimal(p.price.toFixed(2)),
            regularPrice: new Prisma.Decimal((p.regularPrice ?? p.price).toFixed(2)),
            regularCustomerPrice: new Prisma.Decimal((p.regularCustomerPrice ?? p.customerPrice).toFixed(2)),
            promotionSnapshot: p.promotionSnapshot ? p.promotionSnapshot as unknown as Prisma.InputJsonValue : Prisma.DbNull,
            markup: new Prisma.Decimal(p.markup.toFixed(18)),
            subtotal: new Prisma.Decimal(p.subtotal.toFixed(2)),
            dealerMarkup: new Prisma.Decimal(p.dealerMarkupDecimal.toFixed(4)),
            netProfit: new Prisma.Decimal(p.netProfit.toFixed(2)),
            netProfitD: new Prisma.Decimal(p.netProfitD.toFixed(2)),
            customerPrice: new Prisma.Decimal(p.customerPrice.toFixed(2)),
            customerSubtotal: new Prisma.Decimal(p.customerSubtotal.toFixed(2)),

            width: this.decimalOrNull(p.width),
            height: this.decimalOrNull(p.height),
            heightLeft: this.decimalOrNull(p.heightLeft),
            heightRight: this.decimalOrNull(p.heightRight),
            legHeight: this.decimalOrNull(p.legHeight),
            sashHeight: this.decimalOrNull((p as any).sashHeight),
            windowHeight: this.decimalOrNull((p as any).windowHeight),

            doorWidth: this.decimalOrNull((p as any).doorWidth),
            doorHeight: this.decimalOrNull((p as any).doorHeight),
            leftSideliteWidth: this.decimalOrNull((p as any).leftSideliteWidth),
            rightSideliteWidth: this.decimalOrNull(
              (p as any).rightSideliteWidth,
            ),
            leftPanels: this.intOrNull((p as any).leftPanels),
            rightPanels: this.intOrNull((p as any).rightPanels),
            panelCount: this.intOrNull((p as any).panelCount),
            horizontalHeights: this.jsonArrayOrNull(
              (p as any).horizontalHeights,
            ),

            idProd: p.idProd,
            idBrand: p.idBrand,
            idSyst: p.idSyst,
            idConf: p.idConf,
            idFC: p.idFC,
            idCryst: p.idCryst ?? null,
            idTint: p.idTint ?? null,
            idCoat: p.idCoat ?? null,
            idPrivacy: p.idPrivacy ?? null,

            dpPosPsf: new Prisma.Decimal(p.dpPosPsf.toFixed(2)),
            dpNegPsf: new Prisma.Decimal(p.dpNegPsf.toFixed(2)),
          },
        });

        await tx.pieceMuntin.deleteMany({
          where: { pieceId },
        });

        if (p.muntin) {
          const muntinCreate = this.muntinService.buildPieceMuntinCreateInput(
            p.muntin,
          );

          if (muntinCreate) {
            await tx.pieceMuntin.create({
              data: {
                piece: { connect: { id: pieceId } },
                pattern: { connect: { id: p.muntin.idPattern } },
                ...(p.muntin.idType
                  ? { type: { connect: { id: p.muntin.idType } } }
                  : {}),
                totalLites: muntinCreate.totalLites,
                ...(p.muntin.panels.length > 0
                  ? {
                      panels: {
                        create: p.muntin.panels.map((panel) => ({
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
        }
      }

      await tx.estimate.update({
        where: { id: estimateId },
        data: {
          ...(network ? { dealerNetworkSnapshot: network as unknown as Prisma.InputJsonValue, networkBillingPriceT: 0, networkRootPriceT: 0, networkSubdealerPriceT: 0,
            dealerModeSnapshot: beforeEstimate.user.dealerMode,
            paymentPlanSnapshot: await resolveNewPlan(tx, network.billingAccountId) as unknown as Prisma.InputJsonValue } : {}),
          ...standaloneTerms,
          ...estimateTotals,
          ownerMarkupSnapshot: new Prisma.Decimal(
            effectiveMarkupDecimal.toFixed(18),
          ),
          units: totalUnits,
          standardExpiresAt: expiresAt,
          promotionExpiresAt: promotionDeadline(calculatedPieces),
          expiresAt: effectiveExpiry(expiresAt, promotionDeadline(calculatedPieces)),
          promotionContext: calculatedPieces.flatMap((p) => p.promotionSnapshot ? [p.promotionSnapshot] : []) as unknown as Prisma.InputJsonValue,
          ...(!network && reactivatedPlan && standaloneTerms.paymentPlanSnapshot === undefined
            ? { paymentPlanSnapshot: reactivatedPlan as Prisma.InputJsonValue } : {}),
          status: {
            connect: { id: activeStatus.id },
          },
        },
      });

      await this.installationWorkflow.refreshUnpaidDealerMeasurements(estimateId, tx as PrismaTransactionClient);
      if (reactivating) await this.installationWorkflow.refreshAfterEstimateChange(estimateId, user, tx);

      const refreshedEstimate = await tx.estimate.findUnique({
        where: { id: estimateId },
        include: {
          user: true,
          status: true,
          order: true,
          pieces: {
            orderBy: { id: 'asc' },
            include: {
              prod: true,
              bran: true,
              syst: true,
              conf: {
                include: {
                  category: true,
                },
              },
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
                  panels: {
                    orderBy: { panelIndex: 'asc' },
                  },
                },
              },
            },
          },
        },
      });

      if (!refreshedEstimate) {
        throw new NotFoundException(
          `Estimate #${estimateId} not found after recalculation.`,
        );
      }

      await this.logs.log({
        action: 'RECALCULATE',
        entityType: 'Estimate',
        entityId: refreshedEstimate.id,
        userId: user.id,
        message: `Estimate ${reactivating ? 'reactivated and recalculated' : 'recalculated'} (#${refreshedEstimate.number})`,
        before: EstimateAuditSnapshotBuilder.build(beforeEstimate),
        after: EstimateAuditSnapshotBuilder.build(refreshedEstimate),
        meta: { source: reactivating ? 'EstimatesService.reactivateEstimate' : 'EstimatesService.recalculateEstimate' },
      }, tx);

      return {
        ...refreshedEstimate,
        firstPaymentExpiresAt: refreshedEstimate.expiresAt,
        materialPaymentLocked: isMaterialPaymentLocked(beforeEstimate.payments),
      };
    }, { allowCanceled: reactivating, timeout: 30_000 });

    return result as EstimateWithRelations;
  }

  // --- deleteEstimate ---
  async deleteEstimate(
    where: Prisma.EstimateWhereUniqueInput,
    actor: AuthUser,
  ): Promise<Estimate> {
    const discardedFiles: string[] = [];
    const deleted = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${where.id} FOR UPDATE`;
      const estimate = await tx.estimate.findUnique({
        where,
        include: {
          status: true,
          order: true,
          payments: { include: { receipts: { select: { id: true } } } },
          installationJob: {
            select: {
              id: true,
              status: true,
              dealerMeasurementsAcceptedAt: true,
              _count: { select: { quotes: true } },
              quotes: {
                orderBy: { version: 'desc' },
                take: 1,
                select: { status: true, approvalReason: true, submittedAt: true },
              },
            },
          },
          pieces: { orderBy: { id: 'asc' } },
        },
      });

      // Recheck ownership under the same lock as the deletion. Only admins may
      // delete another user's estimate; operator and network access do not apply.
      if (!estimate || (estimate.idUser !== actor.id && actor.role?.name !== 'admin')) {
        throw new NotFoundException(`Estimate #${where.id} not found.`);
      }
      assertEstimateNotCanceled(estimate);

      if (estimate.order) {
        throw new BadRequestException(
          `Estimate #${estimate.number} already has an order and cannot be deleted.`,
        );
      }

      if (!canDeleteEstimateInstallation(estimate, estimate.installationJob)) {
        throw new BadRequestException(
          `Estimate #${estimate.number} cannot be deleted while its installation workflow is active.`,
        );
      }

      if (
        hasEstimatePaymentHistory(estimate.payments) ||
        estimate.payments.some(
          (payment) =>
            Boolean(payment.stripeSessionId) ||
            Boolean(payment.stripePaymentIntentId),
        )
      ) {
        throw new BadRequestException(
          `Estimate #${estimate.number} cannot be deleted because its payment process has already started.`,
        );
      }

      if (await tx.estimateAgreement.count({ where: { estimateId: estimate.id, signedAt: { not: null } } })) {
        throw new BadRequestException('This estimate has a signed agreement and must be kept for reference.');
      }
      const unsigned = await tx.estimateAgreement.findMany({ where: { estimateId: estimate.id, signedAt: null }, select: { quoteFileKey: true } });
      discardedFiles.push(...unsigned.map((item) => item.quoteFileKey).filter((key): key is string => Boolean(key)));
      await tx.estimateAgreement.deleteMany({ where: { estimateId: estimate.id, signedAt: null } });

      const beforeSnapshot = EstimateAuditSnapshotBuilder.build(estimate);

      // Remove the calculation and its dependent records under the estimate lock.
      // A later failure rolls back both the installation and the estimate deletion.
      if (estimate.installationJob) {
        await tx.installationJob.delete({ where: { id: estimate.installationJob.id } });
      }
      await tx.piece.deleteMany({ where: { idEst: where.id } });
      // Released holds on a discarded, unpaid checkout carry no funds.
      // The foreign keys still protect every active or consumed credit.
      await tx.creditUse?.deleteMany({ where: { estimateId: estimate.id, status: 'RELEASED' } });
      await tx.estimate.delete({ where: { id: where.id } });

      // EventLog + TempLog (tu LogsService nuevo)
      await this.logs.log({
        action: 'DELETE',
        entityType: 'Estimate',
        entityId: estimate.id,
        userId: actor.id,
        message: `Estimate deleted (#${estimate.number})`,
        before: beforeSnapshot,
        after: null,
        meta: { source: 'EstimatesService.deleteEstimate',
          ...(estimate.installationJob ? { installationJobId: estimate.installationJob.id } : {}) },
      }, tx);

      return estimate as unknown as Estimate;
    });
    const storage = new ContractStorageService();
    for (const key of discardedFiles) await storage.removeUnsignedFile(key);
    return deleted;
  }

  async previewDimensionValidation(input: {
    idSyst: number;
    idConf: number;
    idCryst: number;
    idReinforcementOption?: number | null;
    width?: number;
    height?: number;
    heightLeft?: number;
    heightRight?: number;
    legHeight?: number;
    windowHeight?: number;

    doorWidth?: number;
    doorHeight?: number;
    leftSideliteWidth?: number;
    rightSideliteWidth?: number;
    leftPanels?: number;
    rightPanels?: number;
    panelCount?: number;
    horizontalHeights?: number[];
  }) {
    return this.prisma.$transaction(async (tx) => {
      const dto: any = {
        idSyst: input.idSyst,
        idConf: input.idConf,
        idCryst: input.idCryst,
        idReinforcementOption: input.idReinforcementOption ?? null,
        width: input.width != null ? String(input.width) : undefined,
        height: input.height != null ? String(input.height) : undefined,
        heightLeft:
          input.heightLeft != null ? String(input.heightLeft) : undefined,
        heightRight:
          input.heightRight != null ? String(input.heightRight) : undefined,
        legHeight:
          input.legHeight != null ? String(input.legHeight) : undefined,
        windowHeight:
          input.windowHeight != null ? String(input.windowHeight) : undefined,

        doorWidth:
          input.doorWidth != null ? String(input.doorWidth) : undefined,
        doorHeight:
          input.doorHeight != null ? String(input.doorHeight) : undefined,
        leftSideliteWidth:
          input.leftSideliteWidth != null
            ? String(input.leftSideliteWidth)
            : undefined,
        rightSideliteWidth:
          input.rightSideliteWidth != null
            ? String(input.rightSideliteWidth)
            : undefined,
        leftPanels: input.leftPanels ?? undefined,
        rightPanels: input.rightPanels ?? undefined,
        panelCount: input.panelCount ?? undefined,
        horizontalHeights: Array.isArray(input.horizontalHeights)
          ? input.horizontalHeights
          : undefined,
      };

      const res =
        await this.dimensionValidationService.validateAgainstDimensionPolicy(
          dto,
          tx as any,
        );
      if (!res.ok) return res;
      return {
        ok: true,
        dpPos: res.dpPos,
        dpNeg: res.dpNeg,
        usedRange: res.usedRange,
        note: res.note,
      };
    });
  }

  // =====================================================
  // PDF on-the-fly (Buffer) con 4 vistas
  // =====================================================
  async generateEstimatePdfBufferForUser(
    estimateId: number,
    user: AuthUser,
    view: PdfView,
    cookieHeader?: string,
    locale: 'en' | 'es' = 'en',
  ): Promise<Buffer> {
    const estimate = await this.findOneForUser(estimateId, user);
    const ownerIsDealer =
      String(estimate.user?.role?.name ?? '')
        .trim()
        .toLowerCase() === 'dealer';
    const dealerView =
      view === 'dealer_internal' ||
      view === 'dealer_public' ||
      view === 'dealer_public_total';

    // Keep report semantics explicit. A non-dealer estimate never has dealer
    // pricing, and a dealer-owned estimate must use its dedicated public view
    // when generating the customer-facing report.
    if (ownerIsDealer && view === 'client') {
      throw new BadRequestException(
        'Use a dealer_public view for a dealer customer report.',
      );
    }

    if (!ownerIsDealer && dealerView) {
      throw new BadRequestException(
        'Dealer reports are only available for dealer estimates.',
      );
    }

    return this.estimatePdfService.generateEstimatePdfBuffer({
      estimate,
      user,
      view,
      cookieHeader,
      locale,
    });
  }
}
