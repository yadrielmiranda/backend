import { DimensionRuleType, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { CreatePieceDto } from '@/pieces/dto/create-piece.dto';
import { EstimateDimensionValidationService } from '../dimensions/estimate-dimension-validation.service';
import { EstimateMuntinService } from '../muntins/estimate-muntin.service';
import { EstimatePieceCalculatorService } from './estimate-piece-calculator.service';

const sgpGlass = '7/16 Lam [3/16 HS + .090 SGP + 3/16 HS]';
const exactRule = (code: string, width: [string, string], height: [string, string],
  minHeightInclusive: boolean, costoA: string, costoB: string, costoC: string) => ({
  costoA, costoB, costoC,
  range: {
    code, minWidthIn: new Prisma.Decimal(width[0]), maxWidthIn: new Prisma.Decimal(width[1]),
    minHeightIn: new Prisma.Decimal(height[0]), maxHeightIn: new Prisma.Decimal(height[1]),
    minWidthInclusive: false, maxWidthInclusive: true, minHeightInclusive, maxHeightInclusive: true,
  },
});
const sgp = exactRule('E155S-006ED8F80EC9ED6282CEF72D', ['31', '36'], ['48', '60'], false,
  '26.7895638867635807192', '11.52539403213465952563', '281.40023718439178423978');
const pvb = exactRule('E155SHFXPVB_R006', ['30.875', '40'], ['36.125', '80'], true,
  '0', '33.10765273311896951769', '184.61813505123152');

function fixture() {
  const dimensions = new EstimateDimensionValidationService();
  const calculator = new EstimatePieceCalculatorService(dimensions, new EstimateMuntinService());
  const cache = calculator.createCalculationCache();
  const config = { conf: 'SH/FX Equal Lites', requiresWidth: true, requiresHeight: true,
    requiresWindowHeight: true, fixedPanelCount: null, muntinLayout: null,
    requiresHeightLeft: false, requiresHeightRight: false, requiresLegHeight: false, requiresSashHeight: false };
  const sysConf = { isSelectableInEstimate: true, dimensionMode: 'STANDARD',
    activeOptions: [], preparationOptions: [], sillOptions: [], reinforcementOptions: [] };
  const product = { id: 1, name: 'Single Hung Window', kind: 'GLAZED_UNIT', pricingMode: 'AREA_PERIMETER', isActive: true };
  const tx: any = {
    config: { findUnique: jest.fn(async () => config) },
    sysConf: { findUnique: jest.fn(async () => sysConf) },
    sysConfReinforcementOption: { findMany: jest.fn(async () => []) },
    dimensionPolicy: { findFirst: jest.fn(async () => ({
      roundingRule: 'ROUND_UP_TO_NEXT',
      rules: [65, 80].map(heightIn => ({
        ruleType: DimensionRuleType.MAIN, widthIn: 36, heightIn, dpPosPsf: 60, dpNegPsf: -60,
      })),
    })) },
    systemCrystal: { findFirst: jest.fn(async ({ where }) => where.idCrystal === 4 ? { idCrystal: 4 } : null) },
    pricingRangeRule: { findMany: jest.fn(async ({ where }) => [where.idCrystal === 4 ? sgp : pvb]) },
    pricingRule: { findUnique: jest.fn() },
  };
  cache.product.set(1, product);
  cache.sysConf.set('1-1', sysConf);
  cache.config.set(1, config);
  cache.systemFrameColor.set('1-1', {});
  cache.highBottomSettings.set('1-1', { idBrand: 1, allowHighBottom: false });
  cache.brandTint.set('1-1', { tint: { isActive: true }, surchargeEnabled: false });
  cache.brandCoating.set('1-1', { coating: { isActive: true }, surchargeEnabled: false });
  cache.brandPrivacy.set('1-1', { privacy: { isActive: true }, surchargeEnabled: false });
  const piece: CreatePieceDto = {
    mark: 'SH/FX', idProd: 1, idBrand: 1, idSyst: 1, idConf: 1, idFC: 1,
    idCryst: 4, idTint: 1, idCoat: 1, idPrivacy: 1,
    width: '36', height: '70', windowHeight: '50', qty: 1,
  };
  const calculate = (changes: Partial<CreatePieceDto> = {}) =>
    calculator.calculatePieceMetrics({ ...piece, ...changes }, new Decimal(0), tx, cache);
  return { calculate, dimensions, tx, cache, config, product, piece };
}

describe('Serie 155 SH/FX Equal Lites base price', () => {
  it('prices the SGP range at 36 × 50 and keeps 36 × 70 for physical dimensions and policies', async () => {
    const f = fixture();
    await expect(f.dimensions.computeGoverningDimsFromConfig(f.piece, f.tx)).resolves.toEqual({ widthIn: 36, heightIn: 70 });
    const result = await f.calculate();
    expect(result.rate.toFixed(2)).toBe('781.47');
    expect(result).toMatchObject({ width: '36', height: '70', windowHeight: '50' });
    expect(result.dpPosPsf.toString()).toBe('60');
    expect((await f.calculate({ height: '75' })).rate.toFixed(2)).toBe('781.47');
    expect(f.tx.systemCrystal.findFirst).toHaveBeenCalledTimes(1);
    expect(f.tx.systemCrystal.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        idSystem: 1, idCrystal: 4, system: { name: 'Serie 155', idBrand: 1, idProduct: 1,
          brandProduct: { brand: { name: 'Eco Windows Systems' } } },
        crystal: { glass: { in: [sgpGlass, sgpGlass.replace('.090', '0.090')] } },
      },
    }));
    expect(f.tx.pricingRule.findUnique).not.toHaveBeenCalled();
  });

  it('retains full-opening PVB pricing when switching crystals in the same estimate', async () => {
    const f = fixture();
    await f.calculate();
    const result = await f.calculate({ idCryst: 2 });
    expect(result.rate.toFixed(2)).toBe('769.52');
    expect((await f.calculate({ idCryst: 2, windowHeight: '40' })).rate.toFixed(2)).toBe('769.52');
    expect(f.tx.systemCrystal.findFirst).toHaveBeenCalledTimes(2);
  });

  it('preserves the source inclusivity on Window Height and never falls back to a general rate in gaps', async () => {
    const f = fixture();
    await expect(f.calculate({ windowHeight: '48' })).rejects.toThrow('W=36" and H=48"');
    await expect(f.calculate({ windowHeight: '48.125' })).resolves.toBeDefined();
    await expect(f.calculate({ height: '72', windowHeight: '60' })).resolves.toBeDefined();
    expect(f.tx.pricingRule.findUnique).not.toHaveBeenCalled();
  });

  it('charges physical glass options on the whole opening', async () => {
    const f = fixture();
    Object.assign(f.cache.brandTint.get('1-1'), { surchargeEnabled: true, costoA: '1', costoB: '0', costoC: '0' });
    expect((await f.calculate()).rate.toFixed(2)).toBe('798.97'); // 781.47 + 36 × 70 / 144.
  });

  it.each([4, 2])('rejects an oversized opening and an undersized fixed section for crystal %i', async idCryst => {
    const f = fixture();
    await expect(f.calculate({ idCryst, height: '81' })).rejects.toThrow('dimensions are not allowed');
    await expect(f.calculate({ idCryst, height: '61' })).rejects.toThrow('FIX Height');
    await expect(f.calculate({ idCryst, windowHeight: null })).rejects.toThrow('windowHeight');
    expect(f.tx.pricingRangeRule.findMany).not.toHaveBeenCalled();
  });

  it.each(['product', 'configuration', 'catalog'])('keeps opening-height pricing outside the target %s', async field => {
    const f = fixture();
    if (field === 'product') f.product.name = 'Double Hung Window';
    if (field === 'configuration') f.config.conf = 'SH/FX Unequal Lites';
    if (field === 'catalog') f.tx.systemCrystal.findFirst.mockResolvedValue(null);
    await expect(f.calculate()).rejects.toThrow('W=36" and H=70"');
    expect(f.tx.systemCrystal.findFirst).toHaveBeenCalledTimes(field === 'catalog' ? 1 : 0);
  });
});
