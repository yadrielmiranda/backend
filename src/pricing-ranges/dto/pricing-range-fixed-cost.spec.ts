import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpsertPricingRangeRuleDto } from './upsert-pricing-range-rule.dto';
import { CreatePricingRangeDto } from './create-pricing-range.dto';
import { UpdatePricingRangeDto } from './update-pricing-range.dto';

const sourceFixedCosts = [
  '11709.52',
  '11969.62',
  '20718.16000000000167347026',
  '18094.86872392248369578738',
];

const rule = (values: object = {}) => plainToInstance(UpsertPricingRangeRuleDto, {
  idCrystal: 1,
  costoA: '1.12345678901234567890',
  costoB: '2',
  costoC: '3',
  ...values,
});

describe('Pricing range fixed-cost precision', () => {
  it.each(sourceFixedCosts)('accepts and preserves the exact Excel fixed cost %s', costoC => {
    const dto = rule({ costoC });
    expect(validateSync(dto)).toEqual([]);
    expect(dto.costoC).toBe(costoC);
  });

  it.each(['999999999999999999.99999999999999999999', '-999999999999999999.99999999999999999999'])
    ('accepts the full signed Decimal(38,20) capacity %s', costoC => {
      expect(validateSync(rule({ costoC }))).toEqual([]);
    });

  it.each(['1000000000000000000', '-1000000000000000000', '1.123456789012345678901', '1e4'])
    ('rejects fixed cost outside the accepted exact-decimal format %s', costoC => {
      expect(validateSync(rule({ costoC })).map(error => error.property)).toContain('costoC');
    });

  it.each(['costoA', 'costoB'] as const)('keeps %s limited to four whole digits and twenty decimal places', field => {
    expect(validateSync(rule({ [field]: '9999.99999999999999999999' }))).toEqual([]);
    for (const invalid of ['10000', '-10000', '1.123456789012345678901']) {
      expect(validateSync(rule({ [field]: invalid })).map(error => error.property)).toContain(field);
    }
  });

  it.each([
    ['create', (rules: object[]) => plainToInstance(CreatePricingRangeDto, { idSystem:1, idConfig:1, code:'RANGE_01', rules })],
    ['update', (rules: object[]) => plainToInstance(UpdatePricingRangeDto, { rules })],
  ] as const)('preserves the values in nested %s requests', (_name, makeDto) => {
    for (const costoC of sourceFixedCosts) {
      const dto = makeDto([rule({ costoC })]);
      expect(validateSync(dto)).toEqual([]);
      expect(dto.rules?.[0].costoC).toBe(costoC);
    }
  });
});
