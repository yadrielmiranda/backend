import 'reflect-metadata';
import { BillableHeightMode, Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { PricingRangesService } from './pricing-ranges.service';
import { UpsertPricingRangeRuleDto } from './dto/upsert-pricing-range-rule.dto';

const actor = { id: 1, role: { name: 'admin' } } as AuthUser;
const decimal = (value: string) => new Prisma.Decimal(value);
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
const coefficients = {
  costoA: '15.58442603781169187893',
  costoB: '76.53338374177642597778',
  costoC: '0.00000000000045474736',
};
const dates = {
  createdAt: new Date('2026-12-07T20:00:00.000Z'),
  updatedAt: new Date('2026-12-07T20:05:00.000Z'),
};

// Delegate-only fixture: exercises the actual service paths without opening a
// database or bootstrapping Nest, background jobs, email or SMS.
function fixture(values = coefficients) {
  const crystal = (id: number) => ({ id, glass: 'Fixture crystal', isActive: true });
  let stored: any = {
    id: 20, idSystem: 7, idConfig: 11, code: 'N775_DECIMAL_RESPONSE',
    minWidthIn: decimal('218.25'), maxWidthIn: decimal('238.75'),
    minHeightIn: decimal('114.875'), maxHeightIn: decimal('120'),
    minWidthInclusive: false, maxWidthInclusive: true,
    minHeightInclusive: false, maxHeightInclusive: true,
    sortOrder: 44, isActive: true, ...dates,
    rules: [{ id: 30, rangeId: 20, idCrystal: 4, ...dates, crystal: crystal(4),
      costoA: decimal(values.costoA), costoB: decimal(values.costoB), costoC: decimal(values.costoC) }],
  };
  const tx = {
    system: { findUnique: jest.fn(async () => ({ id: 7,
      brandProduct: { product: { kind: 'GLAZED_UNIT', pricingMode: 'AREA_PERIMETER' } },
    })) },
    sysConf: { findUnique: jest.fn(async () => ({ pricingComponents: [],
      billableHeightMode: BillableHeightMode.ACTUAL_HEIGHT, billableHeightFixedIn: null })) },
    systemCrystal: { findUnique: jest.fn(async () => ({ crystal: { isActive: true } })) },
    pricingRule: { findFirst: jest.fn(async () => null) },
    pricingRange: {
      findUnique: jest.fn(async () => stored),
      findMany: jest.fn(async ({ where }: any) => where?.id?.not ? [] : [stored]),
      create: jest.fn(async ({ data }: any) => {
        stored = { id: 20, ...data, ...dates, rules: [] };
        return stored;
      }),
      update: jest.fn(async ({ data }: any) => {
        stored = { ...stored, ...data };
        return stored;
      }),
    },
    pricingRangeRule: {
      findUnique: jest.fn(async ({ where }: any) => stored.rules.find((rule: any) =>
        where.id !== undefined ? rule.id === where.id : rule.idCrystal === where.rangeId_idCrystal.idCrystal) ?? null),
      deleteMany: jest.fn(async ({ where }: any) => {
        const before = stored.rules.length;
        stored = { ...stored, rules: stored.rules.filter((rule: any) => where.idCrystal.notIn.includes(rule.idCrystal)) };
        return { count: before - stored.rules.length };
      }),
      upsert: jest.fn(async ({ create, update }: any) => {
        const existing = stored.rules.find((rule: any) => rule.idCrystal === create.idCrystal);
        const saved = existing ? { ...existing, ...update }
          : { id: 30 + stored.rules.length, ...create, ...dates, crystal: crystal(create.idCrystal) };
        stored = { ...stored, rules: existing
          ? stored.rules.map((rule: any) => rule.id === existing.id ? saved : rule)
          : [...stored.rules, saved] };
        return saved;
      }),
    },
  };
  const prisma = { ...tx, $transaction: jest.fn(async (work: any) => work(tx)) };
  const logs = { log: jest.fn(async () => undefined) };
  return { service: new PricingRangesService(prisma as any, logs as any), tx, logs, raw: () => stored };
}

function editableRule(response: any, expected = coefficients) {
  const serialized = json(response);
  const body = { idCrystal: serialized.idCrystal,
    costoA: serialized.costoA, costoB: serialized.costoB, costoC: serialized.costoC };
  expect(body).toEqual({ idCrystal: response.idCrystal, ...expected });
  for (const key of ['costoA', 'costoB', 'costoC'] as const) {
    expect(typeof body[key]).toBe('string');
    expect(body[key]).not.toMatch(/[eE]/);
  }
  const dto = plainToInstance(UpsertPricingRangeRuleDto, body);
  expect(validateSync(dto)).toEqual([]);
  return dto;
}

describe('Pricing range decimal API responses', () => {
  it('renders the imported tiny C as all twenty decimal places without mutating raw Prisma records', async () => {
    const f = fixture(), raw = f.raw(), before = json(raw);
    expect(before.rules[0].costoC).toBe('4.5474736e-13');
    const response = await f.service.findOne(20);
    editableRule(response.rules[0]);
    expect(json(raw)).toEqual(before);
    expect(raw.rules[0].costoC).toBeInstanceOf(Prisma.Decimal);
    expect(response).not.toBe(raw);
    expect(response.rules[0]).not.toBe(raw.rules[0]);
    expect(json(response)).toMatchObject({ id: 20, code: raw.code, sortOrder: 44,
      createdAt: dates.createdAt.toISOString(), updatedAt: dates.updatedAt.toISOString(),
      minWidthIn: '218.25', minHeightIn: '114.875',
      rules: [{ id: 30, rangeId: 20, idCrystal: 4, crystal: raw.rules[0].crystal,
        createdAt: dates.createdAt.toISOString(), updatedAt: dates.updatedAt.toISOString() }] });
    expect(f.tx.pricingRange.update).not.toHaveBeenCalled();
    expect(f.tx.pricingRangeRule.upsert).not.toHaveBeenCalled();
  });

  it.each([
    '0.00000000000000000001',
    '-0.00000000000000000001',
    '999999999999999999.99999999999999999999',
    '-999999999999999999.99999999999999999999',
  ])('keeps exact signed coefficients in list/detail responses for C=%s', async costoC => {
    const values = { costoA: '0.00000000000000000001', costoB: '-0.00000000000000000001', costoC };
    const f = fixture(values), raw = json(f.raw());
    editableRule((await f.service.findAll())[0].rules[0], values);
    editableRule((await f.service.findOne(20)).rules[0], values);
    expect(json(f.raw())).toEqual(raw);
  });

  it('can edit another field and resend the displayed coefficients without scientific-format errors or rounding', async () => {
    const f = fixture();
    const loaded = json(await f.service.findOne(20));
    const rule = editableRule(loaded.rules[0]);
    const response = await f.service.update(20, { sortOrder: 45, rules: [rule] }, actor);
    editableRule(response.rules[0]);
    expect(response.sortOrder).toBe(45);
    for (const key of ['costoA', 'costoB', 'costoC'] as const) {
      expect(f.raw().rules[0][key]).toBeInstanceOf(Prisma.Decimal);
      expect(f.raw().rules[0][key].toFixed()).toBe(coefficients[key]);
    }
    editableRule((await f.service.findOne(20)).rules[0]);
    expect(f.logs.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'UPDATE' }));
  });

  it('keeps internal decimals usable when an update omits the crystal rules', async () => {
    const f = fixture(), originalRule = f.raw().rules[0];
    const response = await f.service.update(20, { sortOrder: 45 }, actor);
    editableRule(response.rules[0]);
    expect(f.raw().rules[0]).toBe(originalRule);
    expect(f.tx.pricingRangeRule.upsert).not.toHaveBeenCalled();
  });

  it('returns plain exact decimals immediately after creating a range', async () => {
    const f = fixture();
    const response = await f.service.create({ idSystem: 7, idConfig: 11, code: 'NEW_DECIMALS',
      minWidthIn: '218.25', maxWidthIn: '238.75', minHeightIn: '114.875', maxHeightIn: '120',
      rules: [{ idCrystal: 4, ...coefficients }] }, actor);
    editableRule(response.rules[0]);
    expect(f.raw().rules[0].costoC).toBeInstanceOf(Prisma.Decimal);
    expect(f.logs.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'CREATE' }));
  });

  it.each([4, 5])('returns editable exact values after upserting crystal %s', async idCrystal => {
    const f = fixture();
    const response = await f.service.upsertRule(20, { idCrystal, ...coefficients }, actor);
    editableRule(response);
    expect(response).toMatchObject({ rangeId: 20, idCrystal });
    expect(json(response)).toMatchObject({ createdAt: dates.createdAt.toISOString(), crystal: { id: idCrystal } });
    expect(f.raw().rules.find((rule: any) => rule.idCrystal === idCrystal).costoC).toBeInstanceOf(Prisma.Decimal);
  });
});
