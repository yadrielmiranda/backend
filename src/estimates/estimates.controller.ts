import { presentApiResponse, PrivateProfitDetail } from '@/common/response-privacy.interceptor';
import { DuplicateEstimateDto } from './dto/duplicate-estimate.dto';
// @/estimates/estimates.controller.ts
import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Patch,
  Param,
  Delete,
  ParseIntPipe,
  UseGuards,
  Req,
  Res,
  BadRequestException,
  Query,
} from '@nestjs/common';
import { UpdateEstimateDiscountDto } from './dto/estimate-discount.dto';
import { Request, Response } from 'express';

import { EstimatesService, type PdfView } from './estimates.service';
import {
  CreateEstimateHeaderDto,
  UpdateEstimateHeaderDto,
} from './dto/estimate-header.dto';
import { CreateEstimatePublicTokenDto } from './dto/create-estimate-public-token.dto';
import { UpdatePieceMarkDto } from './dto/update-piece-mark.dto';

import { CreatePieceDto } from '@/pieces/dto/create-piece.dto';
import { JwtAuthGuard } from '@/auth/guards/auth/auth.guard';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { EstimatePublicShareService } from './public-share/estimate-public-share.service';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import { EstimateCustomerChargesService } from './estimate-customer-charges.service';
import {
  CreateDealerCustomerChargeDto,
  UpdateDealerCustomerChargeDto,
  UpsertSystemCustomerChargeDto,
} from './dto/estimate-customer-charge.dto';

@UseGuards(JwtAuthGuard)
@Controller('estimates')
export class EstimatesController {
  constructor(
    private readonly estimatesService: EstimatesService,
    private readonly estimatePublicShareService: EstimatePublicShareService,
    private readonly installationWorkflowService: InstallationWorkflowService,
    private readonly estimateCustomerChargesService: EstimateCustomerChargesService,
  ) {}

  @Post(':id/duplicate')
  duplicate(@Param('id', ParseIntPipe) id: number, @Body() dto: DuplicateEstimateDto, @Req() req: Request) {
    return this.estimatesService.duplicateEstimate(id, dto, req.user as AuthUser);
  }

  @Post(':id/energy-ratings/refresh')
  refreshEnergyRatings(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    return this.estimatesService.refreshEnergyRatings(id, (req.user as AuthUser).id);
  }

  @Get(':id/discount')
  @PrivateProfitDetail()
  async getDiscount(@Param('id', ParseIntPipe) id: number, @Req() req: Request,
    @Query('customerTaxPercent') customerTaxPercent?: string) {
    const user = req.user as AuthUser;
    const raw = customerTaxPercent === undefined
      ? await this.estimatesService.findOneForUser(id, user)
      : await this.estimatesService.findOneForUser(id, user, { refreshDraftPlan: false, customerTaxPercent });
    const estimate = presentApiResponse(raw, user, true);
    const job = estimate.installationJob;
    return {
      ...(user.role?.name === 'operator' && user.id !== estimate.idUser && {
        installationJob: job ? { id: job.id, status: job.status } : null,
        installationSummary: estimate.installationSummary,
        installationAllowsMaterialEdit: estimate.installationAllowsMaterialEdit,
      }),
      ...(estimate.dealerNetwork ? { dealerNetwork: estimate.dealerNetwork, subdealerEarnings: estimate.subdealerEarnings } : {}),
      config: estimate.manualDiscount ?? null,
      summary: estimate.manualDiscountSummary ?? null,
      dealerEarnings: estimate.dealerEarnings ?? null,
      ...(estimate.networkProfitBreakdown ? { networkProfitBreakdown: estimate.networkProfitBreakdown } : {}),
      ...(estimate.dealerCompanyMaterialProfit ? { dealerCompanyMaterialProfit: estimate.dealerCompanyMaterialProfit } : {}),
      ...(estimate.materialPricing ? { materialPricing: estimate.materialPricing } : {}),
      ...(estimate.editorAmounts && { editorAmounts: estimate.editorAmounts }),
      paymentSchedule: estimate.paymentSchedule ?? null,
    };
  }

  @Patch(':id/discount')
  @PrivateProfitDetail()
  updateDiscount(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateEstimateDiscountDto, @Req() req: Request) {
    return this.estimatesService.updateManualDiscount(id, dto, req.user as AuthUser);
  }

  @Post('preview-dimension')
  async previewDimension(
    @Body()
    body: {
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
      leftSideliteWidth?: number;
      rightSideliteWidth?: number;
      leftPanels?: number;
      rightPanels?: number;
      panelCount?: number;
      horizontalHeights?: number[];
    },
  ) {
    for (const [key, value] of Object.entries({
      idSyst: body.idSyst,
      idConf: body.idConf,
      idCryst: body.idCryst,
    })) {
      if (!Number.isFinite(value as number)) {
        throw new BadRequestException(`Invalid parameter: ${key}`);
      }
    }

    const optionalNumbers = {
      idReinforcementOption: body.idReinforcementOption,
      width: body.width,
      height: body.height,
      heightLeft: body.heightLeft,
      heightRight: body.heightRight,
      legHeight: body.legHeight,
      windowHeight: body.windowHeight,
      doorWidth: body.doorWidth,
      leftSideliteWidth: body.leftSideliteWidth,
      rightSideliteWidth: body.rightSideliteWidth,
      leftPanels: body.leftPanels,
      rightPanels: body.rightPanels,
      panelCount: body.panelCount,
    };

    for (const [key, value] of Object.entries(optionalNumbers)) {
      if (
        value !== undefined &&
        value !== null &&
        !Number.isFinite(value as number)
      ) {
        throw new BadRequestException(`Invalid parameter: ${key}`);
      }
    }

    if (
      body.horizontalHeights !== undefined &&
      !Array.isArray(body.horizontalHeights)
    ) {
      throw new BadRequestException('Invalid parameter: horizontalHeights');
    }

    return this.estimatesService.previewDimensionValidation(body);
  }

  @Post('calculate-piece')
  calculatePieceMetrics(
    @Body() pieceDto: CreatePieceDto,
    @Req() req: Request,
    @Query('estimateId') estimateIdRaw?: string,
    @Query('pieceId') pieceIdRaw?: string,
  ) {
    const user = req.user as AuthUser;
    const estimateId = estimateIdRaw ? Number(estimateIdRaw) : undefined;
    if (
      estimateId !== undefined &&
      (!Number.isInteger(estimateId) || estimateId < 1)
    ) {
      throw new BadRequestException('estimateId must be a positive integer.');
    }

    const pieceId = pieceIdRaw ? Number(pieceIdRaw) : undefined;
    if (pieceId !== undefined && (!Number.isInteger(pieceId) || pieceId < 1)) {
      throw new BadRequestException('pieceId must be a positive integer.');
    }
    if (pieceId !== undefined && estimateId === undefined) {
      throw new BadRequestException('pieceId requires an estimateId.');
    }

    return this.estimatesService.calculateAndReturnPieceMetrics(
      pieceDto,
      user.id,
      estimateId,
      pieceId,
    );
  }

  // =====================================================
  // FLUJO PERSISTENTE
  // =====================================================

  /**
   * Crea inmediatamente el encabezado del Estimate en DB,
   * todavía sin piezas y con todos los totales en cero.
   */
  @Post('initialize')
  initializeEstimate(
    @Body() dto: CreateEstimateHeaderDto,
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    return this.estimatesService.createEmptyEstimate(dto, user.id);
  }

  /**
   * Guarda solamente cambios del encabezado.
   * No modifica ni elimina piezas.
   */
  @Patch(':id/header')
  async updateEstimateHeader(
    @Param('id', ParseIntPipe) estimateId: number,
    @Body() dto: UpdateEstimateHeaderDto,
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    const result = await this.estimatesService.updateEstimateHeader(
      estimateId,
      dto,
      user.id,
    );
    return result;
  }

  /**
   * Calcula y guarda una pieza nueva dentro del Estimate.
   * Después actualiza los totales del Estimate.
   */
  @Post(':id/pieces')
  async addPiece(
    @Param('id', ParseIntPipe) estimateId: number,
    @Body() dto: CreatePieceDto,
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    const result = await this.estimatesService.addPieceToEstimate(
      estimateId,
      dto,
      user.id,
    );
    await this.installationWorkflowService.refreshAfterEstimateChange(
      estimateId,
      user,
    );
    return result;
  }

  /**
   * Aplica un mismo Dealer Markup a todas las piezas.
   * Toda la operación se ejecuta en una sola transacción.
   */
  @Patch(':id/pieces/general-markup')
  async applyGeneralDealerMarkup(
    @Param('id', ParseIntPipe) estimateId: number,
    @Body()
    body: {
      dealerMarkup: number;
    },
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;
    const dealerMarkup = Number(body.dealerMarkup);

    if (!Number.isFinite(dealerMarkup) || dealerMarkup < 0) {
      throw new BadRequestException(
        'dealerMarkup must be a number greater than or equal to zero.',
      );
    }

    const result =
      await this.estimatesService.applyGeneralDealerMarkupToEstimate(
        estimateId,
        dealerMarkup,
        user.id,
      );
    await this.installationWorkflowService.refreshAfterEstimateChange(
      estimateId,
      user,
    );
    return result;
  }

  /**
   * Aplica Frame Color, Tint o Coating
   * a todas las piezas del Estimate.
   */
  @Patch(':id/pieces/bulk-attribute')
  async applyBulkPieceAttribute(
    @Param('id', ParseIntPipe) estimateId: number,
    @Body()
    body: {
      idFC?: number;
      idTint?: number;
      idCoat?: number;
    },
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    const changes = {
      ...(body.idFC !== undefined ? { idFC: Number(body.idFC) } : {}),

      ...(body.idTint !== undefined ? { idTint: Number(body.idTint) } : {}),

      ...(body.idCoat !== undefined ? { idCoat: Number(body.idCoat) } : {}),
    };

    const providedValues = Object.values(changes);

    if (providedValues.length !== 1) {
      throw new BadRequestException(
        'Provide exactly one of idFC, idTint or idCoat.',
      );
    }

    if (!Number.isInteger(providedValues[0]) || providedValues[0] <= 0) {
      throw new BadRequestException(
        'The selected value must be a positive integer.',
      );
    }

    const result =
      await this.estimatesService.applyBulkPieceAttributeToEstimate(
        estimateId,
        changes,
        user.id,
      );
    await this.installationWorkflowService.refreshAfterEstimateChange(
      estimateId,
      user,
    );
    return result;
  }

  /**
   * Recalcula y actualiza una pieza existente.
   * Después actualiza los totales del Estimate.
   */
  @Patch(':id/pieces/:pieceId')
  async updatePiece(
    @Param('id', ParseIntPipe) estimateId: number,
    @Param('pieceId', ParseIntPipe) pieceId: number,
    @Body() dto: CreatePieceDto,
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    const result = await this.estimatesService.updatePieceInEstimate(
      estimateId,
      pieceId,
      dto,
      user.id,
    );
    await this.installationWorkflowService.refreshAfterEstimateChange(
      estimateId,
      user,
    );
    return result;
  }

  /**
   * Actualiza únicamente el Mark sin recalcular precios ni dimensiones.
   */
  @Patch(':id/pieces/:pieceId/mark')
  async updatePieceMark(
    @Param('id', ParseIntPipe) estimateId: number,
    @Param('pieceId', ParseIntPipe) pieceId: number,
    @Body() dto: UpdatePieceMarkDto,
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    const result = await this.estimatesService.updatePieceMarkInEstimate(
      estimateId,
      pieceId,
      dto,
      user.id,
    );
    await this.installationWorkflowService.refreshAfterEstimateChange(
      estimateId,
      user,
    );
    return result;
  }

  /**
   * Elimina una pieza y actualiza inmediatamente
   * los totales del Estimate.
   */
  @Delete(':id/pieces/:pieceId')
  async deletePiece(
    @Param('id', ParseIntPipe) estimateId: number,
    @Param('pieceId', ParseIntPipe) pieceId: number,
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    const result = await this.estimatesService.deletePieceFromEstimate(
      estimateId,
      pieceId,
      user.id,
    );
    await this.installationWorkflowService.refreshAfterEstimateChange(
      estimateId,
      user,
    );
    return result;
  }

  @Get()
  findAll(@Req() req: Request) {
    return this.estimatesService.findAllForUser(req.user as AuthUser);
  }

  @Post(':id/public-token')
  getOrCreatePublicToken(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request,
    @Body() dto: CreateEstimatePublicTokenDto,
  ) {
    const user = req.user as AuthUser;

    return this.estimatePublicShareService.getOrCreatePublicLinkToken(
      id,
      user,
      dto?.pricingMode ?? 'detailed',
    );
  }

  @Get(':id/pdf')
  async pdf(
    @Param('id', ParseIntPipe) id: number,
    @Query('view') viewParam: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @Query('lang') lang?: string,
  ) {
    const user = req.user as AuthUser;

    const roleName =
      (user as any)?.role?.name ?? (user as any)?.roleName ?? null;

    // comentario en español: si no mandan view,
    // elegimos un valor predeterminado según el rol.
    const defaultView: PdfView =
      roleName === 'dealer'
        ? 'dealer_internal'
        : roleName === 'admin' || roleName === 'operator'
          ? 'admin'
          : 'client';

    const normalized = (viewParam ?? '').trim().toLowerCase();

    const view: PdfView =
      normalized === 'client'
        ? 'client'
        : normalized === 'dealer_internal'
          ? 'dealer_internal'
          : normalized === 'dealer_public'
            ? 'dealer_public'
            : normalized === 'dealer_public_total'
              ? 'dealer_public_total'
              : normalized === 'admin'
                ? 'admin'
                : normalized === ''
                  ? defaultView
                  : (() => {
                      throw new BadRequestException(
                        'view inválido. Use: client | dealer_internal | dealer_public | dealer_public_total | admin',
                      );
                    })();

    const pdfBuffer =
      await this.estimatesService.generateEstimatePdfBufferForUser(
        id,
        user,
        view,
        req.headers.cookie,
        lang === 'es' ? 'es' : 'en',
      );

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="estimate-${id}.pdf"`,
    );

    return res.end(pdfBuffer);
  }

  @Post(':id/recalculate')
  async recalculate(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    const result = await this.estimatesService.recalculateEstimate(id, user);
    await this.installationWorkflowService.refreshAfterEstimateChange(id, user);
    return result;
  }

  @Post(':id/cancel')
  cancel(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    return this.estimatesService.cancelEstimate(id, req.user as AuthUser);
  }

  @Post(':id/reactivate')
  reactivate(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    return this.estimatesService.reactivateEstimate(id, req.user as AuthUser);
  }

  @Get(':id/customer-charges')
  customerCharges(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    return this.estimateCustomerChargesService.findForEstimate(
      id,
      req.user as AuthUser,
    );
  }

  @Post(':id/customer-charges/system/preview')
  previewSystemCustomerCharge(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpsertSystemCustomerChargeDto,
    @Req() req: Request,
  ) {
    return this.estimateCustomerChargesService.previewSystemCharge(id, dto, req.user as AuthUser);
  }

  @Put(':id/customer-charges/system')
  upsertSystemCustomerCharge(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpsertSystemCustomerChargeDto,
    @Req() req: Request,
  ) {
    return this.estimateCustomerChargesService.upsertSystemCharge(
      id,
      dto,
      req.user as AuthUser,
    );
  }

  @Post(':id/customer-charges')
  createDealerCustomerCharge(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateDealerCustomerChargeDto,
    @Req() req: Request,
  ) {
    return this.estimateCustomerChargesService.createDealerCharge(
      id,
      dto,
      req.user as AuthUser,
    );
  }

  @Patch(':id/customer-charges/:chargeId')
  updateDealerCustomerCharge(
    @Param('id', ParseIntPipe) id: number,
    @Param('chargeId', ParseIntPipe) chargeId: number,
    @Body() dto: UpdateDealerCustomerChargeDto,
    @Req() req: Request,
  ) {
    return this.estimateCustomerChargesService.updateDealerCharge(
      id,
      chargeId,
      dto,
      req.user as AuthUser,
    );
  }

  @Delete(':id/customer-charges/:chargeId')
  removeCustomerCharge(
    @Param('id', ParseIntPipe) id: number,
    @Param('chargeId', ParseIntPipe) chargeId: number,
    @Req() req: Request,
  ) {
    return this.estimateCustomerChargesService.removeCharge(
      id,
      chargeId,
      req.user as AuthUser,
    );
  }

  @Get(':id/owner-report')
  @Roles('admin')
  @PrivateProfitDetail('estimateOwner')
  ownerReport(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    return this.estimatesService.findOneForUser(id, req.user as AuthUser, { refreshDraftPlan: false });
  }

  @Get(':id')
  @PrivateProfitDetail()
  findOne(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    return this.estimatesService.findOneForUser(id, req.user as AuthUser);
  }

  @Delete(':id')
  async remove(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    const user = req.user as AuthUser;
    return this.estimatesService.deleteEstimate({ id }, user);
  }
}
