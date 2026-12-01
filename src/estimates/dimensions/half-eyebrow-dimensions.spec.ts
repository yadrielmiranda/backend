import Decimal from 'decimal.js';
import { DiagramFamily, DimensionMode, DimensionRuleType } from '@prisma/client';
import { CreatePieceDto } from '@/pieces/dto/create-piece.dto';
import { EstimatesController } from '../estimates.controller';
import { EstimatesService } from '../estimates.service';
import { EstimatePieceCalculatorService } from '../calculation/estimate-piece-calculator.service';
import { EstimateMuntinService } from '../muntins/estimate-muntin.service';
import { EstimateDimensionValidationService } from './estimate-dimension-validation.service';

const left = 'Half Eyebrow (Left)';
const right = 'Half Eyebrow (Right)';
const leftError = 'For Half Eyebrow (Left), Height Left must be less than Height Right.';
const rightError = 'For Half Eyebrow (Right), Height Right must be less than Height Left.';

function fixture(conf: string, heightLeft: string, heightRight: string,
  family: DiagramFamily = DiagramFamily.FIXED_SHAPE, shape?: string) {
  const dimensions = new EstimateDimensionValidationService();
  const calculator = new EstimatePieceCalculatorService(dimensions, new EstimateMuntinService());
  const config = {
    conf, prod: { diagramFamily: family },
    diagramSpec: shape ? { renderer: 'FIXED_WINDOW_SHAPE', shape } : null,
    requiresWidth: true, requiresHeight: false, requiresHeightLeft: true, requiresHeightRight: true,
    requiresLegHeight: false, requiresSashHeight: false, requiresWindowHeight: false,
    fixedPanelCount: null, muntinLayout: null,
  };
  const sysConf = { isSelectableInEstimate: true, dimensionMode: DimensionMode.STANDARD,
    activeOptions: [], preparationOptions: [], sillOptions: [], reinforcementOptions: [] };
  const tx: any = {
    config: { findUnique: jest.fn(async () => config) },
    sysConf: { findUnique: jest.fn(async () => sysConf) },
    sysConfReinforcementOption: { findMany: jest.fn(async () => []) },
    dimensionPolicy: { findFirst: jest.fn(async () => ({
      roundingRule: 'ROUND_UP_TO_NEXT',
      rules: [8, 30].map(heightIn => ({ ruleType: DimensionRuleType.MAIN, widthIn: 70, heightIn,
        dpPosPsf: 70, dpNegPsf: -70 })),
    })) },
    pricingRangeRule: { findMany: jest.fn(async () => []) },
    pricingRule: { findUnique: jest.fn(async () => ({ costoA: '7', costoB: '3', costoC: '5' })) },
  };
  const cache = calculator.createCalculationCache();
  cache.product.set(1, { id: 1, isActive: true, diagramFamily: family, kind: 'GLAZED_UNIT', pricingMode: 'AREA_PERIMETER' });
  cache.config.set(8, config);
  cache.sysConf.set('1-8', sysConf);
  cache.systemFrameColor.set('1-1', {});
  cache.highBottomSettings.set('1-1', { idBrand: 1, allowHighBottom: false });
  for (const [map, field] of [
    [cache.brandTint, 'tint'], [cache.brandCoating, 'coating'], [cache.brandPrivacy, 'privacy'],
  ] as const) map.set('1-1', { [field]: { isActive: true }, surchargeEnabled: false });
  const piece: CreatePieceDto = {
    idProd: 1, idBrand: 1, idSyst: 1, idConf: 8, idFC: 1, idCryst: 1, idTint: 1, idCoat: 1, idPrivacy: 1,
    width: '70', heightLeft, heightRight, qty: 1, mark: 'E1',
  };
  const calculate = (purpose: 'piece' | 'agreed-price-baseline' = 'piece') =>
    calculator.calculatePieceMetrics(piece, new Decimal(0), tx, cache, purpose);
  const precheck = () => dimensions.validateAgainstDimensionPolicy(piece, tx);
  return { calculate, precheck, tx, dimensions, config, piece };
}

function previewController(dimensions: EstimateDimensionValidationService, tx: unknown) {
  const estimates = Object.assign(Object.create(EstimatesService.prototype), {
    dimensionValidationService: dimensions,
    prisma: { $transaction: (query: (db: unknown) => unknown) => query(tx) },
  });
  return new EstimatesController(estimates, null, null, null);
}

describe('exterior half-eyebrow height order', () => {
  it.each([
    [left, '12', '25'], [right, '25', '12'],
    [left, '20', '20.125'], [right, '20.125', '20'],
    ['Trapezoid (Left)', '25', '12'],
  ])('rates and calculates %s with left %s and right %s', async (conf, hLeft, hRight) => {
    const f = fixture(conf, hLeft, hRight);
    await expect(f.precheck()).resolves.toMatchObject({ ok: true });
    await expect(f.calculate()).resolves.toMatchObject({ heightLeft: hLeft, heightRight: hRight });
  });

  it.each([
    [left, '25', '12', leftError], [left, '12', '12', leftError],
    [right, '12', '25', rightError], [right, '12', '12', rightError],
    ['FX70HEBL', '25', '12', leftError], ['Left Half Eyebrow', '25', '12', leftError],
  ])('rejects %s with left %s and right %s before pricing', async (conf, hLeft, hRight, message) => {
    const f = fixture(conf, hLeft, hRight);
    await expect(f.precheck()).rejects.toThrow(message);
    await expect(f.calculate()).rejects.toThrow(message);
    expect(f.tx.pricingRangeRule.findMany).not.toHaveBeenCalled();
    expect(f.tx.pricingRule.findUnique).not.toHaveBeenCalled();
  });

  it('uses the explicit diagram side when the catalog label differs', async () => {
    const f = fixture(left, '12', '25', DiagramFamily.FIXED_SHAPE, 'HALF_EYEBROW_RIGHT');
    await expect(f.precheck()).rejects.toThrow(rightError);
    await expect(f.calculate()).rejects.toThrow(rightError);
  });

  it('keeps other families with the same configuration label independent', async () => {
    const f = fixture(left, '25', '12', DiagramFamily.CASEMENT);
    await expect(f.precheck()).resolves.toMatchObject({ ok: true });
    await expect(f.calculate()).resolves.toMatchObject({ heightLeft: '25', heightRight: '12' });
  });

  it('can reprice a historical reversed input exclusively as an agreed-price baseline', async () => {
    const f = fixture(left, '25', '12');
    await expect(f.calculate('agreed-price-baseline')).resolves.toMatchObject({ heightLeft: '25', heightRight: '12' });
    await expect(f.calculate()).rejects.toThrow(leftError);
  });

  it.each([
    [left, 12, 24], [right, 24, 12],
  ] as const)('previews %s with only its lateral heights, including older request payloads', async (conf, heightLeft, heightRight) => {
    const f = fixture(conf, String(heightLeft), String(heightRight));
    const controller = previewController(f.dimensions, f.tx);
    const body = { idSyst: 1, idConf: 8, idCryst: 1, width: 70, heightLeft, heightRight };
    for (const height of [{}, { height: 0 }, { height: 99 }]) {
      await expect(controller.previewDimension({ ...body, ...height })).resolves.toMatchObject({ ok: true });
      await expect(f.dimensions.computeGoverningDimsFromConfig({ ...body, ...height }, f.tx))
        .resolves.toEqual({ widthIn: 70, heightIn: 24 });
    }
    f.piece.height = '0';
    await expect(f.calculate()).resolves.toMatchObject({ heightLeft: String(heightLeft), heightRight: String(heightRight) });
  });

  it('returns a bad request when a configuration really needs overall height', async () => {
    const f = fixture('Picture Window', '12', '24');
    f.config.requiresHeight = true;
    const controller = previewController(f.dimensions, f.tx);
    const body = { idSyst: 1, idConf: 8, idCryst: 1, width: 70, heightLeft: 12, heightRight: 24 };
    for (const height of [{}, { height: 0 }, { height: 0.5 }]) {
      await expect(controller.previewDimension({ ...body, ...height })).rejects.toMatchObject({ status: 400 });
    }
    await expect(controller.previewDimension({ ...body, height: 24 })).resolves.toMatchObject({ ok: true });
  });
});
