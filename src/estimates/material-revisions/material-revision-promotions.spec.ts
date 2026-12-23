import Decimal from 'decimal.js';
import { applyNetworkPricing, type NetworkSnapshot } from '@/dealer-network/dealer-network';
import { orderMaterialAmounts } from '@/orders/order-material-amounts';
import { scheduleAmounts } from '@/payment-plans/payment-schedule';
import { applyPromotion, savedPromotions, type PromotionTerms } from '@/promotions/promotion-pricing';
import { EstimatePieceCalculatorService, type CalculatedPieceCombined } from '../calculation/estimate-piece-calculator.service';
import { buildPublicEstimateData } from '../public-share/public-estimate-data';
import { preserveAgreedPiecePrices as revise } from './material-revision-snapshot';

const offer: PromotionTerms = {
  id: 1, version: 1, name: '20% off', percent: '20', brandId: 1, productId: 1, systemId: 1,
  startsAt: '2019-01-01', endsAt: '2020-01-01',
};
const network = { nodes: [{}, { markup: '.10' }, { markup: '.15' }], billingIndex: 1 } as NetworkSnapshot;
const calculator = new EstimatePieceCalculatorService(null!, null!);
const totals = (...pieces: CalculatedPieceCombined[]) =>
  calculator.calculateEstimateTotals(pieces, new Decimal('.07'), new Decimal('.07'));

function piece(base: number, system = 1, promotion = offer, qty = 1, chain?: NetworkSnapshot) {
  const price = new Decimal(base), rate = price.div(2).toDecimalPlaces(2);
  const customerPrice = price.mul('1.25').toDecimalPlaces(2);
  const locked = savedPromotions({ promotionLockedAt: '2019-06-01', promotionContext: [promotion] });
  const result = applyPromotion({
    idSyst: system, idProd: 1, idBrand: 1, qty, price, rate, customerPrice,
    subtotal: price.mul(qty), customerSubtotal: customerPrice.mul(qty), dealerMarkupDecimal: new Decimal('.25'),
    netProfit: price.sub(rate), netProfitD: customerPrice.sub(price).mul(qty),
  }, locked);
  return applyNetworkPricing(result, chain) as CalculatedPieceCombined;
}

describe('Promotions on revised material', () => {
  it('keeps agreed prices, tax, margins and the separate manual discount when replacing a promoted piece', () => {
    const row = revise(piece(100), piece(150), piece(180, 2));
    const estimate = totals(row);
    expect(row.promotionSnapshot).toBeNull();
    expect(estimate.netProfit.toFixed(2)).toBe('75.00');
    expect(estimate.netProfitD.toFixed(2)).toBe('35.00');
    expect(orderMaterialAmounts({ saleSubtotal: estimate.priceT, estimate }, null)).toMatchObject({
      beforePromotion: '140.00', promotionDiscount: '0.00', subtotal: '140.00', taxAmount: '9.80', total: '149.80',
    });
    expect(scheduleAmounts({ ...estimate, dealerModeSnapshot: 'INTERNAL' }).material).toBe('187.25');
    expect(scheduleAmounts({ ...estimate, dealerModeSnapshot: 'EXTERNAL', manualDiscount: {
      scope: 'MATERIAL', type: 'PERCENTAGE', value: '10', materialDiscountBasis: 'BEFORE_TAX',
    } }).material).toBe('134.82');
  });

  it('keeps only genuine savings in a mixed estimate and preserves public pricing visibility', () => {
    const rows = [revise(piece(100), piece(80), piece(180, 2, offer, 3)), piece(100)];
    const estimate = totals(...rows);
    expect(rows[0].subtotal.toFixed(2)).toBe('588.00');
    expect(estimate.discountAmount.toFixed(2)).toBe('20.00');
    const share = (mode: string) => buildPublicEstimateData({ ...estimate, dealerModeSnapshot: mode }, null, rows, 'detailed');
    const internal = share('INTERNAL'), external = share('EXTERNAL');
    expect(internal.customerDiscountAmount.toFixed(2)).toBe('25.00');
    expect(internal.pieces[0].regularCustomerPrice).toBeUndefined();
    expect(internal.pieces[1].regularCustomerPrice.toFixed(2)).toBe('125.00');
    expect(external.customerDiscountAmount).toBeUndefined();
    expect(external.originalCustomerPriceT).toBeUndefined();
    for (const item of external.pieces) {
      expect(item.regularCustomerPrice).toBeUndefined();
      expect(item).not.toHaveProperty('price');
      expect(item).not.toHaveProperty('dealerMarkup');
    }
  });

  it('tracks the agreed price at each level when a locked dealer adjustment stops applying or remains valid', () => {
    const terms = { ...offer, automaticDealerAdjustment: true, systemId: null, excludedSystemIds: [2],
      dealerPriceBasis: { regularPrice: '100', promotionalPrice: '80' } };
    const priced = (base: number, system = 1) => piece(base, system, terms, 1, network);
    const original = priced(100), before = priced(150);
    const excluded = revise(original, before, priced(180, 2));
    expect(excluded.networkPricing!.prices).toEqual(['140.00', '154.00', '177.10', '221.38']);
    expect(excluded.networkPricing!.regularPrices).toEqual(excluded.networkPricing!.prices);
    const retained = revise(original, before, priced(180));
    expect(retained.promotionSnapshot).toEqual(terms);
    expect(retained.networkPricing!.prices).toEqual(['104.00', '114.40', '131.56', '164.45']);
    expect(retained.networkPricing!.regularPrices).toEqual(['130.00', '143.00', '164.45', '205.57']);
    expect(retained.regularPrice!.toFixed(2)).toBe('164.45');
    expect(retained.regularCustomerPrice!.toFixed(2)).toBe('205.57');
  });

  it('uses agreed cent deltas without reapplying the percentage, including a fully discounted item', () => {
    const priced = (base: number) => piece(base, 1, { ...offer, percent: '10' });
    const row = revise(priced(100.05), priced(120.06), priced(150.05));
    expect(row.price.toFixed(2)).toBe('117.05');
    expect(row.regularPrice!.toFixed(2)).toBe('130.04');
    const free = (base: number) => piece(base, 1, { ...offer, percent: '100' });
    const estimate = totals(revise(free(100), free(150), free(180)));
    expect(estimate.discountAmount.toFixed(2)).toBe('130.00');
    expect(estimate.totalPayable.toFixed(2)).toBe('0.00');
  });

  it('handles missing legacy references without hiding a negative network sale price', () => {
    const priced = (base: number, system = 1) => piece(base, system, offer, 1, network);
    const original = priced(100), before = priced(150);
    const legacy = { ...original, regularPrice: '0.00', regularCustomerPrice: null,
      networkPricing: { ...original.networkPricing, regularPrices: undefined } };
    for (const system of [1, 2]) {
      const row = revise(legacy, before, priced(60, system));
      expect(row.price.gt(0)).toBe(true);
      expect(row.regularPrice!.eq(row.price)).toBe(true);
      expect(row.regularCustomerPrice!.eq(row.customerPrice)).toBe(true);
      expect(row.networkPricing!.regularPrices).toEqual(row.networkPricing!.prices);
    }
    legacy.networkPricing.prices![0] = '1.00';
    expect(() => revise(legacy, before, priced(60, 2))).toThrow(/negative network price/);
  });
});
