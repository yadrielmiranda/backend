import type { AuthUser } from '@/auth/types/auth-user.type';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { calculateEstimateDiscount } from '@/estimates/discounts/estimate-discount';
import { EstimatesController } from '@/estimates/estimates.controller';
import type { NetworkSnapshot } from './dealer-network';
import { materialPricingColumns } from './material-pricing';

const admin: AuthUser = { id: 99, role: { name: 'admin' } };
const dealer = (id: number, parentDealerId: number | null): AuthUser => ({
  id, parentDealerId, role: { name: 'dealer' },
});

function estimateFor(rootMode: 'INTERNAL' | 'EXTERNAL' = 'INTERNAL') {
  const nodes: NetworkSnapshot['nodes'] = [
    { id: 1, level: 'DEALER', username: 'Root', mode: rootMode, markup: '0', taxRate: '0.065' },
    { id: 2, level: 'SUBDEALER', username: 'Parent', mode: 'EXTERNAL', markup: '0.12', taxRate: '0' },
    { id: 3, level: 'DISTRIBUTOR', username: 'Seller', mode: 'EXTERNAL', markup: '0.05', taxRate: '0.07' },
  ];
  const billingIndex = rootMode === 'EXTERNAL' ? 0 : 1;
  const snapshot: NetworkSnapshot = {
    version: 1, nodes, rootMode, rootMarkup: '0.25', billingIndex,
    billingAccountId: nodes[billingIndex].id, billingTaxRate: nodes[billingIndex].taxRate!,
    payerType: 'ACCOUNT_OWNER', payer: { name: 'Buyer', email: null, phone: null }, subdealerPlan: null,
    earningsPlan: rootMode === 'INTERNAL' ? {
      version: 2, planId: 1, revision: 1, name: 'Frozen plan', basis: 'DEALER_MARKUP', percent: '50',
    } : null,
  };
  return {
    id: 71, idUser: 3, dealerModeSnapshot: 'EXTERNAL', dealerNetworkSnapshot: snapshot,
    user: { id: 3, username: 'Seller', role: { name: 'dealer' }, dealerMode: 'EXTERNAL', parentDealerId: 2 },
    customerFirstName: 'Test', customerLastName: 'Buyer', customerEmail: 'buyer@example.test',
    networkRootPriceT: '7500.33', networkSubdealerPriceT: '8020.52',
    networkBillingPriceT: billingIndex === 0 ? '7500.33' : '8020.52',
    priceT: '8421.51', taxRate: '0.07', taxAmount: '589.51', totalPayable: '9011.02',
    customerPriceT: '9000.50', customerTaxRate: '0.06', customerTaxAmount: '540.03', customerTotalPayable: '9540.53',
    rateT: '3499.13', units: 1, payments: [], order: null, installationJob: null,
  };
}

describe('Material Pricing per participant', () => {
  it.each(['INTERNAL', 'EXTERNAL'] as const)('uses the saved level prices and taxes with a %s root', rootMode => {
    const estimate = estimateFor(rootMode);
    const columns = materialPricingColumns(estimate, admin)!;
    expect(columns.map(column => [column.level, column.name, column.subtotal, Number(column.taxRate), column.taxAmount, column.total])).toEqual([
      ['DEALER', 'Root', '7500.33', 0.065, '487.52', '7987.85'],
      ['SUBDEALER', 'Parent', '8020.52', 0, '0.00', '8020.52'],
      ['DISTRIBUTOR', 'Seller', '8421.51', 0.07, '589.51', '9011.02'],
      ['CUSTOMER', 'Test Buyer', '9000.50', 0.06, '540.03', '9540.53'],
    ]);
    expect(columns.every(column => column.isYourCost === false)).toBe(true);
    if (estimate.dealerNetworkSnapshot.earningsPlan) {
      estimate.dealerNetworkSnapshot.earningsPlan.basis = 'REAL_PROFIT';
      expect(materialPricingColumns(estimate, admin)).toEqual(columns);
    }
  });

  it.each([
    [dealer(1, null), ['DEALER', 'SUBDEALER', 'DISTRIBUTOR', 'CUSTOMER']],
    [dealer(2, 1), ['SUBDEALER', 'DISTRIBUTOR', 'CUSTOMER']],
    [dealer(3, 2), ['DISTRIBUTOR', 'CUSTOMER']],
    [dealer(2, 77), ['SUBDEALER']],
  ] as const)('projects only the authorized private columns for %o', (viewer, levels) => {
    const view = presentApiResponse(estimateFor(), viewer, true);
    const columns: NonNullable<ReturnType<typeof materialPricingColumns>> = view.materialPricing;
    expect(columns.map(column => column.level)).toEqual(levels);
    expect(columns.filter(column => column.isYourCost).map(column => column.level)).toEqual([levels[0]]);
    const serialized = JSON.stringify(columns);
    expect(serialized).not.toContain('3499.13');
    expect(serialized).not.toContain('buyer@example.test');
    if (viewer.id >= 2) expect(serialized).not.toContain('7500.33');
    if (viewer.id === 3) expect(serialized).not.toContain('8020.52');
  });

  it('uses the frozen billing and owner taxes for old snapshots and leaves an unknown tax unknown', () => {
    const estimate = estimateFor();
    for (const node of estimate.dealerNetworkSnapshot.nodes) delete node.taxRate;
    const [root, parent, owner, customer] = materialPricingColumns(estimate, admin)!;
    expect(root).toMatchObject({ subtotal: '7500.33', taxRate: null, taxAmount: null, total: null });
    expect(parent).toMatchObject({ taxAmount: '0.00', total: '8020.52' });
    expect(owner).toMatchObject({ taxAmount: '589.51', total: '9011.02' });
    expect(customer).toMatchObject({ taxAmount: '540.03', total: '9540.53' });
  });

  it('recovers an ancestor subtotal and its promotion from agreed unit prices and quantities', () => {
    const estimate = { ...estimateFor(), networkRootPriceT: null, pieces: [
      { qty: 3, networkPricing: { version: 1, prices: ['13.21'], regularPrices: ['14.15'] } },
      { qty: 2, networkPricing: { version: 1, prices: ['17.84'], regularPrices: ['20.24'] } },
    ] };
    const [root] = materialPricingColumns(estimate, admin)!;
    expect(root).toMatchObject({
      beforePromotion: '82.93', promotionDiscount: '7.62', subtotal: '75.31', taxAmount: '4.90', total: '80.21',
    });
  });

  it('applies the material discount only in the billed account column before computing its tax', () => {
    const estimate = { ...estimateFor('EXTERNAL'), manualDiscount: {
      scope: 'MATERIAL', type: 'AMOUNT', value: '100', materialDiscountBasis: 'BEFORE_TAX',
    } };
    const summary = calculateEstimateDiscount(estimate)!;
    const columns = materialPricingColumns({ ...estimate, manualDiscountSummary: summary }, admin)!;
    expect(columns[0]).toMatchObject({ beforeDiscount: '7500.33', discount: '100.00',
      subtotal: '7400.33', taxAmount: '481.02', total: '7881.35' });
    expect(columns.slice(1)).toEqual(materialPricingColumns(estimateFor('EXTERNAL'), admin)!.slice(1));
  });

  it('applies the discount to the final customer when both dealers are internal', () => {
    const original = estimateFor();
    const snapshot = original.dealerNetworkSnapshot;
    snapshot.nodes = snapshot.nodes.slice(0, 2);
    snapshot.nodes[1].mode = 'INTERNAL';
    snapshot.payerType = 'CUSTOMER';
    snapshot.billingIndex = 2;
    snapshot.billingAccountId = 2;
    snapshot.billingTaxRate = original.customerTaxRate;
    const estimate = {
      ...original, idUser: 2, dealerModeSnapshot: 'INTERNAL', networkBillingPriceT: original.customerPriceT,
      priceT: original.networkSubdealerPriceT, taxRate: '0', taxAmount: '0.00', totalPayable: original.networkSubdealerPriceT,
      user: { ...original.user, id: 2, username: 'Parent', dealerMode: 'INTERNAL', parentDealerId: 1 },
      manualDiscount: { scope: 'MATERIAL', type: 'AMOUNT', value: '100', materialDiscountBasis: 'BEFORE_TAX' },
    };
    const columns = materialPricingColumns({ ...estimate, manualDiscountSummary: calculateEstimateDiscount(estimate) }, admin)!;
    expect(columns.map(column => column.level)).toEqual(['DEALER', 'SUBDEALER', 'CUSTOMER']);
    expect(columns[1]).toMatchObject({ subtotal: '8020.52', total: '8020.52' });
    expect(columns[2]).toMatchObject({ beforeDiscount: '9000.50', discount: '100.00',
      subtotal: '8900.50', taxAmount: '534.03', total: '9434.53' });
  });

  it('uses the two saved prices for a direct dealer sale', () => {
    const estimate = estimateFor();
    const direct = { ...estimate, dealerNetworkSnapshot: null, user: { ...estimate.user, parentDealerId: null } };
    const columns = materialPricingColumns(direct, dealer(3, null))!;
    expect(columns.map(column => [column.level, column.isYourCost, column.subtotal, column.total])).toEqual([
      ['DEALER', true, '8421.51', '9011.02'], ['CUSTOMER', false, '9000.50', '9540.53'],
    ]);
  });

  it('keeps private pricing out of unmarked responses and out of unrelated sessions', async () => {
    const estimate = estimateFor();
    const owner = dealer(3, 2);
    expect(presentApiResponse(estimate, admin).materialPricing).toBeUndefined();
    for (const viewer of [dealer(4, 1), { id: 3, role: { name: 'client' } } as AuthUser,
      { id: 98, role: { name: 'operator' } } as AuthUser, undefined]) {
      expect(presentApiResponse(estimate, viewer, true).materialPricing).toBeUndefined();
    }
    const service = { findOneForUser: jest.fn().mockResolvedValue(estimate) };
    const controller = new EstimatesController(service as any, {} as any, {} as any, {} as any);
    const refresh = await controller.getDiscount(estimate.id, { user: admin } as any);
    expect(refresh).toHaveProperty('materialPricing', presentApiResponse(estimate, admin, true).materialPricing);
    expect(presentApiResponse(refresh, admin, true).materialPricing).toEqual(refresh.materialPricing);
    expect(presentApiResponse(refresh, owner, true).materialPricing).toBeUndefined();
    expect(presentApiResponse(JSON.parse(JSON.stringify(refresh)), admin, true).materialPricing).toBeUndefined();
  });
});
