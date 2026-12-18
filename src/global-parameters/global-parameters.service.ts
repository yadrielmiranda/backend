import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { isNumberString } from 'class-validator';
import { PrismaService } from '@/prisma/prisma.service';
import { GlobalParameter, GlobalParameterKey, Prisma } from '@prisma/client';
import { UpdateGlobalParameterDto } from './dto/update-global-parameter.dto';
import { DELIVERY_PARAMETER_KEYS } from '@/warehouse-delivery/warehouse-delivery.constants';

const isRate = (key: GlobalParameterKey) =>
  key === GlobalParameterKey.SALES_TAX || key === GlobalParameterKey.CARD_SURCHARGE_PERCENT;

function forEditor(parameter: GlobalParameter): GlobalParameter & { percent?: string } {
  return isRate(parameter.key)
    ? { ...parameter, percent: parameter.value.mul(100).toFixed(2) }
    : parameter;
}

function parameterValue(key: GlobalParameterKey, { value, percent }: UpdateGlobalParameterDto) {
  if (percent !== undefined) {
    if (!isRate(key) || value !== undefined || !isNumberString(percent))
      throw new BadRequestException('Invalid numeric value.');
    // Round the exact input once. Two percentage decimals correspond to four in storage.
    return new Prisma.Decimal(percent).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).div(100);
  }
  if (!isNumberString(value)) throw new BadRequestException('Invalid numeric value.');
  const decimal = new Prisma.Decimal(value);
  return isRate(key) ? decimal.toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP) : decimal;
}

@Injectable()
export class GlobalParametersService {
  constructor(private prisma: PrismaService) {}

  async findAll(includeInternal = false) {
    const parameters = await this.prisma.globalParameter.findMany({
      ...(includeInternal ? {} : {
        where: { key: { not: GlobalParameterKey.MATERIAL_ONLY_UPFRONT_THRESHOLD } },
      }),
      orderBy: { key: 'asc' },
    });
    return includeInternal ? parameters.map(forEditor) : parameters;
  }

  async update(key: GlobalParameterKey, dto: UpdateGlobalParameterDto) {
    if (DELIVERY_PARAMETER_KEYS.includes(key)) {
      throw new BadRequestException('Manage delivery pricing in Settings > Warehouse & Delivery.');
    }
    const exists = await this.prisma.globalParameter.findUnique({
      where: { key },
      select: { key: true },
    });

    if (!exists) {
      throw new NotFoundException(`Parameter with key "${key}" not found.`);
    }

    const dec = parameterValue(key, dto);

    const isMaterialOnlyThreshold =
      key === GlobalParameterKey.MATERIAL_ONLY_UPFRONT_THRESHOLD;
    if (isMaterialOnlyThreshold) {
      if (
        !/^\d+(?:\.\d{1,2})?$/.test(dto.value) ||
        !dec.isFinite() || dec.lt(0) || dec.gt('999999.99') ||
        dec.decimalPlaces() > 2
      ) {
        throw new BadRequestException(
          'Enter a USD amount from 0 to 999,999.99 with at most two decimal places. Zero disables the material-only full payment rule.',
        );
      }
      if (dto.unit !== undefined && dto.unit !== 'USD') {
        throw new BadRequestException('The material-only full payment threshold must use USD.');
      }
    }

    if (
      key === GlobalParameterKey.DELIVERY_BASE_PRICE &&
      dec.lte(0)
    ) {
      throw new BadRequestException(
        'Delivery base price must be greater than zero.',
      );
    }
    if (
      (key === GlobalParameterKey.DELIVERY_INCLUDED_MILES ||
        key === GlobalParameterKey.DELIVERY_ADDITIONAL_MILE_PRICE) &&
      dec.lt(0)
    ) {
      throw new BadRequestException(
        'Delivery miles and additional-mile price cannot be negative.',
      );
    }

    try {
      const saved = await this.prisma.globalParameter.update({
        where: { key },
        data: {
          description: dto.description,
          unit: isMaterialOnlyThreshold ? 'USD' : dto.unit,
          value: dec,
        },
      });
      return forEditor(saved);
    } catch (e: any) {
      if (e?.code === 'P2025') {
        throw new NotFoundException(`Parameter with key "${key}" not found.`);
      }
      throw e;
    }
  }
}
