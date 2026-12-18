import { BadRequestException, Injectable } from '@nestjs/common';
import {
  InstallationBillingUnit,
  InstallationLineOrigin,
  InstallationRuleMetric,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import Decimal from 'decimal.js';
import { PrismaService } from '../prisma/prisma.service';
import { areaPerimeterFor } from '../pricing/shape-geometry';
import { dimsInchesToFeet } from '../pricing/units';

type PrismaTransactionClient = Omit<
  PrismaClient,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

export type InstallationProfileSnapshot = {
  id: number | null;
  name: string;
  adjustmentPercent: Decimal;
  minimumCharge: Decimal;
  // Missing only on historical quotes that still use the global percentage.
  rateAdjustments?: InstallationProfileRateAdjustmentsSnapshot;
};

export type InstallationProfileRateAdjustment = {
  serviceId: number;
  ruleId: number | null;
  type: 'AMOUNT' | 'PERCENT';
  value: string;
  legacyLineRounding?: boolean;
};
export type InstallationProfileRateAdjustmentsSnapshot = {
  schema: 1;
  adjustments: InstallationProfileRateAdjustment[];
};

// The profile editor previews the unit tariff. Historical line rounding, minimums
// and quantity multiplication still belong exclusively to quote calculation.
export function adjustedProfileRate(rate: Decimal, type: 'AMOUNT' | 'PERCENT' | null, value: Decimal) {
  const saleRate = (type === 'AMOUNT' ? rate.add(value)
    : rate.mul(new Decimal(1).add(type === 'PERCENT' ? value.div(100) : 0)))
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  if (!saleRate.isFinite() || saleRate.lt(0) || saleRate.gt('99999999999999.9999')) {
    throw new BadRequestException('The adjusted installation tariff exceeds the supported limit.');
  }
  return saleRate;
}

export function installationProfileRateAdjustments(value: unknown): InstallationProfileRateAdjustmentsSnapshot {
  const snapshot = value as InstallationProfileRateAdjustmentsSnapshot;
  if (snapshot?.schema !== 1 || !Array.isArray(snapshot.adjustments)) {
    throw new BadRequestException('The saved installation profile adjustments are invalid.');
  }
  const targets = new Set<string>();
  const adjustments = snapshot.adjustments.map(adjustment => {
    let amount: Decimal;
    try { amount = new Decimal(adjustment.value); } catch {
      throw new BadRequestException('The saved installation profile adjustment is invalid.');
    }
    const key = adjustment.ruleId == null ? `SERVICE:${adjustment.serviceId}` : `RULE:${adjustment.ruleId}`;
    if (!Number.isInteger(adjustment.serviceId) || adjustment.serviceId < 1 ||
        (adjustment.ruleId != null && (!Number.isInteger(adjustment.ruleId) || adjustment.ruleId < 1)) ||
        !['AMOUNT', 'PERCENT'].includes(adjustment.type) || !amount.isFinite() ||
        (adjustment.legacyLineRounding === true && adjustment.type !== 'PERCENT') ||
        amount.decimalPlaces() > 4 || amount.abs().gt('99999999.9999') ||
        (adjustment.type === 'PERCENT' && amount.gt('999999.9999')) ||
        (amount.lt(0) && !(adjustment.legacyLineRounding === true && adjustment.type === 'PERCENT' && amount.gt(-100))) ||
        targets.has(key)) {
      throw new BadRequestException('The saved installation profile adjustment is invalid.');
    }
    targets.add(key);
    return { serviceId: adjustment.serviceId, ruleId: adjustment.ruleId ?? null,
      type: adjustment.type, value: amount.toFixed(4),
      ...(adjustment.legacyLineRounding === true ? { legacyLineRounding: true } : {}) };
  });
  return { schema: 1, adjustments };
}

export type InstallationPricingDimensions = {
  widthIn?: number | string | Prisma.Decimal | null;
  heightIn?: number | string | Prisma.Decimal | null;
  areaSqFt?: number | string | Prisma.Decimal | null;
  heightLeftIn?: number | string | Prisma.Decimal | null;
  heightRightIn?: number | string | Prisma.Decimal | null;
  legHeightIn?: number | string | Prisma.Decimal | null;
  panelCount?: number | null;
  lengthIn?: number | string | Prisma.Decimal | null;
  configName?: string | null;
};

export type InstallationServiceForPricing = Prisma.InstallationServiceGetPayload<{
  include: { rules: true };
}>;

export type InstallationServiceMinimumInput = {
  serviceId: number;
  serviceName: string;
  minimumCharge: Decimal | Prisma.Decimal | string | number;
  adjustedAmount: Decimal | Prisma.Decimal | string | number;
};

export type InstallationServiceMinimumSnapshot = {
  serviceId: number;
  serviceName: string;
  minimumCharge: string;
  calculatedAmount: string;
  adjustment: string;
};

export type InstallationLineTimeSnapshot = {
  schema: 1;
  source: 'SERVICE' | 'RULE';
  minutesPerUnit: string;
  quantity: string;
  occurrences: number;
  totalMinutes: string;
};

type CalculateLineInput = {
  service: InstallationServiceForPricing;
  profile: InstallationProfileSnapshot;
  origin: InstallationLineOrigin;
  dimensions: InstallationPricingDimensions;
  occurrences?: number;
  measurementId?: number | null;
  sourceSystemId?: number | null;
  sourceConfigId?: number | null;
  componentIndex?: number | null;
  componentLabel?: string | null;
  description?: string | null;
  sortOrder?: number;
};

@Injectable()
export class InstallationPricingService {
  constructor(private readonly prisma: PrismaService) {}

  private decimalOrNull(value: unknown): Decimal | null {
    if (value === null || value === undefined || value === '') return null;
    const result = new Decimal(String(value));
    return result.isFinite() ? result : null;
  }

  private requirePositive(value: Decimal | null, label: string): Decimal {
    if (!value || value.lte(0)) {
      throw new BadRequestException(`${label} must be greater than zero.`);
    }
    return value;
  }

  calculateTotalMinutes(lines: Array<{ timeSnapshot?: Prisma.JsonValue }>): Decimal {
    return lines.reduce((total, line) => {
      // Las líneas anteriores al cálculo diario conservan su duración cero.
      if (line.timeSnapshot == null) return total;
      const snapshot = line.timeSnapshot as Partial<InstallationLineTimeSnapshot>;
      let minutes: Decimal;
      try {
        minutes = new Decimal(snapshot.totalMinutes!);
      } catch {
        throw new BadRequestException('The saved installation time is invalid. Please recalculate the quote.');
      }
      if (snapshot.schema !== 1 || !minutes.isFinite() || minutes.lt(0)) {
        throw new BadRequestException('The saved installation time is invalid. Please recalculate the quote.');
      }
      return total.add(minutes);
    }, new Decimal(0));
  }

  calculateServiceMinimums(lines: InstallationServiceMinimumInput[]) {
    const grouped = new Map<
      number,
      {
        serviceName: string;
        minimumCharge: Decimal;
        calculatedAmount: Decimal;
      }
    >();

    for (const line of lines) {
      const minimumCharge = new Decimal(String(line.minimumCharge));
      const adjustedAmount = new Decimal(String(line.adjustedAmount));
      if (!minimumCharge.isFinite() || minimumCharge.lt(0)) {
        throw new BadRequestException(
          `Minimum charge for service "${line.serviceName}" is invalid.`,
        );
      }
      if (!adjustedAmount.isFinite() || adjustedAmount.lt(0)) {
        throw new BadRequestException(
          `Calculated amount for service "${line.serviceName}" is invalid.`,
        );
      }

      const current = grouped.get(line.serviceId);
      if (current) {
        current.calculatedAmount = current.calculatedAmount.add(adjustedAmount);
        current.minimumCharge = minimumCharge;
      } else {
        grouped.set(line.serviceId, {
          serviceName: line.serviceName,
          minimumCharge,
          calculatedAmount: adjustedAmount,
        });
      }
    }

    const snapshot: InstallationServiceMinimumSnapshot[] = [];
    let totalAdjustment = new Decimal(0);

    for (const [serviceId, service] of grouped) {
      const calculatedAmount = service.calculatedAmount.toDecimalPlaces(
        2,
        Decimal.ROUND_HALF_UP,
      );
      const adjustment = Decimal.max(
        0,
        service.minimumCharge.minus(calculatedAmount),
      ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

      totalAdjustment = totalAdjustment.add(adjustment);
      snapshot.push({
        serviceId,
        serviceName: service.serviceName,
        minimumCharge: service.minimumCharge.toFixed(2),
        calculatedAmount: calculatedAmount.toFixed(2),
        adjustment: adjustment.toFixed(2),
      });
    }

    return {
      totalAdjustment: totalAdjustment.toDecimalPlaces(
        2,
        Decimal.ROUND_HALF_UP,
      ),
      snapshot,
    };
  }

  async resolveProfileForUser(
    userId: number,
    tx: PrismaTransactionClient | PrismaService = this.prisma,
  ): Promise<InstallationProfileSnapshot> {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        installationPriceProfile: { include: { adjustments: true } },
        role: {
          select: {
            installationPriceProfile: { include: { adjustments: true } },
          },
        },
      },
    });

    if (!user) throw new BadRequestException(`User #${userId} not found.`);

    const selected =
      (user.installationPriceProfile?.isActive
        ? user.installationPriceProfile
        : null) ??
      (user.role.installationPriceProfile?.isActive
        ? user.role.installationPriceProfile
        : null) ??
      (await tx.installationPriceProfile.findFirst({
        where: { isDefault: true, isActive: true },
        include: { adjustments: true },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      }));

    if (!selected) {
      return {
        id: null,
        name: 'Base',
        adjustmentPercent: new Decimal(0),
        minimumCharge: new Decimal(0),
        rateAdjustments: { schema: 1, adjustments: [] },
      };
    }

    return {
      id: selected.id,
      name: selected.name,
      adjustmentPercent: new Decimal(selected.adjustmentPercent.toString()),
      minimumCharge: new Decimal(selected.minimumCharge.toString()),
      rateAdjustments: installationProfileRateAdjustments({ schema: 1,
        adjustments: (selected.adjustments ?? []).map(adjustment => ({
          serviceId: adjustment.serviceId, ruleId: adjustment.ruleId,
          type: adjustment.type, value: adjustment.value.toString(),
          legacyLineRounding: adjustment.legacyLineRounding,
        })),
      }),
    };
  }

  private matchesRule(
    value: Decimal,
    rule: InstallationServiceForPricing['rules'][number],
  ): boolean {
    if (rule.minValue != null) {
      const minimum = new Decimal(rule.minValue.toString());
      if (value.lt(minimum) || (value.eq(minimum) && !rule.minInclusive)) {
        return false;
      }
    }

    if (rule.maxValue != null) {
      const maximum = new Decimal(rule.maxValue.toString());
      if (value.gt(maximum) || (value.eq(maximum) && !rule.maxInclusive)) {
        return false;
      }
    }

    return true;
  }

  calculateLine(input: CalculateLineInput) {
    const widthIn = this.decimalOrNull(input.dimensions.widthIn);
    const heightIn = this.decimalOrNull(input.dimensions.heightIn);
    const explicitAreaSqFt = this.decimalOrNull(input.dimensions.areaSqFt);
    const heightLeftIn = this.decimalOrNull(input.dimensions.heightLeftIn);
    const heightRightIn = this.decimalOrNull(input.dimensions.heightRightIn);
    const legHeightIn = this.decimalOrNull(input.dimensions.legHeightIn);
    const lengthIn =
      this.decimalOrNull(input.dimensions.lengthIn) ?? widthIn;
    const panelCount =
      input.dimensions.panelCount == null
        ? null
        : Number(input.dimensions.panelCount);

    const configName = input.dimensions.configName?.trim() || null;
    let geometricArea = explicitAreaSqFt ?? new Decimal(0);

    if (
      !explicitAreaSqFt &&
      widthIn &&
      (heightIn || heightLeftIn || heightRightIn)
    ) {
      const dimensionsFt = dimsInchesToFeet({
        width: widthIn.toString(),
        height: heightIn?.toString(),
        heightLeft: heightLeftIn?.toString(),
        heightRight: heightRightIn?.toString(),
        legHeight: legHeightIn?.toString(),
      });

      if (configName) {
        geometricArea = new Decimal(
          areaPerimeterFor(configName, dimensionsFt).areaFt2,
        );
      } else if (heightIn) {
        geometricArea = widthIn.mul(heightIn).div(144);
      }
    }

    const rectangularArea =
      explicitAreaSqFt ??
      (widthIn && heightIn ? widthIn.mul(heightIn).div(144) : null);

    let billableQuantity: Decimal;
    switch (input.service.billingUnit) {
      case InstallationBillingUnit.UNIT:
        billableQuantity = new Decimal(1);
        break;
      case InstallationBillingUnit.PANEL:
        if (!Number.isInteger(panelCount) || Number(panelCount) < 1) {
          throw new BadRequestException(
            `Panel Count is required for service "${input.service.name}".`,
          );
        }
        billableQuantity = new Decimal(Number(panelCount));
        break;
      case InstallationBillingUnit.SQFT:
        billableQuantity = this.requirePositive(
          geometricArea,
          `Area for service "${input.service.name}"`,
        );
        break;
      case InstallationBillingUnit.SQFT_RECTANGULAR:
        billableQuantity = this.requirePositive(
          rectangularArea,
          `Rectangular area for service "${input.service.name}"`,
        );
        break;
      case InstallationBillingUnit.LINEAR_FOOT:
        billableQuantity = this.requirePositive(
          lengthIn,
          `Length for service "${input.service.name}"`,
        ).div(12);
        break;
      default:
        throw new BadRequestException('Unsupported installation billing unit.');
    }

    let metricValue: Decimal | null = null;
    switch (input.service.ruleMetric) {
      case InstallationRuleMetric.NONE:
        break;
      case InstallationRuleMetric.WIDTH:
        metricValue = this.requirePositive(
          widthIn,
          `Width for service "${input.service.name}"`,
        );
        break;
      case InstallationRuleMetric.HEIGHT:
        metricValue = this.requirePositive(
          heightIn,
          `Height for service "${input.service.name}"`,
        );
        break;
      case InstallationRuleMetric.AREA:
        metricValue = this.requirePositive(
          input.service.billingUnit === InstallationBillingUnit.SQFT_RECTANGULAR
            ? rectangularArea
            : geometricArea,
          `Area for service "${input.service.name}"`,
        );
        break;
      case InstallationRuleMetric.PANEL_COUNT:
        if (!Number.isInteger(panelCount) || Number(panelCount) < 1) {
          throw new BadRequestException(
            `Panel Count is required to select a rule for service "${input.service.name}".`,
          );
        }
        metricValue = new Decimal(Number(panelCount));
        break;
      case InstallationRuleMetric.LENGTH:
        metricValue = this.requirePositive(
          lengthIn,
          `Length for service "${input.service.name}"`,
        );
        break;
      default:
        throw new BadRequestException('Unsupported installation rule metric.');
    }

    const activeRules = input.service.rules
      .filter((rule) => rule.isActive)
      .sort((left, right) => left.sortOrder - right.sortOrder || left.id - right.id);

    let selectedRule: InstallationServiceForPricing['rules'][number] | null = null;
    if (metricValue && activeRules.length > 0) {
      const matches = activeRules.filter((rule) =>
        this.matchesRule(metricValue!, rule),
      );
      if (matches.length !== 1) {
        throw new BadRequestException(
          `Service "${input.service.name}" has ${matches.length === 0 ? 'no rule' : 'ambiguous rules'} for metric ${metricValue.toString()}.`,
        );
      }
      selectedRule = matches[0];
    }

    const rate = new Decimal(
      (selectedRule?.rate ?? input.service.baseRate).toString(),
    );
    const occurrences = input.occurrences ?? 1;
    if (!Number.isInteger(occurrences) || occurrences < 1) {
      throw new BadRequestException('Occurrences must be a whole number greater than zero.');
    }

    const minutesPerUnit = new Decimal(
      String(selectedRule?.estimatedMinutes ?? input.service.estimatedMinutes ?? 0),
    );
    if (!minutesPerUnit.isFinite() || minutesPerUnit.lt(0)) {
      throw new BadRequestException(`Estimated time for service "${input.service.name}" is invalid.`);
    }
    // La duración usa la cantidad real, antes de mínimos, ajustes o redondeos de dinero.
    const timeSnapshot: InstallationLineTimeSnapshot = {
      schema: 1,
      source: selectedRule?.estimatedMinutes != null ? 'RULE' : 'SERVICE',
      minutesPerUnit: minutesPerUnit.toString(),
      quantity: billableQuantity.toString(),
      occurrences,
      totalMinutes: minutesPerUnit.mul(billableQuantity).mul(occurrences).toString(),
    };

    const baseAmount = rate
      .mul(billableQuantity)
      .mul(occurrences)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const rateAdjustments = input.profile.rateAdjustments == null
      ? null : installationProfileRateAdjustments(input.profile.rateAdjustments);
    // A selected rule is an independent tariff: absence of its own adjustment
    // means base price, even if the service has a separate adjustment.
    const adjustment = rateAdjustments?.adjustments.find(candidate =>
      candidate.serviceId === input.service.id && candidate.ruleId === (selectedRule?.id ?? null));
    const legacy = rateAdjustments === null;
    const adjustmentType = legacy ? 'PERCENT' : adjustment?.type ?? null;
    const adjustmentValue = legacy ? input.profile.adjustmentPercent : new Decimal(adjustment?.value ?? 0);
    const percentage = adjustmentType === 'PERCENT' ? adjustmentValue : new Decimal(0);
    const saleRate = adjustedProfileRate(rate, adjustmentType, adjustmentValue);
    const adjustedAmount = (legacy || adjustment?.legacyLineRounding
      ? baseAmount.mul(new Decimal(1).add(percentage.div(100)))
      : saleRate.mul(billableQuantity).mul(occurrences))
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (adjustedAmount.gt('9999999999.99')) {
      throw new BadRequestException('The installation line amount exceeds the supported limit.');
    }
    const rateAdjustmentSnapshot = {
      schema: 1,
      source: legacy ? 'LEGACY' : adjustment ? selectedRule ? 'RULE' : 'SERVICE' : 'NONE',
      type: adjustmentType, value: adjustmentValue.toFixed(4),
      providerRate: rate.toFixed(4), saleRate: saleRate.toFixed(4),
      legacyLineRounding: legacy || adjustment?.legacyLineRounding === true,
    } satisfies Prisma.InputJsonObject;

    return {
      serviceId: input.service.id,
      ruleId: selectedRule?.id ?? null,
      measurementId: input.measurementId ?? null,
      origin: input.origin,
      sourceSystemId: input.sourceSystemId ?? null,
      sourceConfigId: input.sourceConfigId ?? null,
      componentIndex: input.componentIndex ?? null,
      componentLabel: input.componentLabel ?? null,
      serviceNameSnapshot: input.service.name,
      billingUnitSnapshot: input.service.billingUnit,
      ruleMetricSnapshot: input.service.ruleMetric,
      timeSnapshot,
      ruleSnapshot: selectedRule
        ? ({
            id: selectedRule.id,
            minValue: selectedRule.minValue?.toString() ?? null,
            minInclusive: selectedRule.minInclusive,
            maxValue: selectedRule.maxValue?.toString() ?? null,
            maxInclusive: selectedRule.maxInclusive,
            rate: selectedRule.rate.toString(),
          } as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      widthIn: widthIn ? new Prisma.Decimal(widthIn.toString()) : null,
      heightIn: heightIn ? new Prisma.Decimal(heightIn.toString()) : null,
      areaSqFt: geometricArea.gt(0)
        ? new Prisma.Decimal(geometricArea.toFixed(4))
        : null,
      panelCount,
      lengthIn: lengthIn ? new Prisma.Decimal(lengthIn.toString()) : null,
      metricValue: metricValue
        ? new Prisma.Decimal(metricValue.toFixed(4))
        : null,
      rate: new Prisma.Decimal(rate.toFixed(4)),
      saleRate: new Prisma.Decimal(saleRate.toFixed(4)),
      rateAdjustmentSnapshot,
      billableQuantity: new Prisma.Decimal(billableQuantity.toFixed(4)),
      occurrences,
      baseAmount: new Prisma.Decimal(baseAmount.toFixed(2)),
      adjustmentPercent: new Prisma.Decimal(
        percentage.toFixed(4),
      ),
      adjustedAmount: new Prisma.Decimal(adjustedAmount.toFixed(2)),
      description: input.description?.trim() || null,
      sortOrder: input.sortOrder ?? 0,
    } satisfies Prisma.InstallationQuoteLineUncheckedCreateWithoutQuoteInput;
  }
}
