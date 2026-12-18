import { MUNTIN_ASSIGNMENTS_INCLUDE, catalogMuntinRules } from '@/systems/muntin-rules';
import { applyNetworkPricing, networkPieceTotals, type NetworkSnapshot, type NetworkPiecePricing } from '@/dealer-network/dealer-network';
import { applyPromotion, PromotionTerms } from '@/promotions/promotion-pricing';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from "@nestjs/common";
import {
  DimensionMode,
  PricingMode,
  Prisma,
  PrismaClient,
  ProductKind,
} from "@prisma/client";

import Decimal from "decimal.js";
import { storedCustomerTaxRate } from './customer-tax';

import { resolveBillablePricingDimensions } from "@/pricing/billable-dimensions";
import { computeGlassOptionSurcharge } from "@/pricing/glass-option-surcharge";
import { applyDesignBaseModifier, applyFrameBaseModifier, type FrameBaseModifier } from "@/pricing/frame-base-modifier";
import { computeBasePrice } from "@/pricing/price-formula";
import { resolvePieceComponents } from "@/pricing/piece-component-resolver";
import { isPivotTransomPricingCandidate, pivotTransomDoorPricingDimensions, usesPivot1500SgpDoorPricing } from "@/pricing/pivot-transom-pricing";
import { resolvePiecePanelCount } from "@/pieces/panel-count-resolver";
import { resolvePieceDesign, type PieceDesignSnapshot } from '@/pieces/piece-design';
import { resolveDoorDesign, type DoorDesignSnapshot } from '@/door-designs/piece-door-design';
import { garageDesignHasGlass } from '@/garage-designs/design-template';

import { CreatePieceDto } from "@/pieces/dto/create-piece.dto";
import { UpsertPieceDto } from "../dto/upsert-piece.dto";

import { EstimateDimensionValidationService, type DimensionValidationPurpose } from "../dimensions/estimate-dimension-validation.service";
import { EstimateMuntinService } from "../muntins/estimate-muntin.service";
import type { WindowWallMuntinGeometry } from "../muntins/window-wall-muntin-layout";

type PrismaTransactionClient = Omit<
  PrismaClient,
  "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends"
>;

type ConfigSelect = {
  conf: string;
  requiresWidth: boolean;
  requiresHeight: boolean;
  requiresHeightLeft: boolean;
  requiresHeightRight: boolean;
  requiresLegHeight: boolean;
  requiresSashHeight: boolean;
  requiresWindowHeight: boolean;
  fixedPanelCount: number | null;
  muntinLayout: unknown;
};

export type CalculationCache = {
  networkSnapshot?: NetworkSnapshot | null;
  promotions?: PromotionTerms[];
  product: Map<number, any>;
  config: Map<number, ConfigSelect | null>;
  sysConf: Map<string, any>;
  pricing: Map<string, any>;
  pivotTransomPricing: Map<string, boolean>;
  serie155WindowHeightPricing: Map<string, boolean>;
  linearPricing: Map<string, any>;
  systemFrameColor: Map<string, any>;
  systemDesignColorModifier: Map<string, FrameBaseModifier | null>;
  brandTint: Map<string, any>;
  brandCoating: Map<string, any>;
  brandPrivacy: Map<string, any>;
  highBottomSettings: Map<string, any>;
};

export type CalculatedMetricsInternal = {
  doorDesignSnapshot?: DoorDesignSnapshot | null;
  designSnapshot?: PieceDesignSnapshot | null;
  networkPricing?: NetworkPiecePricing;
  regularPrice?: Decimal;
  regularCustomerPrice?: Decimal;
  promotionSnapshot?: PromotionTerms | null;
  rate: Decimal;
  price: Decimal;
  netProfit: Decimal;
  markup: Decimal;
  subtotal: Decimal;
  dealerMarkupDecimal: Decimal;
  netProfitD: Decimal;
  customerPrice: Decimal;
  customerSubtotal: Decimal;
  dpPosPsf: Decimal;
  dpNegPsf: Decimal;
  highBottom: boolean;
  highBottomPercent: Decimal | null;
};

export type CalculatedPieceCombined = (CreatePieceDto | UpsertPieceDto) &
  CalculatedMetricsInternal;

export type PersistedPieceTotalsInput = {
  networkPricing?: unknown;
  regularPrice?: Decimal | Prisma.Decimal;
  regularCustomerPrice?: Decimal | Prisma.Decimal;
  promotionSnapshot?: unknown;
  qty: number;
  rate: Prisma.Decimal;
  price: Prisma.Decimal;
  customerPrice: Prisma.Decimal;
  dealerMarkup: Prisma.Decimal;
};

export type EstimateTotalsResult = {
  networkBillingPriceT?: Prisma.Decimal;
  networkRootPriceT?: Prisma.Decimal;
  networkSubdealerPriceT?: Prisma.Decimal;
  originalPriceT: Prisma.Decimal;
  originalCustomerPriceT: Prisma.Decimal;
  discountAmount: Prisma.Decimal;
  customerDiscountAmount: Prisma.Decimal;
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
};

type NormalizedEstimateTotalsPiece = {
  regularPrice?: Decimal | Prisma.Decimal;
  regularCustomerPrice?: Decimal | Prisma.Decimal;
  promotionSnapshot?: unknown;
  qty: number;
  rate: Decimal;
  price: Decimal;
  customerPrice: Decimal;
  dealerMarkupDecimal: Decimal;
};

const MIN_TRANSOM_HEIGHT_IN = new Decimal(10);
const MIN_WINDOW_HEIGHT_IN = new Decimal(24.125);
const MIN_FIX_HEIGHT_IN = new Decimal(12);

export class EstimatePieceDimensionsNotAllowedException extends BadRequestException {
  constructor() {
    super("The entered dimensions are not allowed for this piece. Please review and adjust the measurements.");
  }
}

@Injectable()
export class EstimatePieceCalculatorService {
  constructor(
    private dimensionValidationService: EstimateDimensionValidationService,
    private muntinService: EstimateMuntinService,
  ) { }

  createCalculationCache(): CalculationCache {
    return {
      product: new Map(),
      config: new Map(),
      sysConf: new Map(),
      pricing: new Map(),
      pivotTransomPricing: new Map(),
      serie155WindowHeightPricing: new Map(),
      linearPricing: new Map(),
      systemFrameColor: new Map(),
      systemDesignColorModifier: new Map(),
      brandTint: new Map(),
      brandCoating: new Map(),
      brandPrivacy: new Map(),
      highBottomSettings: new Map(),
    };
  }

  private valueMatchesRange(
    value: Decimal,
    minimum: Prisma.Decimal | null,
    minimumInclusive: boolean,
    maximum: Prisma.Decimal | null,
    maximumInclusive: boolean,
  ) {
    if (minimum != null) {
      const min = new Decimal(minimum.toString());

      if (value.lt(min) || (value.eq(min) && !minimumInclusive)) {
        return false;
      }
    }

    if (maximum != null) {
      const max = new Decimal(maximum.toString());

      if (value.gt(max) || (value.eq(max) && !maximumInclusive)) {
        return false;
      }
    }

    return true;
  }

  private async usesPivotTransomDoorPricing(
    pieceDto: CreatePieceDto | UpsertPieceDto,
    family: unknown,
    configuration: string,
    tx: PrismaTransactionClient,
    cache: CalculationCache,
  ): Promise<boolean> {
    if (!isPivotTransomPricingCandidate(family, configuration)) return false;
    const key = `${pieceDto.idBrand}-${pieceDto.idProd}-${pieceDto.idSyst}-${pieceDto.idCryst}`;
    if (!cache.pivotTransomPricing.has(key)) {
      const associated = await tx.systemCrystal.findUnique({
        where: { idSystem_idCrystal: { idSystem: pieceDto.idSyst, idCrystal: Number(pieceDto.idCryst) } },
        select: {
          crystal: { select: { glass: true } },
          system: { select: {
            name: true, idBrand: true, idProduct: true,
            brandProduct: { select: { brand: { select: { name: true } } } },
          } },
        },
      });
      cache.pivotTransomPricing.set(key, Boolean(associated
        && associated.system.idBrand === pieceDto.idBrand
        && associated.system.idProduct === pieceDto.idProd
        && usesPivot1500SgpDoorPricing({
          brand: associated.system.brandProduct.brand.name,
          system: associated.system.name,
          crystal: associated.crystal.glass,
        })));
    }
    return cache.pivotTransomPricing.get(key)!;
  }

  private async usesSerie155WindowHeightPricing(
    piece: CreatePieceDto,
    productName: string,
    configuration: string,
    tx: PrismaTransactionClient,
    cache: CalculationCache,
  ): Promise<boolean> {
    if (productName !== "Single Hung Window" || configuration !== "SH/FX Equal Lites") return false;

    const key = `${piece.idBrand}-${piece.idProd}-${piece.idSyst}-${piece.idCryst}`;
    const cached = cache.serie155WindowHeightPricing.get(key);
    if (cached !== undefined) return cached;

    const match = await tx.systemCrystal.findFirst({
      where: {
        idSystem: piece.idSyst,
        idCrystal: Number(piece.idCryst),
        system: {
          name: "Serie 155", idBrand: piece.idBrand, idProduct: piece.idProd,
          brandProduct: { brand: { name: "Eco Windows Systems" } },
        },
        crystal: { glass: { in: [
          "7/16 Lam [3/16 HS + .090 SGP + 3/16 HS]",
          "7/16 Lam [3/16 HS + 0.090 SGP + 3/16 HS]",
        ] } },
      },
      select: { idCrystal: true },
    });
    cache.serie155WindowHeightPricing.set(key, match !== null);
    return match !== null;
  }

  private pricingRangeMatches(
    range: {
      minWidthIn: Prisma.Decimal | null;
      minWidthInclusive: boolean;
      maxWidthIn: Prisma.Decimal | null;
      maxWidthInclusive: boolean;
      minHeightIn: Prisma.Decimal | null;
      minHeightInclusive: boolean;
      maxHeightIn: Prisma.Decimal | null;
      maxHeightInclusive: boolean;
    },
    widthIn: Decimal,
    heightIn: Decimal,
  ) {
    return (
      this.valueMatchesRange(
        widthIn,
        range.minWidthIn,
        range.minWidthInclusive,
        range.maxWidthIn,
        range.maxWidthInclusive,
      ) &&
      this.valueMatchesRange(
        heightIn,
        range.minHeightIn,
        range.minHeightInclusive,
        range.maxHeightIn,
        range.maxHeightInclusive,
      )
    );
  }

  private async getPricingRuleForConfig(
    pieceDto: CreatePieceDto | UpsertPieceDto,
    configId: number,
    widthIn: Decimal,
    heightIn: Decimal,
    label: string,
    tx: PrismaTransactionClient,
    cache: CalculationCache,
  ) {
    const crystalId = Number(pieceDto.idCryst);

    const pricingKey =
      `${pieceDto.idBrand}-${pieceDto.idProd}-` +
      `${pieceDto.idSyst}-${configId}-${crystalId}-` +
      `${widthIn.toString()}-${heightIn.toString()}`;

    let rule = cache.pricing.get(pricingKey);

    if (!rule) {
      const rangeRules = await tx.pricingRangeRule.findMany({
        where: {
          idCrystal: crystalId,
          range: {
            is: {
              idSystem: pieceDto.idSyst,
              idConfig: configId,
              isActive: true,
            },
          },
        },
        include: {
          range: true,
        },
        orderBy: {
          rangeId: "asc",
        },
      });

      const matchingRangeRules = rangeRules.filter((rangeRule) =>
        this.pricingRangeMatches(rangeRule.range, widthIn, heightIn),
      );

      if (matchingRangeRules.length > 1) {
        throw new BadRequestException(
          `More than one active pricing range matches W=${widthIn.toString()}" and H=${heightIn.toString()}" for ${label}.`,
        );
      }

      if (matchingRangeRules.length === 1) {
        rule = matchingRangeRules[0];
        cache.pricing.set(pricingKey, rule);
      } else if (rangeRules.length > 0) {
        throw new NotFoundException(
          `No active pricing range matches W=${widthIn.toString()}" and H=${heightIn.toString()}" for ${label} in piece ${pieceDto.mark}.`,
        );
      }
    }

    if (!rule) {
      const dbRule = await tx.pricingRule.findUnique({
        where: {
          idBrand_idProduct_idSystem_idConfig_idCrystal: {
            idBrand: pieceDto.idBrand,
            idProduct: pieceDto.idProd,
            idSystem: pieceDto.idSyst,
            idConfig: configId,
            idCrystal: crystalId,
          },
        },
      });

      if (dbRule) {
        cache.pricing.set(pricingKey, dbRule);
        rule = dbRule;
      }
    }

    if (!rule) {
      throw new NotFoundException(
        `No pricing rule exists for ${label} in piece ${pieceDto.mark}.`,
      );
    }

    return rule;
  }

  async calculatePieceMetrics(pieceDto: CreatePieceDto | UpsertPieceDto, effectiveMarkup: Decimal,
    tx: PrismaTransactionClient, cache: CalculationCache,
    purpose: DimensionValidationPurpose = 'piece'): Promise<CalculatedPieceCombined> {
    const design = await resolvePieceDesign(tx, pieceDto);
    const doorDesign = await resolveDoorDesign(tx, pieceDto);
    const normalized = design.idFC === undefined ? pieceDto : { ...pieceDto, idFC: design.idFC };
    const hasGlass = garageDesignHasGlass(design.designSnapshot?.design.template) !== false;
    const calculated = await this.calculateBasePieceMetrics(normalized, effectiveMarkup, tx, cache, design.idDesignColor, hasGlass, doorDesign.doorDesignSnapshot, purpose);
    return applyNetworkPricing({ ...calculated, ...design, ...doorDesign }, cache.networkSnapshot);
  }

  private async calculateBasePieceMetrics(
    pieceDto: CreatePieceDto | UpsertPieceDto,
    effectiveMarkup: Decimal,
    tx: PrismaTransactionClient,
    cache: CalculationCache,
    resolvedDesignColorId: number | null,
    hasGlass: boolean,
    doorDesign: DoorDesignSnapshot | null,
    purpose: DimensionValidationPurpose,
  ): Promise<CalculatedPieceCombined> {
    // usamos cache para evitar queries repetidas
    let product = cache.product.get(pieceDto.idProd);

    if (!product) {
      const dbProduct = await tx.product.findUnique({
        where: { id: pieceDto.idProd },
        select: {
          id: true,
          name: true,
          kind: true,
          pricingMode: true,
          diagramFamily: true,
          allowMuntin: true,
          isActive: true,
        },
      });

      if (dbProduct) {
        cache.product.set(pieceDto.idProd, dbProduct);
        product = dbProduct;
      }
    }

    if (!product) {
      throw new NotFoundException(`Product ID #${pieceDto.idProd} not found.`);
    }

    if (!product.isActive) {
      throw new BadRequestException(`Product #${pieceDto.idProd} is inactive.`);
    }

    const allowMuntin = product.allowMuntin !== false;
    if (!allowMuntin) pieceDto = { ...pieceDto, muntin: null };

    if (!Number.isFinite(Number(pieceDto.qty)) || Number(pieceDto.qty) <= 0) {
      throw new BadRequestException("Quantity must be greater than zero.");
    }

    const isLinearMaterial =
      product.kind === ProductKind.LINEAR_MATERIAL &&
      product.pricingMode === PricingMode.LINEAR_INCH;

    const isGlazedUnit =
      product.kind === ProductKind.GLAZED_UNIT &&
      product.pricingMode === PricingMode.AREA_PERIMETER;

    if (!isLinearMaterial && !isGlazedUnit) {
      throw new BadRequestException(
        `Invalid product classification for Product #${pieceDto.idProd}.`,
      );
    }
    let config = cache.config.get(pieceDto.idConf);

    if (!config) {
      const dbConfig = await tx.config.findUnique({
        where: { id: pieceDto.idConf },
        select: {
          conf: true,
          requiresWidth: true,
          requiresHeight: true,
          requiresHeightLeft: true,
          requiresHeightRight: true,
          requiresLegHeight: true,
          requiresSashHeight: true,
          requiresWindowHeight: true,
          fixedPanelCount: true,
          muntinLayout: true,
        },
      });

      if (dbConfig) {
        cache.config.set(pieceDto.idConf, dbConfig);
        config = dbConfig;
      }
    }

    if (!config) {
      throw new NotFoundException(`Config ID #${pieceDto.idConf} not found.`);
    }

    // validamos que la config realmente pertenezca al system
    // y leemos allowScreen desde SysConf

    const sysConfKey = `${pieceDto.idSyst}-${pieceDto.idConf}`;

    let sysConf = cache.sysConf.get(sysConfKey);

    if (!sysConf) {
      const dbSysConf = await tx.sysConf.findUnique({
        where: {
          idSystem_idConfig: {
            idSystem: pieceDto.idSyst,
            idConfig: pieceDto.idConf,
          },
        },
        select: {
          isSelectableInEstimate: true,
          allowScreen: true,
          muntinAssignments: MUNTIN_ASSIGNMENTS_INCLUDE,
          dimensionMode: true,
          minimumBillableWidthIn: true,
          minimumBillableHeightIn: true,
          billableHeightMode: true,
          billableHeightPercentOfWidth: true,
          billableHeightFixedIn: true,

          requiresWidth: true,
          requiresHeight: true,
          requiresHeightLeft: true,
          requiresHeightRight: true,
          requiresDoorWidth: true,
          requiresDoorHeight: true,
          requiresLeftSideliteWidth: true,
          requiresRightSideliteWidth: true,
          requiresLeftPanels: true,
          requiresRightPanels: true,
          requiresPanelCount: true,
          requiresHorizontalHeights: true,

          pricingComponents: {
            select: {
              componentType: true,
              sourceConfigId: true,
              quantity: true,
              sourceSysConf: {
                select: {
                  minimumBillableWidthIn: true,
                  minimumBillableHeightIn: true,
                  billableHeightMode: true,
                  billableHeightPercentOfWidth: true,
                  billableHeightFixedIn: true,
                  config: {
                    select: {
                      conf: true,
                    },
                  },
                },
              },
            },
            orderBy: {
              componentType: "asc",
            },
          },

          activeOptions: { select: { optionId: true } },
          preparationOptions: { select: { optionId: true } },
          sillOptions: { select: { optionId: true } },
          reinforcementOptions: { select: { optionId: true } },
        },
      });

      if (dbSysConf) {
        cache.sysConf.set(sysConfKey, dbSysConf);
        sysConf = dbSysConf;
      }
    }

    if (!sysConf) {
      throw new BadRequestException(
        "The selected configuration does not belong to the selected system.",
      );
    }

    if (!sysConf.isSelectableInEstimate) {
      throw new BadRequestException(
        "The selected configuration is currently unavailable in estimates.",
      );
    }

    if (!pieceDto.idFC) {
      throw new BadRequestException("Frame color is required");
    }

    const sfcKey = `${pieceDto.idSyst}-${pieceDto.idFC}`;

    let systemFrameColor = cache.systemFrameColor.get(sfcKey);

    if (!systemFrameColor) {
      const dbSystemFrameColor = await tx.systemFrameColor.findUnique({
        where: {
          idSystem_idFrameColor: {
            idSystem: pieceDto.idSyst,
            idFrameColor: pieceDto.idFC,
          },
        },
        select: {
          idSystem: true,
          idFrameColor: true,
          modifierEnabled: true,
          basePriceMultiplier: true,
          basePriceDeduction: true,
        },
      });

      if (dbSystemFrameColor) {
        cache.systemFrameColor.set(sfcKey, dbSystemFrameColor);
        systemFrameColor = dbSystemFrameColor;
      }
    }

    if (!systemFrameColor) {
      throw new BadRequestException(
        "The selected frame color is not available for the selected system.",
      );
    }

    let designColorModifier: FrameBaseModifier | null = null;
    if (resolvedDesignColorId !== null) {
      const designColorKey = `${pieceDto.idSyst}-${resolvedDesignColorId}`;
      if (!cache.systemDesignColorModifier.has(designColorKey)) {
        const modifier = await tx.systemDesignColorModifier.findUnique({
          where: {
            idSystem_idDesignColor: {
              idSystem: pieceDto.idSyst,
              idDesignColor: resolvedDesignColorId,
            },
          },
          select: {
            modifierEnabled: true,
            basePriceMultiplier: true,
            basePriceDeduction: true,
          },
        });
        cache.systemDesignColorModifier.set(designColorKey, modifier);
      }
      designColorModifier = cache.systemDesignColorModifier.get(designColorKey) ?? null;
    }
    // Design pricing includes the matching frame; these modifiers never stack.
    const adjustBase = (base: Decimal) => resolvedDesignColorId !== null
      ? applyDesignBaseModifier(base, designColorModifier)
      : applyFrameBaseModifier(base, systemFrameColor);

    if (isLinearMaterial) {
      if (doorDesign) {
        throw new BadRequestException("Door designs are not allowed for linear material.");
      }
      if (!pieceDto.width) {
        throw new BadRequestException("Width is required for linear material.");
      }

      if (pieceDto.screen) {
        throw new BadRequestException(
          "Screen is not allowed for linear material.",
        );
      }

      if ((pieceDto as any).muntin) {
        throw new BadRequestException(
          "Muntins are not allowed for linear material.",
        );
      }

      if ((pieceDto as any).highBottom) {
        throw new BadRequestException(
          "High Bottom is not allowed for linear material.",
        );
      }

      if (
        pieceDto.idCryst ||
        pieceDto.idTint ||
        pieceDto.idCoat ||
        pieceDto.idPrivacy
      ) {
        throw new BadRequestException(
          "Glass, tint, coating and Privacy are not allowed for linear material.",
        );
      }

      const linearPricingKey = `${pieceDto.idBrand}-${pieceDto.idProd}-${pieceDto.idSyst}-${pieceDto.idConf}`;

      let linearRule = cache.linearPricing.get(linearPricingKey);

      if (!linearRule) {
        const dbLinearRule = await tx.linearPricingRule.findUnique({
          where: {
            idBrand_idProduct_idSystem_idConfig: {
              idBrand: pieceDto.idBrand,
              idProduct: pieceDto.idProd,
              idSystem: pieceDto.idSyst,
              idConfig: pieceDto.idConf,
            },
          },
        });

        if (dbLinearRule) {
          cache.linearPricing.set(linearPricingKey, dbLinearRule);
          linearRule = dbLinearRule;
        }
      }

      if (!linearRule) {
        throw new NotFoundException(
          `No linear pricing rule for piece: ${pieceDto.mark}.`,
        );
      }

      const widthIn = new Decimal(String(pieceDto.width));

      if (widthIn.lte(0)) {
        throw new BadRequestException(
          "Width must be greater than zero for linear material.",
        );
      }

      const minLengthIn = new Decimal(linearRule.minLengthIn.toString());
      const maxLengthIn = new Decimal(linearRule.maxLengthIn.toString());

      if (widthIn.lt(minLengthIn) || widthIn.gt(maxLengthIn)) {
        throw new BadRequestException(
          `Linear material length must be between ${minLengthIn.toString()} and ${maxLengthIn.toString()} inches.`,
        );
      }

      const costPerInch = new Decimal(linearRule.costPerInch.toString());

      const rate = adjustBase(widthIn.mul(costPerInch));

      const markupAmount = rate.mul(effectiveMarkup);
      const price = rate.add(markupAmount);
      const netProfit = price.sub(rate);

      const dealerMarkupFromDto = new Decimal(
        (pieceDto as any).dealerMarkup || 0,
      );
      const dealerMarkupDecimal = dealerMarkupFromDto.div(100);

      const qtyDec = new Decimal(pieceDto.qty || 1);

      const rateR = rate.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const priceR = price.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const netProfitR = priceR.sub(rateR);
      const markupR = effectiveMarkup.toDecimalPlaces(18, Decimal.ROUND_HALF_UP);
      const dealerMarkupDecimalR = dealerMarkupDecimal.toDecimalPlaces(
        4,
        Decimal.ROUND_HALF_UP,
      );

      const subtotalR = priceR
        .mul(qtyDec)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      // El precio unitario en centavos es la base común de línea, resumen y ganancia.
      const customerPriceR = priceR.mul(new Decimal(1).add(dealerMarkupDecimalR))
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const customerSubtotalR = customerPriceR.mul(qtyDec);
      const netProfitDR = customerSubtotalR.sub(subtotalR);

      const result: CalculatedPieceCombined = {
        ...(pieceDto as any),

        idCryst: null,
        idTint: null,
        idCoat: null,
        idPrivacy: null,
        screen: false,
        highBottom: false,
        highBottomPercent: null,
        muntin: null,

        height: null,
        heightLeft: null,
        heightRight: null,
        legHeight: null,
        sashHeight: null,
        windowHeight: null,

        doorWidth: null,
        doorHeight: null,
        leftSideliteWidth: null,
        rightSideliteWidth: null,
        leftPanels: null,
        rightPanels: null,
        panelCount: null,
        horizontalHeights: null,

        idActiveOption: null,
        idPreparationOption: null,
        idSillOption: null,
        idReinforcementOption: null,

        rate: rateR,
        price: priceR,
        netProfit: netProfitR,
        markup: markupR,
        dealerMarkupDecimal: dealerMarkupDecimalR,
        netProfitD: netProfitDR,
        subtotal: subtotalR,
        customerPrice: customerPriceR,
        customerSubtotal: customerSubtotalR,
        dpPosPsf: new Decimal(0),
        dpNegPsf: new Decimal(0),
      };

      return applyPromotion(result, cache.promotions, rate);
    }

    if (!pieceDto.idCryst) {
      throw new BadRequestException("Glass is required.");
    }

    let brandTint: any = null;
    let brandCoating: any = null;
    let brandPrivacy: any = null;

    if (hasGlass) {
      if (!pieceDto.idTint) {
        throw new BadRequestException("Tint is required.");
      }

      if (!pieceDto.idCoat) {
        throw new BadRequestException("Coating is required.");
      }

      if (!pieceDto.idPrivacy) {
        throw new BadRequestException("Privacy is required.");
      }

      const brandTintKey = `${pieceDto.idBrand}-${pieceDto.idTint}`;
      brandTint = cache.brandTint.get(brandTintKey);

      if (!brandTint) {
        const dbBrandTint = await tx.brandTint.findUnique({
          where: {
            idBrand_idTint: {
              idBrand: pieceDto.idBrand,
              idTint: pieceDto.idTint,
            },
          },
          select: {
            surchargeEnabled: true,
            costoA: true,
            costoB: true,
            costoC: true,
            tint: {
              select: {
                id: true,
                isActive: true,
              },
            },
          },
        });

        if (dbBrandTint) {
          cache.brandTint.set(brandTintKey, dbBrandTint);
          brandTint = dbBrandTint;
        }
      }

      if (!brandTint || !brandTint.tint.isActive) {
        throw new BadRequestException(
          "The selected Tint is not available for the selected Brand.",
        );
      }

      const brandCoatingKey = `${pieceDto.idBrand}-${pieceDto.idCoat}`;
      brandCoating = cache.brandCoating.get(brandCoatingKey);

      if (!brandCoating) {
        const dbBrandCoating = await tx.brandCoating.findUnique({
          where: {
            idBrand_idCoating: {
              idBrand: pieceDto.idBrand,
              idCoating: pieceDto.idCoat,
            },
          },
          select: {
            surchargeEnabled: true,
            costoA: true,
            costoB: true,
            costoC: true,
            coating: {
              select: {
                id: true,
                isActive: true,
              },
            },
          },
        });

        if (dbBrandCoating) {
          cache.brandCoating.set(brandCoatingKey, dbBrandCoating);
          brandCoating = dbBrandCoating;
        }
      }

      if (!brandCoating || !brandCoating.coating.isActive) {
        throw new BadRequestException(
          "The selected Coating is not available for the selected Brand.",
        );
      }

      const brandPrivacyKey = `${pieceDto.idBrand}-${pieceDto.idPrivacy}`;
      brandPrivacy = cache.brandPrivacy.get(brandPrivacyKey);

      if (!brandPrivacy) {
        const dbBrandPrivacy = await tx.brandPrivacy.findUnique({
          where: {
            idBrand_idPrivacy: {
              idBrand: pieceDto.idBrand,
              idPrivacy: pieceDto.idPrivacy,
            },
          },
          select: {
            surchargeEnabled: true,
            costoA: true,
            costoB: true,
            costoC: true,
            privacy: {
              select: {
                id: true,
                isActive: true,
              },
            },
          },
        });

        if (dbBrandPrivacy) {
          cache.brandPrivacy.set(brandPrivacyKey, dbBrandPrivacy);
          brandPrivacy = dbBrandPrivacy;
        }
      }

      if (!brandPrivacy || !brandPrivacy.privacy.isActive) {
        throw new BadRequestException(
          "The selected Privacy option is not available for the selected Brand.",
        );
      }

      for (const [label, option] of [
        ["Tint", brandTint],
        ["Coating", brandCoating],
        ["Privacy", brandPrivacy],
      ] as const) {
        if (
          option.surchargeEnabled &&
          (option.costoA == null ||
            option.costoB == null ||
            option.costoC == null)
        ) {
          throw new BadRequestException(
            `${label} surcharge is enabled but its Area Cost, Perimeter Cost or Fixed Cost is incomplete.`,
          );
        }
      }
    } else {
      // Keep existing selections for a later glass design, but never persist missing catalog IDs.
      // Availability and surcharge configuration do not apply to a solid design.
      const retainCatalogId = async (
        id: number | null | undefined,
        cachedAssociation: unknown,
        find: (id: number) => PromiseLike<{ id: number } | null>,
      ): Promise<number | null> => {
        if (!Number.isSafeInteger(id) || Number(id) <= 0) return null;
        if (cachedAssociation) return id!;
        return (await find(id!)) ? id! : null;
      };
      const [idTint, idCoat, idPrivacy] = await Promise.all([
        retainCatalogId(
          pieceDto.idTint,
          cache.brandTint.get(`${pieceDto.idBrand}-${pieceDto.idTint}`),
          id => tx.tint.findUnique({ where: { id }, select: { id: true } }),
        ),
        retainCatalogId(
          pieceDto.idCoat,
          cache.brandCoating.get(`${pieceDto.idBrand}-${pieceDto.idCoat}`),
          id => tx.coating.findUnique({ where: { id }, select: { id: true } }),
        ),
        retainCatalogId(
          pieceDto.idPrivacy,
          cache.brandPrivacy.get(`${pieceDto.idBrand}-${pieceDto.idPrivacy}`),
          id => tx.privacy.findUnique({ where: { id }, select: { id: true } }),
        ),
      ]);
      pieceDto = { ...pieceDto, idTint, idCoat, idPrivacy };
    }

    // screen solo se permite si SysConf.allowScreen = true
    if (pieceDto.screen && !sysConf.allowScreen) {
      throw new BadRequestException(
        "Screen is not allowed for the selected configuration.",
      );
    }

    const highBottom = (pieceDto as any).highBottom === true;

    const highBottomSettingsKey = `${pieceDto.idBrand}-${pieceDto.idSyst}`;

    let highBottomSettings = cache.highBottomSettings.get(
      highBottomSettingsKey,
    );

    if (!highBottomSettings) {
      const dbSystem = await tx.system.findUnique({
        where: { id: pieceDto.idSyst },
        select: {
          id: true,
          idBrand: true,
          allowHighBottom: true,
          brandProduct: {
            select: {
              brand: {
                select: {
                  id: true,
                  highBottomPercent: true,
                },
              },
            },
          },
        },
      });

      if (dbSystem) {
        cache.highBottomSettings.set(highBottomSettingsKey, dbSystem);
        highBottomSettings = dbSystem;
      }
    }

    if (!highBottomSettings) {
      throw new NotFoundException(`System ID #${pieceDto.idSyst} not found.`);
    }

    if (highBottomSettings.idBrand !== pieceDto.idBrand) {
      throw new BadRequestException(
        "The selected System does not belong to the selected Brand.",
      );
    }

    if (highBottom && !highBottomSettings.allowHighBottom) {
      throw new BadRequestException(
        "High Bottom is not allowed for the selected System.",
      );
    }

    const highBottomPercent = highBottom
      ? new Decimal(highBottomSettings.brandProduct?.brand?.highBottomPercent?.toString() ?? 0)
      : null;
    if (highBottomPercent?.lt(0)) {
      throw new BadRequestException(
        "High Bottom percentage cannot be negative for this Brand.",
      );
    }

    const allowedActiveOptionIds = new Set<number>(
      sysConf.activeOptions.map((x) => x.optionId),
    );

    const allowedPreparationOptionIds = new Set<number>(
      sysConf.preparationOptions.map((x) => x.optionId),
    );

    const allowedSillOptionIds = new Set<number>(
      sysConf.sillOptions.map((x) => x.optionId),
    );

    const allowedReinforcementOptionIds = new Set<number>(
      sysConf.reinforcementOptions.map((x) => x.optionId),
    );

    const validateSingleSysConfOption = (
      label: string,
      selectedId: number | undefined | null,
      allowedIds: Set<number>,
    ) => {
      // si este SysConf no tiene opciones para ese campo, no permitimos que manden un valor
      if (allowedIds.size === 0) {
        if (selectedId != null) {
          throw new BadRequestException(
            `${label} is not allowed for the selected configuration.`,
          );
        }
        return;
      }

      // si el SysConf si tiene opciones configuradas, exigimos que el usuario seleccione una valida
      if (selectedId == null) {
        throw new BadRequestException(
          `${label} is required for the selected configuration.`,
        );
      }

      if (!allowedIds.has(selectedId)) {
        throw new BadRequestException(
          `${label} is invalid for the selected configuration.`,
        );
      }
    };

    validateSingleSysConfOption(
      "Active option",
      pieceDto.idActiveOption,
      allowedActiveOptionIds,
    );

    validateSingleSysConfOption(
      "Preparation option",
      pieceDto.idPreparationOption,
      allowedPreparationOptionIds,
    );

    validateSingleSysConfOption(
      "Sill option",
      pieceDto.idSillOption,
      allowedSillOptionIds,
    );

    validateSingleSysConfOption(
      "Reinforcement option",
      pieceDto.idReinforcementOption,
      allowedReinforcementOptionIds,
    );

    const dimensionMode: DimensionMode =
      sysConf.dimensionMode ?? DimensionMode.STANDARD;
    const normalizeMuntin = (windowWall?: WindowWallMuntinGeometry) =>
      allowMuntin && !doorDesign ? this.muntinService.normalizePieceMuntinFromCatalog(
        pieceDto.muntin,
        config.muntinLayout,
        tx as any,
        {
          crystalId: Number(pieceDto.idCryst),
          rules: catalogMuntinRules(sysConf.muntinAssignments ?? []),
        },
        windowWall,
      ) : Promise.resolve(null);
    // Validate Window Wall dimensions before normalizing its shared grid.
    // One H/V selection is repeated in every physical glass cell.
    let normalizedMuntin = dimensionMode === DimensionMode.WINDOW_WALL ? null : await normalizeMuntin();

    const need = (v?: number | boolean | null) => v === 1 || v === true;
    const missing: string[] = [];

    const isBlank = (value: unknown) => value == null || value === "";

    const requireField = (
      enabled: boolean,
      fieldName: string,
      value: unknown,
    ) => {
      if (enabled && isBlank(value)) {
        missing.push(fieldName);
      }
    };

    if (dimensionMode === DimensionMode.STANDARD) {
      // comentario en espanol: comportamiento viejo intacto para configs normales
      if (need(config.requiresWidth) && isBlank(pieceDto.width)) {
        missing.push("width");
      }

      if (need(config.requiresHeight) && isBlank(pieceDto.height)) {
        missing.push("height");
      }

      if (need(config.requiresHeightLeft) && isBlank(pieceDto.heightLeft)) {
        missing.push("heightLeft");
      }

      if (need(config.requiresHeightRight) && isBlank(pieceDto.heightRight)) {
        missing.push("heightRight");
      }

      if (need(config.requiresLegHeight) && isBlank(pieceDto.legHeight)) {
        missing.push("legHeight");
      }

      if (
        need(config.requiresSashHeight) &&
        isBlank((pieceDto as any).sashHeight)
      ) {
        missing.push("sashHeight");
      }
      if (
        need(config.requiresWindowHeight) &&
        isBlank((pieceDto as any).windowHeight)
      ) {
        missing.push("windowHeight");
      }
    } else {
      // comentario en espanol: modos nuevos usan SysConf, no nombres como X/OX/XO
      requireField(sysConf.requiresWidth, "width", pieceDto.width);
      requireField(sysConf.requiresHeight, "height", pieceDto.height);
      requireField(
        sysConf.requiresHeightLeft,
        "heightLeft",
        pieceDto.heightLeft,
      );
      requireField(
        sysConf.requiresHeightRight,
        "heightRight",
        pieceDto.heightRight,
      );

      requireField(
        sysConf.requiresDoorWidth,
        "doorWidth",
        (pieceDto as any).doorWidth,
      );

      requireField(
        sysConf.requiresDoorHeight,
        "doorHeight",
        (pieceDto as any).doorHeight,
      );

      requireField(
        sysConf.requiresLeftSideliteWidth,
        "leftSideliteWidth",
        (pieceDto as any).leftSideliteWidth,
      );

      requireField(
        sysConf.requiresRightSideliteWidth,
        "rightSideliteWidth",
        (pieceDto as any).rightSideliteWidth,
      );

      requireField(
        sysConf.requiresLeftPanels,
        "leftPanels",
        (pieceDto as any).leftPanels,
      );

      requireField(
        sysConf.requiresRightPanels,
        "rightPanels",
        (pieceDto as any).rightPanels,
      );

    }

    // A fixed value belongs to Config and applies in every dimension mode.
    // The SysConf flag remains as the manual fallback for variable layouts.
    if (config.fixedPanelCount == null) {
      requireField(
        sysConf.requiresPanelCount,
        "panelCount",
        (pieceDto as any).panelCount,
      );
    }

    if (missing.length) {
      throw new BadRequestException(
        `Missing required dimensions: ${missing.join(", ")}`,
      );
    }

    // comentario en español: estas dimensiones pertenecen exclusivamente
    // a Config en modo STANDARD. Limpiamos cualquier valor obsoleto.
    const mutablePieceDto = pieceDto as any;

    mutablePieceDto.panelCount = resolvePiecePanelCount({
      fixedPanelCount: config.fixedPanelCount,
      requiresPanelCount: Boolean(sysConf.requiresPanelCount),
      requestedPanelCount: mutablePieceDto.panelCount,
    });

    if (
      dimensionMode !== DimensionMode.STANDARD ||
      !need(config.requiresLegHeight)
    ) {
      mutablePieceDto.legHeight = null;
    }

    if (
      dimensionMode !== DimensionMode.STANDARD ||
      !need(config.requiresSashHeight)
    ) {
      mutablePieceDto.sashHeight = null;
    }

    if (
      dimensionMode !== DimensionMode.STANDARD ||
      !need(config.requiresWindowHeight)
    ) {
      mutablePieceDto.windowHeight = null;
    }

    if (
      dimensionMode === DimensionMode.WINDOW_WALL &&
      sysConf.requiresHorizontalHeights &&
      Array.isArray((pieceDto as any).horizontalHeights) &&
      (pieceDto as any).horizontalHeights.length > 0
    ) {
      const horizontalHeightsRaw = (pieceDto as any).horizontalHeights;

      const totalHeightForHorizontals = Number((pieceDto as any).height || 0);

      if (
        !Number.isFinite(totalHeightForHorizontals) ||
        totalHeightForHorizontals <= 0
      ) {
        throw new BadRequestException(
          "Height is required to validate Horizontal Heights.",
        );
      }

      const horizontalHeights = horizontalHeightsRaw.map(
        (value: unknown, index: number) => ({
          value: Number(value),
          index,
        }),
      );

      const invalidNumber = horizontalHeights.find(
        (item) => !Number.isFinite(item.value),
      );

      if (invalidNumber) {
        throw new BadRequestException(
          `Horizontal Height ${invalidNumber.index + 1} must be a valid number.`,
        );
      }

      const sortedHorizontalHeights = [...horizontalHeights].sort(
        (a, b) => a.value - b.value,
      );

      const outOfRange = sortedHorizontalHeights.find(
        (item) => item.value <= 0 || item.value >= totalHeightForHorizontals,
      );

      if (outOfRange) {
        throw new BadRequestException(
          `Horizontal Height ${outOfRange.index + 1} must be greater than 0 and less than Height.`,
        );
      }

      const duplicate = sortedHorizontalHeights.find(
        (item, idx) =>
          idx > 0 && item.value === sortedHorizontalHeights[idx - 1].value,
      );

      if (duplicate) {
        throw new BadRequestException(
          "Horizontal Heights cannot contain duplicate positions.",
        );
      }

      const horizontalPoints = [
        0,
        ...sortedHorizontalHeights.map((item) => item.value),
        totalHeightForHorizontals,
      ];

      const invalidGapIndex = horizontalPoints.findIndex((point, idx) => {
        if (idx === 0) return false;

        return point - horizontalPoints[idx - 1] < 18;
      });

      if (invalidGapIndex !== -1) {
        const from = horizontalPoints[invalidGapIndex - 1];
        const to = horizontalPoints[invalidGapIndex];

        throw new BadRequestException(
          `The space between ${from}" and ${to}" cannot be less than 18 inches.`,
        );
      }
    }

    const MIN_SASH_HEIGHT_IN = new Decimal(19.625);

    const sashHeightRaw = (pieceDto as any).sashHeight;
    const totalHeightRaw = pieceDto.height;

    if (!isBlank(sashHeightRaw)) {
      const sashHeight = new Decimal(String(sashHeightRaw));

      if (sashHeight.lt(MIN_SASH_HEIGHT_IN)) {
        throw new BadRequestException(
          `Sash Height cannot be less than ${MIN_SASH_HEIGHT_IN.toString()} inches.`,
        );
      }

      if (isBlank(totalHeightRaw)) {
        throw new BadRequestException(
          "Height is required to validate Sash Height.",
        );
      }

      const totalHeight = new Decimal(String(totalHeightRaw));

      if (totalHeight.lte(0)) {
        throw new BadRequestException(
          "Height must be greater than zero to validate Sash Height.",
        );
      }

      const maxSashHeight = totalHeight.div(2);

      if (sashHeight.gt(maxSashHeight)) {
        throw new BadRequestException(
          `Sash Height cannot be greater than half of the total height (${maxSashHeight.toDecimalPlaces(3).toString()} inches).`,
        );
      }
    }

    const windowHeightRaw = (pieceDto as any).windowHeight;
    const openHeightRaw = pieceDto.height;

    if (
      need(config.requiresWindowHeight) &&
      !isBlank(windowHeightRaw)
    ) {
      const windowHeight = new Decimal(String(windowHeightRaw));

      if (windowHeight.lt(MIN_WINDOW_HEIGHT_IN)) {
        throw new BadRequestException(
          `Window Height must be at least ${MIN_WINDOW_HEIGHT_IN.toString()} inches.`,
        );
      }

      if (isBlank(openHeightRaw)) {
        throw new BadRequestException(
          "Open Height is required to validate Window Height.",
        );
      }

      const openHeight = new Decimal(String(openHeightRaw));
      const fixHeight = openHeight.minus(windowHeight);

      if (fixHeight.lt(MIN_FIX_HEIGHT_IN)) {
        throw new BadRequestException(
          `FIX Height (Open Height - Window Height) must be at least ${MIN_FIX_HEIGHT_IN.toString()} inches.`,
        );
      }
    }

    const doorHeightRaw = (pieceDto as any).doorHeight;
    const openingHeightRaw = pieceDto.height;

    if (sysConf.requiresDoorHeight && !isBlank(doorHeightRaw)) {
      const doorHeight = new Decimal(String(doorHeightRaw));

      if (doorHeight.lte(0)) {
        throw new BadRequestException("Door Height must be greater than zero.");
      }

      if (!isBlank(openingHeightRaw)) {
        const openingHeight = new Decimal(String(openingHeightRaw));
        const transomHeight = openingHeight.minus(doorHeight);

        if (transomHeight.lt(MIN_TRANSOM_HEIGHT_IN)) {
          throw new BadRequestException(
            `Transom Height (Opening Height - Door Height) must be at least ${MIN_TRANSOM_HEIGHT_IN.toString()} inches.`,
          );
        }
      }
    }

    const governingDims =
      await this.dimensionValidationService.computeGoverningDimsFromConfig(
        pieceDto,
        tx as any,
      );

    const windowWallPanelCount =
      dimensionMode === DimensionMode.WINDOW_WALL
        ? Number((pieceDto as any).panelCount)
        : 1;

    if (
      !Number.isInteger(windowWallPanelCount) ||
      windowWallPanelCount < 1
    ) {
      throw new BadRequestException(
        "Panel Count must be a whole number greater than zero.",
      );
    }

    const directPricingWidthIn =
      dimensionMode === DimensionMode.WINDOW_WALL
        ? new Decimal(String(governingDims.widthIn)).div(windowWallPanelCount)
        : new Decimal(String(governingDims.widthIn));

    const enabledGlassOptions = (hasGlass ? [brandTint, brandCoating, brandPrivacy] : []).filter(
      (option) => option.surchargeEnabled,
    );

    const computeConfiguredGlassOptionSurcharge = (
      widthIn: Decimal,
      heightIn: Decimal,
    ) =>
      enabledGlassOptions.reduce(
        (total, option) =>
          total.add(
            computeGlassOptionSurcharge(
              widthIn,
              heightIn,
              new Decimal(option.costoA.toString()),
              new Decimal(option.costoB.toString()),
              new Decimal(option.costoC.toString()),
            ),
          ),
        new Decimal(0),
      );

    const dpCheck =
      await this.dimensionValidationService.validateAgainstDimensionPolicy(
        pieceDto,
        tx as any,
        purpose,
      );
    if (!dpCheck.ok) {
      if (dpCheck.reason === "NOT_RATED") {
        throw new BadRequestException(
          dpCheck.note ??
          "No dimension policy exists for this System + Config + Crystal combination.",
        );
      }

      if (dpCheck.reason === "OVERSIZE") {
        throw new EstimatePieceDimensionsNotAllowedException();
      }
    }

    if (dimensionMode === DimensionMode.WINDOW_WALL) {
      normalizedMuntin = await normalizeMuntin({
        panelCount: windowWallPanelCount,
        horizontalHeights: pieceDto.horizontalHeights,
        totalHeight: Number(pieceDto.height),
      });
    }

    const dpPosPsf = new Decimal(dpCheck.dpPos ?? 0).toDecimalPlaces(
      2,
      Decimal.ROUND_HALF_UP,
    );
    const dpNegPsf = new Decimal(dpCheck.dpNeg ?? 0).toDecimalPlaces(
      2,
      Decimal.ROUND_HALF_UP,
    );

    const pricingComponents = sysConf.pricingComponents ?? [];

    let baseRate: Decimal;
    let glassOptionSurchargeRate = new Decimal(0);

    if (pricingComponents.length === 0) {
      // XT/XXT se cotiza aquí como una sola pieza con Width + Opening Height.
      // Los rangos se evalúan con las dimensiones facturables.
      const doorPricing = await this.usesPivotTransomDoorPricing(
        pieceDto, product.diagramFamily, config.conf, tx, cache,
      );
      let pricingDimensions: { widthIn: Decimal; heightIn: Decimal };
      if (doorPricing) {
        pricingDimensions = pivotTransomDoorPricingDimensions(
          directPricingWidthIn, new Decimal(String(governingDims.heightIn)), pieceDto.doorHeight,
        );
      } else if (await this.usesSerie155WindowHeightPricing(pieceDto, product.name, config.conf, tx, cache)) {
        if (!pieceDto.windowHeight) throw new BadRequestException("Window Height is required for Serie 155 SH/FX SGP pricing.");
        // These ranges price the entire assembly using the entered height of the upper window.
        pricingDimensions = { widthIn: directPricingWidthIn, heightIn: new Decimal(pieceDto.windowHeight) };
      } else {
        pricingDimensions = resolveBillablePricingDimensions({
          actualWidthIn: directPricingWidthIn,
          actualHeightIn: new Decimal(String(governingDims.heightIn)),
          minimumBillableWidthIn: sysConf.minimumBillableWidthIn,
          minimumBillableHeightIn: sysConf.minimumBillableHeightIn,
          billableHeightMode: sysConf.billableHeightMode,
          billableHeightPercentOfWidth:
            sysConf.billableHeightPercentOfWidth,
          billableHeightFixedIn: sysConf.billableHeightFixedIn,
        });
      }
      const { widthIn: pricingWidthIn, heightIn: pricingHeightIn } = pricingDimensions;

      const pricingWidthFt = pricingWidthIn.div(12);
      const pricingHeightFt = pricingHeightIn.div(12);

      const areaFt2 = pricingWidthFt.mul(pricingHeightFt);
      const perimeterFt = pricingWidthFt.add(pricingHeightFt).mul(2);

      const rule = await this.getPricingRuleForConfig(
        pieceDto,
        pieceDto.idConf,
        pricingWidthIn,
        pricingHeightIn,
        `configuration ${config.conf}`,
        tx,
        cache,
      );

      const A = new Decimal(rule.costoA.toString());
      const B = new Decimal(rule.costoB.toString());
      const C = new Decimal(rule.costoC.toString());

      const directBaseRate = computeBasePrice(
        areaFt2,
        perimeterFt,
        A,
        B,
        C,
      );

      baseRate =
        dimensionMode === DimensionMode.WINDOW_WALL
          ? directBaseRate
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .mul(windowWallPanelCount)
          : directBaseRate;

      const directGlassOptionSurcharge =
        computeConfiguredGlassOptionSurcharge(
          directPricingWidthIn,
          new Decimal(String(governingDims.heightIn)),
        );

      glassOptionSurchargeRate =
        dimensionMode === DimensionMode.WINDOW_WALL
          ? directGlassOptionSurcharge
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .mul(windowWallPanelCount)
          : directGlassOptionSurcharge;
    } else {
      // Cada componente se redondea a centavos antes de sumarlo.
      const componentPrices: Decimal[] = [];
      const componentGlassOptionSurcharges: Decimal[] = [];

      const computeRoundedComponentPrice = async (
        component: (typeof pricingComponents)[number],
        widthIn: Decimal,
        heightIn: Decimal,
        label: string,
      ): Promise<Decimal> => {
        if (widthIn.lte(0) || heightIn.lte(0)) {
          throw new BadRequestException(
            `${label} dimensions must be greater than zero.`,
          );
        }

        // Pivot sidelites use the configured Door Height, or Opening Height
        // when that field is not used. Physical glass surcharges stay unchanged.
        const sideliteHeightIn = component.componentType === 'SIDELITE'
          && product.diagramFamily === 'PIVOT_DOOR'
          && sysConf.requiresDoorHeight
          ? new Decimal(String(pieceDto.doorHeight))
          : heightIn;
        const doorPricing = component.componentType === 'DOOR'
          && await this.usesPivotTransomDoorPricing(
            pieceDto, product.diagramFamily, component.sourceSysConf.config.conf, tx, cache,
          );
        const { widthIn: billableWidthIn, heightIn: billableHeightIn } = doorPricing
          ? pivotTransomDoorPricingDimensions(widthIn, heightIn, pieceDto.doorHeight)
          : resolveBillablePricingDimensions({
            actualWidthIn: widthIn,
            actualHeightIn: sideliteHeightIn,
            minimumBillableWidthIn:
              component.sourceSysConf.minimumBillableWidthIn,
            minimumBillableHeightIn:
              component.sourceSysConf.minimumBillableHeightIn,
            billableHeightMode: component.sourceSysConf.billableHeightMode,
            billableHeightPercentOfWidth:
              component.sourceSysConf.billableHeightPercentOfWidth,
            billableHeightFixedIn:
              component.sourceSysConf.billableHeightFixedIn,
          });

        const rule = await this.getPricingRuleForConfig(
          pieceDto,
          component.sourceConfigId,
          billableWidthIn,
          billableHeightIn,
          label,
          tx,
          cache,
        );

        const componentWidthFt = billableWidthIn.div(12);
        const componentHeightFt = billableHeightIn.div(12);

        const componentAreaFt2 = componentWidthFt.mul(componentHeightFt);
        const componentPerimeterFt = componentWidthFt
          .add(componentHeightFt)
          .mul(2);

        const componentBasePrice = computeBasePrice(
          componentAreaFt2,
          componentPerimeterFt,
          new Decimal(rule.costoA.toString()),
          new Decimal(rule.costoB.toString()),
          new Decimal(rule.costoC.toString()),
        );

        return componentBasePrice.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      };

      let resolvedComponents;

      try {
        resolvedComponents = resolvePieceComponents({
          idSystem: pieceDto.idSyst,
          idConfig: pieceDto.idConf,
          configName: config.conf,
          dimensionMode,
          pricingComponents,
          width: governingDims.widthIn,
          height: governingDims.heightIn,
          doorWidth: (pieceDto as any).doorWidth,
          doorHeight: (pieceDto as any).doorHeight,
          leftSideliteWidth: (pieceDto as any).leftSideliteWidth,
          rightSideliteWidth: (pieceDto as any).rightSideliteWidth,
          leftPanels: (pieceDto as any).leftPanels,
          rightPanels: (pieceDto as any).rightPanels,
          panelCount: (pieceDto as any).panelCount,
        });
      } catch (error) {
        throw new BadRequestException(
          error instanceof Error ? error.message : String(error),
        );
      }

      for (const resolved of resolvedComponents) {
        const component = pricingComponents.find(
          (candidate) =>
            candidate.sourceConfigId === resolved.idConfig &&
            candidate.componentType === resolved.componentType,
        );

        if (!component || resolved.widthIn == null || resolved.heightIn == null) {
          throw new BadRequestException(
            `Unable to resolve pricing metadata for ${resolved.componentLabel}.`,
          );
        }

        const componentWidthIn = new Decimal(resolved.widthIn);
        const componentHeightIn = new Decimal(resolved.heightIn);

        componentPrices.push(
          await computeRoundedComponentPrice(
            component,
            componentWidthIn,
            componentHeightIn,
            resolved.componentLabel,
          ),
        );

        componentGlassOptionSurcharges.push(
          computeConfiguredGlassOptionSurcharge(
            componentWidthIn,
            componentHeightIn,
          ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
        );
      }

      baseRate = componentPrices.reduce(
        (total, componentPrice) => total.add(componentPrice),
        new Decimal(0),
      );

      glassOptionSurchargeRate = componentGlassOptionSurcharges.reduce(
        (total, componentSurcharge) => total.add(componentSurcharge),
        new Decimal(0),
      );
    }

    const adjustedBaseRate = adjustBase(baseRate);
    const baseRateWithHighBottom = highBottomPercent?.gt(0)
      ? adjustedBaseRate.mul(new Decimal(1).add(highBottomPercent.div(100)))
      : adjustedBaseRate;

    const rate = baseRateWithHighBottom.add(glassOptionSurchargeRate).add(doorDesign?.unitPrice ?? 0);

    const markupAmount = rate.mul(effectiveMarkup);
    const price = rate.add(markupAmount);
    const netProfit = price.sub(rate);

    const dealerMarkupFromDto = new Decimal(
      (pieceDto as any).dealerMarkup || 0,
    );
    const dealerMarkupDecimal = dealerMarkupFromDto.div(100);

    const qtyDec = new Decimal(pieceDto.qty || 1);

    const rateR = rate.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const priceR = price.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const netProfitR = priceR.sub(rateR);
    const markupR = effectiveMarkup.toDecimalPlaces(18, Decimal.ROUND_HALF_UP);
    const dealerMarkupDecimalR = dealerMarkupDecimal.toDecimalPlaces(
      4,
      Decimal.ROUND_HALF_UP,
    );

    const subtotalR = priceR
      .mul(qtyDec)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    // El precio unitario en centavos es la base común de línea, resumen y ganancia.
    const customerPriceR = priceR.mul(new Decimal(1).add(dealerMarkupDecimalR))
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const customerSubtotalR = customerPriceR.mul(qtyDec);
    const netProfitDR = customerSubtotalR.sub(subtotalR);

    const result: CalculatedPieceCombined = {
      ...(pieceDto as any),
      muntin: normalizedMuntin,
      highBottom,
      highBottomPercent: highBottomPercent
        ? highBottomPercent.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        : null,

      rate: rateR,
      price: priceR,
      netProfit: netProfitR,
      markup: markupR,
      dealerMarkupDecimal: dealerMarkupDecimalR,
      netProfitD: netProfitDR,
      subtotal: subtotalR,
      customerPrice: customerPriceR,
      customerSubtotal: customerSubtotalR,
      dpPosPsf,
      dpNegPsf,
    };

    return applyPromotion(result, cache.promotions, rate);
  }

  calculateEstimateTotals(
    pieces: CalculatedPieceCombined[],
    factoryTaxRate: Decimal,
    customerTaxRate: Decimal,
  ): EstimateTotalsResult {
    const normalizedPieces: NormalizedEstimateTotalsPiece[] = pieces.map(
      (piece) => ({
        qty: piece.qty,
        regularPrice: piece.regularPrice, regularCustomerPrice: piece.regularCustomerPrice, promotionSnapshot: piece.promotionSnapshot,
        rate: piece.rate,
        price: piece.price,
        customerPrice: piece.customerPrice,
        dealerMarkupDecimal: piece.dealerMarkupDecimal,
      }),
    );

    return { ...this.calculateNormalizedEstimateTotals(
      normalizedPieces,
      factoryTaxRate,
      customerTaxRate,
    ), ...networkPieceTotals(pieces) };
  }

  calculateEstimateTotalsFromPersistedPieces(
    pieces: PersistedPieceTotalsInput[],
    factoryTaxRate: Decimal,
    customerTaxRate: Decimal,
  ): EstimateTotalsResult {
    const normalizedPieces: NormalizedEstimateTotalsPiece[] = pieces.map(
      (piece) => ({
        qty: piece.qty,
        regularPrice: piece.regularPrice, regularCustomerPrice: piece.regularCustomerPrice, promotionSnapshot: piece.promotionSnapshot,
        rate: new Decimal(piece.rate.toString()),
        price: new Decimal(piece.price.toString()),
        customerPrice: new Decimal(piece.customerPrice.toString()),

        // comentario en español: dealerMarkup ya está guardado
        // en DB como fracción decimal, por ejemplo 0.1500.
        dealerMarkupDecimal: new Decimal(piece.dealerMarkup.toString()),
      }),
    );

    return { ...this.calculateNormalizedEstimateTotals(
      normalizedPieces,
      factoryTaxRate,
      customerTaxRate,
    ), ...networkPieceTotals(pieces) };
  }

  private calculateNormalizedEstimateTotals(
    pieces: NormalizedEstimateTotalsPiece[],
    factoryTaxRate: Decimal,
    requestedCustomerTaxRate: Decimal,
  ): EstimateTotalsResult {
    const customerTaxRate = storedCustomerTaxRate(requestedCustomerTaxRate);
    const totals = pieces.reduce(
      (acc, piece) => {
        const qty = new Decimal(piece.qty || 0);

        acc.originalPriceT = acc.originalPriceT.add(new Decimal((piece.regularPrice ?? piece.price).toString()).mul(qty));
        acc.originalCustomerPriceT = acc.originalCustomerPriceT.add(new Decimal((piece.regularCustomerPrice ?? piece.customerPrice).toString()).mul(qty));
        acc.rateT = acc.rateT.add(piece.rate.mul(qty));
        acc.priceT = acc.priceT.add(piece.price.mul(qty));

        acc.customerPriceT = acc.customerPriceT.add(
          piece.customerPrice.mul(qty),
        );

        const dealerProfitPiece = piece.customerPrice.sub(piece.price);

        acc.netProfitD = acc.netProfitD.add(dealerProfitPiece.mul(qty));

        return acc;
      },
      {
        originalPriceT: new Decimal(0), originalCustomerPriceT: new Decimal(0),
        rateT: new Decimal(0),
        priceT: new Decimal(0),
        customerPriceT: new Decimal(0),
        netProfitD: new Decimal(0),
      },
    );

    const yourNetProfit = totals.priceT.sub(totals.rateT);

    const taxAmount = totals.priceT.mul(factoryTaxRate);
    const totalPayable = totals.priceT.add(taxAmount);

    const customerTaxAmount = totals.customerPriceT.mul(customerTaxRate);

    const customerTotalPayable = totals.customerPriceT.add(customerTaxAmount);

    return {
      originalPriceT: new Prisma.Decimal(totals.originalPriceT.toFixed(2)),
      originalCustomerPriceT: new Prisma.Decimal(totals.originalCustomerPriceT.toFixed(2)),
      discountAmount: new Prisma.Decimal(totals.originalPriceT.sub(totals.priceT).toFixed(2)),
      customerDiscountAmount: new Prisma.Decimal(totals.originalCustomerPriceT.sub(totals.customerPriceT).toFixed(2)),
      rateT: new Prisma.Decimal(totals.rateT.toFixed(2)),
      priceT: new Prisma.Decimal(totals.priceT.toFixed(2)),
      netProfit: new Prisma.Decimal(yourNetProfit.toFixed(2)),

      taxRate: new Prisma.Decimal(factoryTaxRate.toFixed(4)),
      taxAmount: new Prisma.Decimal(taxAmount.toFixed(2)),
      totalPayable: new Prisma.Decimal(totalPayable.toFixed(2)),

      customerPriceT: new Prisma.Decimal(totals.customerPriceT.toFixed(2)),
      customerTaxRate: new Prisma.Decimal(customerTaxRate.toFixed(4)),
      customerTaxAmount: new Prisma.Decimal(customerTaxAmount.toFixed(2)),
      customerTotalPayable: new Prisma.Decimal(customerTotalPayable.toFixed(2)),

      netProfitD: new Prisma.Decimal(totals.netProfitD.toFixed(2)),
    };
  }
}
