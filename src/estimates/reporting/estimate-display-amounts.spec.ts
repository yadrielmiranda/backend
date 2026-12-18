import { Prisma } from '@prisma/client';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { calculateEstimateDiscount } from '../discounts/estimate-discount';
import { piecePromotionTotals } from './estimate-display-amounts';

const admin: AuthUser = { id: 10, role: { name: 'admin' } };
const operator: AuthUser = { id: 20, role: { name: 'operator' } };
const dealer: AuthUser = { id: 1, role: { name: 'dealer' }, parentDealerId: null };
const client: AuthUser = { id: 4, role: { name: 'client' } };
const discount = {
  payer: 'ACCOUNT_OWNER',
  material: { netDiscount: '20.00', subtotal: '980.00', tax: '68.60' },
  installation: { total: '495.55' }, permit: { total: '801.94' }, city: { total: '30.98' },
};
const job = { installationTotal: '500.55', permitIncluded: true, permitFee: '875.19', cityFee: '33.23' };
const estimate = {
  id: 73, idUser: dealer.id, materialPaymentLocked: false,
  priceT: new Prisma.Decimal(1000), taxAmount: '70.00', netProfit: '100', netProfitD: '200',
  manualDiscountSummary: discount, installationSummary: job,
};

describe('piece summary on estimate responses', () => {
  it.each([admin, operator, dealer, { ...dealer, id: 8, parentDealerId: 1 }, client])(
    'uses only the displayed version and quantities for $role.name, including save responses',
    viewer => {
      const raw = {
        id: 1, idUser: dealer.id, priceT: '200.00', units: 999,
        pieces: [
          { qty: 2, prod: { name: ' Fixed Window ' }, panelCount: 2, dealerMarkup: 0.1 },
          { qty: '4', prod: { name: 'Mullion', kind: 'LINEAR_MATERIAL' }, price: 16 },
          { qty: 1, prod: { name: 'Fixed Window' }, panelCount: 3 },
          { qty: 1, prod: { name: '  ' } },
          { qty: 2, prod: null },
        ],
        editorRevision: { units: 42 }, originalSnapshot: { pieces: [{ qty: 18 }] },
      };
      for (const detail of [false, true]) {
        const response = presentApiResponse(raw, viewer, detail);
        expect(response.pieceSummary).toEqual({
          totalUnits: 10,
          groups: [{ name: 'Fixed Window', qty: 3 }, { name: 'Mullion', qty: 4 }, { name: null, qty: 3 }],
        });
        expect(response.originalSnapshot).not.toHaveProperty('pieceSummary');
      }
      expect(raw).not.toHaveProperty('pieceSummary');
    },
  );

  it('keeps product order and an empty estimate distinct from an unavailable summary', () => {
    const pieces = ['12', '5', '__proto__', '5'].map(name => ({ prod: { name }, qty: 1 }));
    const report = { ...estimate, pieces };
    expect(presentApiResponse(report, dealer).pieceSummary.groups).toEqual([
      { name: '12', qty: 1 }, { name: '5', qty: 2 }, { name: '__proto__', qty: 1 },
    ]);
    expect(presentApiResponse({ ...estimate, pieces: [] }, client).pieceSummary)
      .toEqual({ totalUnits: 0, groups: [] });
    expect(presentApiResponse([report], dealer)[0]).not.toHaveProperty('pieceSummary');
    expect(presentApiResponse(report, { id: 6, role: { name: 'technician' } })).not.toHaveProperty('pieceSummary');
  });
});

describe('amounts on filtered estimate and order lists', () => {
  it.each([admin, operator])('applies an owner discount only once for $role.name', viewer => {
    const totals = { material: '980.00', tax: '68.60', services: '1328.47' };
    const [row] = presentApiResponse([estimate], viewer);
    expect(row.listAmounts).toEqual({ ...totals, netProfit: '80.00', netProfitD: '220.00' });
    const [order] = presentApiResponse([{ idEst: estimate.id, paymentAnchor: null, estimate }], viewer);
    expect(order.estimate.listAmounts).toEqual(totals);
    expect(estimate).not.toHaveProperty('listAmounts');
  });

  it('keeps customer discounts out of the owner costs and preserves zero and pending amounts', () => {
    const [customer, pending, noPermit, zero, noInstallation] = presentApiResponse([
      { ...estimate, manualDiscountSummary: { ...discount, payer: 'CUSTOMER' } },
      { ...estimate, installationSummary: { ...job, cityFee: null } },
      { ...estimate, installationSummary: { ...job, permitIncluded: false } },
      { ...estimate, manualDiscountSummary: null, installationSummary: { installationTotal: '0' } },
      { ...estimate, installationSummary: null },
    ], dealer);
    expect(customer.listAmounts).toEqual({ material: '1000.00', tax: '70.00', services: '1408.97', netProfitD: '180.00' });
    expect(pending.listAmounts.services).toBe('1297.49');
    expect(noPermit.listAmounts.services).toBe('495.55');
    expect(zero.listAmounts.services).toBe('0.00');
    expect(noInstallation.listAmounts.services).toBeNull();
  });

  it('does not forward private profit fields to a client or add information to public links', () => {
    const [row] = presentApiResponse([{ ...estimate, listAmounts: { netProfit: '999.00' } }], client);
    expect(row.listAmounts).toEqual({ material: '980.00', tax: '68.60', services: '1328.47' });
    expect(presentApiResponse([estimate])[0]).not.toHaveProperty('listAmounts');
  });

  it('selects external profits and discounts only after the hierarchy has been projected', () => {
    const network = {
      version: 1, billingIndex: 0, billingAccountId: 1, payerType: 'ACCOUNT_OWNER',
      nodes: ['DEALER', 'SUBDEALER', 'DISTRIBUTOR'].map((level, index) =>
        ({ level, id: index + 1, mode: 'EXTERNAL' })),
    };
    const saved = {
      ...estimate, idUser: 3, dealerNetworkSnapshot: network,
      networkRootPriceT: '600', networkSubdealerPriceT: '850', customerPriceT: '1100',
      materialProfits: { expectedProfit: '91.12' },
    };
    const list = (viewer: AuthUser) => presentApiResponse([saved], viewer)[0].listAmounts;
    expect(list(admin).netProfit).toBe('91.12');
    expect(list(dealer)).toEqual({ material: '980.00', tax: '68.60', services: '1328.47', netProfitD: '270.00' });
    const visible = { material: '1000.00', tax: '70.00', services: '1408.97' };
    expect(list({ ...dealer, id: 2, parentDealerId: 1 })).toEqual({ ...visible, netProfitD: '150.00' });
    expect(list({ ...dealer, id: 3, parentDealerId: 2 })).toEqual({ ...visible, netProfitD: '100.00' });
    const [pending] = presentApiResponse([{ ...saved, dealerEarnings: { amount: null } }], dealer);
    expect(pending.listAmounts.netProfitD).toBeNull();
  });

  const network = {
    version: 1, billingIndex: 1, billingAccountId: 2, billingTaxRate: '0.065', payerType: 'ACCOUNT_OWNER',
    nodes: ['DEALER', 'SUBDEALER', 'DISTRIBUTOR'].map((level, index) =>
      ({ level, id: index + 1, mode: index === 0 ? 'INTERNAL' : 'EXTERNAL' })),
  };
  const saved = {
    ...estimate, idUser: 3, dealerNetworkSnapshot: network, dealerModeSnapshot: 'EXTERNAL',
    networkBillingPriceT: '1200.00', networkRootPriceT: '1000', networkSubdealerPriceT: '1200',
    priceT: '1440.00', taxRate: '0', taxAmount: '0.00', customerPriceT: '1700.00',
    manualDiscountSummary: null,
    installationJob: { status: 'SCHEDULED', quotes: [{ status: 'APPROVED', total: '500.00' }] },
    installationSummary: { installationTotal: '500', permitIncluded: false },
  };
  const payer = { ...dealer, id: 2, parentDealerId: 1 };
  const owner = { ...dealer, id: 3, parentDealerId: 2 };
  it('keeps the customer percentage separate from the network payer rate across all three levels', () => {
    const raw = {
      ...saved, customerTaxRate: new Prisma.Decimal('0.0714'),
      pieces: [{ qty: 3, prod: { name: 'Mullion' }, dealerMarkup: '0.35', price: '480' }],
    };
    for (const viewer of [admin, operator, dealer, payer, owner]) {
      const result = presentApiResponse(raw, viewer);
      expect(result.customerTaxPercent).toBe('7.14');
      expect(result.pieceSummary).toEqual({ totalUnits: 3, groups: [{ name: 'Mullion', qty: 3 }] });
    }
    expect(presentApiResponse(raw, client)).not.toHaveProperty('customerTaxPercent');
    expect(presentApiResponse({ ...raw, dealerModeSnapshot: null, dealerNetworkSnapshot: null }, admin))
      .not.toHaveProperty('customerTaxPercent');
    expect(raw.dealerNetworkSnapshot.billingTaxRate).toBe('0.065');
  });
  it.each([
    [null, '1200.00', '78.00'],
    [{ scope: 'INSTALLATION', type: 'AMOUNT', value: '50' }, '1200.00', '78.00'],
    [{ scope: 'MATERIAL', type: 'AMOUNT', value: '100', materialDiscountBasis: 'BEFORE_TAX' }, '1100.00', '71.50'],
  ] as const)('keeps both lists consistent with the order and private billing terms for %j', (manualDiscount, material, tax) => {
    const manualDiscountSummary = calculateEstimateDiscount({ ...saved, manualDiscount });
    const bill = { ...saved, manualDiscountSummary };
    const order = { idEst: bill.id, paymentAnchor: null, saleSubtotal: material, estimate: bill };
    for (const viewer of [admin, operator, dealer, payer, owner]) {
      const visible = viewer === owner ? { material: '1440.00', tax: '0.00' } : { material, tax };
      const [normal, row] = presentApiResponse([estimate, bill], viewer);
      expect(normal.listAmounts.material).toBe('980.00');
      expect(row.listAmounts).toMatchObject(visible);
      const [listed] = presentApiResponse([order], viewer);
      expect(listed.estimate.listAmounts).toMatchObject(visible);
      expect(presentApiResponse(order, viewer, true).orderMaterialAmounts)
        .toMatchObject({ subtotal: visible.material, taxAmount: visible.tax });
      if (viewer.role?.name === 'dealer') {
        expect(row).not.toHaveProperty('networkBillingPriceT');
        expect(row).not.toHaveProperty('dealerNetworkSnapshot');
      }
      if (viewer === owner) {
        expect(row.manualDiscountSummary).toBeNull();
        expect(listed.saleSubtotal).toBe('1440.00');
        expect(row.listAmounts.services).toBe('500.00');
      }
    }
  });
  it('uses a saved order subtotal and respects zero tax, historical fallbacks and customer-paid sales', () => {
    const external = { ...network, billingIndex: 0, billingAccountId: 1, billingTaxRate: '0',
      nodes: network.nodes.map(node => ({ ...node, mode: 'EXTERNAL' })) };
    const [placed, missing, internal] = presentApiResponse([
      { ...saved, dealerNetworkSnapshot: external, order: { saleSubtotal: '910.99' }, taxAmount: '50.00' },
      { ...saved, networkBillingPriceT: null },
      { ...saved, dealerNetworkSnapshot: { ...network, billingIndex: 3, billingAccountId: 3, payerType: 'CUSTOMER' } },
    ], dealer);
    expect(placed.listAmounts).toMatchObject({ material: '910.99', tax: '0.00' });
    for (const row of [missing, internal]) {
      expect(row.listAmounts).toMatchObject({ material: '1440.00', tax: '0.00' });
    }
    expect(presentApiResponse([saved])[0]).not.toHaveProperty('listAmounts');
  });
});

describe('promotion line amounts', () => {
  const piece = {
    idProd: 3, qty: 3, price: '0.00', subtotal: '0.00', promotionSnapshot: { version: 1 },
    regularPrice: new Prisma.Decimal('14.19'), regularCustomerPrice: '19.99',
  };
  it('uses the saved regular unit prices on calculate and edit, without touching snapshots', () => {
    const totals = { regularSubtotal: '42.57', regularCustomerSubtotal: '59.97' };
    expect(presentApiResponse(piece, dealer)).toMatchObject(totals);
    const detail = presentApiResponse({ ...estimate, pieces: [piece], originalSnapshot: piece }, admin);
    expect(detail.pieces[0]).toMatchObject(totals);
    expect(detail.originalSnapshot).not.toHaveProperty('regularSubtotal');
    expect(piece).not.toHaveProperty('regularSubtotal');
    expect(presentApiResponse(piece, client)).not.toHaveProperty('regularCustomerSubtotal');
    expect(presentApiResponse(piece)).not.toHaveProperty('regularSubtotal');
  });
  it('does not derive one price from the other or treat an absent promotion as a discount', () => {
    expect(piecePromotionTotals({ ...piece, regularPrice: undefined }).regularSubtotal).toBeNull();
    expect(piecePromotionTotals({ ...piece, promotionSnapshot: null })).toEqual({
      regularSubtotal: null, regularCustomerSubtotal: null,
    });
  });
});
