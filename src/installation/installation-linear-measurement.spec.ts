import { Prisma, ProductKind } from '@prisma/client';
import { InstallationPricingService } from './installation-pricing.service';
import { InstallationWorkflowController } from './installation-workflow.controller';
import { InstallationWorkflowService } from './installation-workflow.service';

const decimal = (value: number | null) => value == null ? null : new Prisma.Decimal(value);

// Exercise Recalculate quote, component resolution and tariff selection with an
// in-memory catalog. The two width bands expose stale dimensions in the price.
function fixture(width: number | null, length: number | null, options: {
  action?: 'REPLACE' | 'ADD';
  kind?: ProductKind;
  unitIndex?: number;
} = {}) {
  const { action, kind = 'LINEAR_MATERIAL', unitIndex = 1 } = options;
  const quote = { id: 8, status: 'DRAFT', profileId: null, profileNameSnapshot: 'Base',
    profileAdjustmentPercent: decimal(0), profileMinimumSnapshot: decimal(0) };
  const service = {
    id: 1, name: 'Clipped Aluminum Tube Mullion', billingUnit: 'UNIT', ruleMetric: 'WIDTH',
    isActive: true, baseRate: decimal(0), rules: [
      { id: 11, isActive: true, maxValue: decimal(100), maxInclusive: false, rate: decimal(60) },
      { id: 12, isActive: true, minValue: decimal(100), minInclusive: true, rate: decimal(90) },
    ],
  };
  const original = { id: 3, mark: 'F1', idSyst: 1, idConf: 2, prod: { kind } };
  const piece = action === 'ADD' ? null : action === 'REPLACE'
    ? { ...original, mark: 'Old', idSyst: 9, idConf: 10, prod: { kind: 'GLAZED_UNIT' } } : original;
  const measurement = { id: 4, pieceId: piece?.id ?? null, piece, unitIndex, label: 'Unit',
    widthIn: decimal(width), heightIn: null, lengthIn: decimal(length) };
  const revision = action ? { items: [{ measurementId: measurement.id, action,
    proposedPieceInput: { idSyst: 1, idConf: 2, mark: 'F1', width: length?.toString() } }] } : null;
  const lines: Prisma.InstallationQuoteLineCreateManyInput[] = [];
  const tx = {
    installationQuote: { findUnique: async () => quote, update: jest.fn() },
    installationJob: { update: jest.fn() },
    installationMeasurement: { findMany: async () => [measurement] },
    estimateRevision: { findUnique: async () => revision },
    sysConf: { findUnique: async ({ where }) => {
      expect(where.idSystem_idConfig).toEqual({ idSystem: 1, idConfig: 2 });
      return { config: { conf: 'Standard', prod: { kind } }, dimensionMode: 'STANDARD',
        pricingComponents: [], installationServices: [{ service }] };
    } },
    installationQuoteLine: {
      findMany: async () => [], deleteMany: jest.fn(), createMany: async ({ data }) => lines.push(...data),
    },
  };
  const workflow = new InstallationWorkflowService(
    {} as never, new InstallationPricingService({} as never), {} as never,
    {} as never, {} as never, {} as never,
  );
  Object.assign(workflow, {
    findJob: async () => ({ id: 7, status: 'QUOTE_DRAFT' }),
    withAgreementJobTransaction: async (_id, run) => run(tx),
    ensureDraftQuote: async () => quote,
    recalculateQuoteTotals: jest.fn(),
  });
  const controller = new InstallationWorkflowController(workflow);
  const rebuild = () => controller.rebuild(7, { user: { id: 1, role: { name: 'admin' } } } as never);
  return { rebuild, lines, measurement, service };
}

describe('Linear measurements in automatic installation services', () => {
  it.each([
    { scenario: 'replacement with only length', action: 'REPLACE' as const, width: null, length: 100 },
    { scenario: 'added piece with stale width', action: 'ADD' as const, width: 96, length: 100 },
    { scenario: 'remeasured original with stale width', action: undefined, width: 96, length: 100 },
    { scenario: 'older measurement with only width', action: undefined, width: 100, length: null },
  ])('selects the correct width band for $scenario', async ({ action, width, length }) => {
    const f = fixture(width, length, { action });
    await f.rebuild();
    expect(f.lines).toHaveLength(1);
    const line = f.lines[0];
    expect(line).toMatchObject({ origin: 'AUTO', measurementId: 4, ruleId: 12, heightIn: null });
    expect(Number(line.widthIn)).toBe(100);
    expect(Number(line.lengthIn)).toBe(100);
    expect(Number(line.metricValue)).toBe(100);
    expect(Number(line.adjustedAmount)).toBe(90);
    expect(f.measurement.widthIn).toEqual(decimal(width));
    expect(f.measurement.lengthIn).toEqual(decimal(length));
  });

  it.each(['WIDTH', 'LENGTH'])('uses inches for %s tariffs and bills the same measurement in linear feet', async ruleMetric => {
    const f = fixture(96, 102, { action: 'REPLACE' });
    Object.assign(f.service, { billingUnit: 'LINEAR_FOOT', ruleMetric });
    await f.rebuild();
    expect(f.lines).toHaveLength(1);
    const line = f.lines[0];
    expect(line.ruleId).toBe(12);
    expect(Number(line.metricValue)).toBe(102);
    expect(Number(line.billableQuantity)).toBe(8.5);
    expect(Number(line.adjustedAmount)).toBe(765);
  });

  it('does not replace the width of a glazed unit with a different length', async () => {
    const f = fixture(96, 100, { kind: 'GLAZED_UNIT' });
    await f.rebuild();
    expect(f.lines[0].ruleId).toBe(11);
    expect(Number(f.lines[0].metricValue)).toBe(96);
  });

  it.each([
    { kind: ProductKind.LINEAR_MATERIAL, length: null, unitIndex: 1 },
    { kind: ProductKind.GLAZED_UNIT, length: 100, unitIndex: 2 },
  ])('identifies the piece and physical unit when $kind has no valid width', async ({ kind, length, unitIndex }) => {
    const f = fixture(null, length, { kind, unitIndex });
    const result = f.rebuild();
    await expect(result).rejects.toThrow('Width for service "Clipped Aluminum Tube Mullion" must be greater than zero.');
    await expect(result).rejects.toThrow(/piece "F1"/i);
    await expect(result).rejects.toThrow(new RegExp('unit ' + unitIndex, 'i'));
    expect(f.lines).toHaveLength(0);
  });
});
