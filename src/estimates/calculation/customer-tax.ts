import { BadRequestException } from '@nestjs/common';
import Decimal from 'decimal.js';

// Match the precision of Estimate.customerTaxRate before comparing or pricing.
// A legacy client can send 0.07139999999999999 for 7.14%.
export function storedCustomerTaxRate(rate: Decimal) {
  return rate.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
}

export function customerTaxInput(input: { customerTaxPercent?: string; customerTaxRate?: number }) {
  const { customerTaxPercent: percent, customerTaxRate: fraction } = input;
  if (percent !== undefined) {
    if (fraction !== undefined || typeof percent !== 'string' ||
        !/^(?:\d{1,8}(?:\.\d+)?|\.\d+)$/.test(percent)) {
      throw new BadRequestException('Invalid customer tax percentage.');
    }
    const rate = new Decimal(percent).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).div(100);
    if (rate.gte(1_000_000)) throw new BadRequestException('Invalid customer tax percentage.');
    return rate;
  }
  if (fraction === undefined) return undefined;
  if (!Number.isFinite(fraction)) throw new BadRequestException('Invalid customer tax percentage.');
  return storedCustomerTaxRate(new Decimal(fraction));
}
