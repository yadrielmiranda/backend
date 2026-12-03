import Decimal from 'decimal.js';
import { firstValueFrom, of } from 'rxjs';
import type { NetworkSnapshot } from '@/dealer-network/dealer-network';
import { buildPublicEstimateData } from '@/estimates/public-share/public-estimate-data';
import { EstimateCustomerChargesService } from '@/estimates/estimate-customer-charges.service';
import { EstimatesService } from '@/estimates/estimates.service';
import { EstimatesController } from '@/estimates/estimates.controller';
import { OrdersController } from '@/orders/orders.controller';
import { defaultPlan, planRows, type PlanDefinition } from '@/payment-plans/payment-plan';
import { buildMaterialEarningsReport } from '@/referrals/referral-report';
import { buildNetworkProfitBreakdown } from './network-profit-breakdown';
import { presentApiResponse, ResponsePrivacyInterceptor } from './response-privacy.interceptor';

type Mode = 'INTERNAL' | 'EXTERNAL';

function fixture(rootMode: Mode = 'EXTERNAL', subMode: Mode = 'EXTERNAL', ownerId = 3): any {
  const nodes: NetworkSnapshot['nodes'] = [
    { id: 11, username: 'Saved grandparent', level: 'DEALER', markup: '0', mode: rootMode },
    { id: 12, username: 'Saved parent', level: 'SUBDEALER', markup: '0.3', mode: subMode },
    { id: 13, username: 'Saved distributor', level: 'DISTRIBUTOR', markup: '0.153846153846153846', mode: 'EXTERNAL' },
  ].slice(0, ownerId) as NetworkSnapshot['nodes'];
  const firstExternal = nodes.findIndex(node => node.mode === 'EXTERNAL');
  const billingIndex = firstExternal < 0 ? nodes.length : firstExternal;
  const customer = ownerId === 3 ? '1800.00' : '1560.00';
  const ownerPrice = ownerId === 3 ? '1500.00' : '1300.00';
  const prices = ownerId === 3 ? ['1000.00', '1300.00', ownerPrice, customer]
    : ['1000.00', ownerPrice, customer];
  const owner = nodes.at(-1)!;
  const network: NetworkSnapshot = {
    version: 1, rootMode, rootMarkup: '0.25', nodes,
    payerType: firstExternal < 0 ? 'CUSTOMER' : 'ACCOUNT_OWNER', billingIndex,
    billingAccountId: nodes[Math.min(billingIndex, nodes.length - 1)].id,
    billingTaxRate: '0.07', payer: { name: 'Billing account', email: null, phone: null },
    subdealerPlan: subMode === 'INTERNAL' ? { mode: 'AVAILABLE_PROFIT', percent: '50' } : null,
    earningsPlan: rootMode === 'INTERNAL' ? {
      version: 2, planId: 1, revision: 1, name: 'Frozen root plan', basis: 'DEALER_MARKUP', percent: '50',
    } : null,
  };
  return {
    id: 71, number: '191071', idUser: owner.id, units: 1, status: { name: 'Active' },
    user: { id: owner.id, username: 'Current account name', idRole: 2, role: { name: 'dealer' },
      dealerMode: owner.mode, parentDealerId: nodes.at(-2)!.id },
    dealerModeSnapshot: owner.mode, dealerNetworkSnapshot: network,
    networkRootPriceT: prices[0], networkSubdealerPriceT: prices[1], networkBillingPriceT: prices[billingIndex],
    rateT: '800.00', priceT: ownerPrice, customerPriceT: customer,
    totalPayable: new Decimal(ownerPrice).mul('1.07').toFixed(2), taxRate: '0.07',
    customerTotalPayable: new Decimal(customer).mul('1.07').toFixed(2), customerTaxRate: '0.07',
    materialProcessingCost: '0.00', materialProcessingCostPending: false,
    pieces: [{ qty: 1, rate: '800.00', networkPricing: { version: 1, billingIndex, prices, regularPrices: prices } }],
    installationJob: null, customerCharges: [], payments: [], order: null, materialRevisions: [],
  };
}

function addInstallation(estimate: any, options: { provider?: string | null; sale?: string; addition?: string } = {}) {
  const sale = options.sale ?? '600.00';
  estimate.installationJob = {
    id: 7, status: 'REQUESTED', permit: null,
    quotes: [{ id: 17, version: 1, status: 'DRAFT', total: sale, needsRecalculation: false,
      lines: [], serviceMinimumsSnapshot: [], installationSurcharge: '0.00',
      providerCostSnapshot: options.provider === null ? null : { schema: 1, total: options.provider ?? '500.00' } }],
  };
  if (options.addition !== '0.00') {
    estimate.customerCharges = [{ id: 1, origin: 'SYSTEM', source: 'INSTALLATION', sourceKey: 'INSTALLATION',
      sourceRefId: null, description: 'Installation', pricingMode: 'AMOUNT', pricingValue: options.addition ?? '150.00',
      usedInCustomerQuote: true, systemAmountSnapshot: sale, sortOrder: 10 }];
  }
  return estimate.installationJob.quotes[0];
}

const calculated = (amount: string) => ({ amount, status: 'CALCULATED' });
const actor = (role: string | undefined, id = 99): any => role ? { id, role: { name: role } } : undefined;
const httpResponse = (handler: Function, user: any, data: unknown): Promise<any> =>
  firstValueFrom(new ResponsePrivacyInterceptor().intercept({
    getType: () => 'http', getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as any, { handle: () => of(data) }));
const member = (report: NonNullable<ReturnType<typeof buildNetworkProfitBreakdown>>, id: number) =>
  report.members.find(row => row.userId === id)!;

describe('Administrator network profit breakdown', () => {
  it('shows the distributor owner\'s private report to the administrator including their own prices and billing permissions', async () => {
    const estimate = fixture('INTERNAL', 'EXTERNAL');
    estimate.networkProfitBreakdown = buildNetworkProfitBreakdown(estimate);
    estimate.paymentSchedule = { remainingBalance: '1391.00' };
    estimate.dealerEarnings = { status: 'PENDING_REAL_COST' };
    const owner = { ...actor('dealer', estimate.idUser), parentDealerId: estimate.user.parentDealerId };
    const expected = await httpResponse(EstimatesController.prototype.findOne, owner, estimate);
    const preview = await httpResponse(EstimatesController.prototype.ownerReport, actor('admin'), estimate);
    expect(preview).toEqual(expected);
    expect(preview.materialPricing.map(column => column.level)).toEqual(['DISTRIBUTOR', 'CUSTOMER']);
    expect(preview.dealerNetwork.participantProfits.map(row => row.userId)).toEqual([owner.id]);
    expect(preview.paymentSchedule).toBeNull();
    expect(preview.dealerEarnings).toBeNull();
    expect(preview.dealerCompanyMaterialProfit).toBeUndefined();
  });

  it('never promotes a non-admin to the owner perspective during response projection', async () => {
    const estimate = fixture('INTERNAL', 'EXTERNAL');
    const payer = { ...actor('dealer', 12), parentDealerId: 11 };
    estimate.paymentSchedule = { remainingBalance: '1391.00' };
    const result = await httpResponse(EstimatesController.prototype.ownerReport, payer, estimate);
    expect(result).toEqual(await httpResponse(EstimatesController.prototype.findOne, payer, estimate));
    expect(result.materialPricing.map(column => column.level)).toEqual(['SUBDEALER', 'DISTRIBUTOR', 'CUSTOMER']);
    expect(result.paymentSchedule).toEqual(estimate.paymentSchedule);
    const operator = actor('operator');
    const operatorView = await httpResponse(EstimatesController.prototype.ownerReport, operator, estimate);
    expect(operatorView).toEqual(await httpResponse(EstimatesController.prototype.findOne, operator, estimate));
    expect(operatorView.dealerCompanyMaterialProfit).toBeUndefined();
  });

  it('marks the real-profit share on estimate details through the last material installment and its fee confirmation', async () => {
    const estimate = fixture('INTERNAL', 'EXTERNAL', 2);
    estimate.dealerNetworkSnapshot.earningsPlan.basis = 'REAL_PROFIT';
    estimate.dealerNetworkSnapshot.billingTaxRate = '0';
    const prices = ['1055.08', '1055.08', '1266.10'];
    Object.assign(estimate, {
      status: { name: 'Ordered' }, rateT: '1055.08', priceT: '1055.08', totalPayable: '1055.08', taxRate: '0',
      networkRootPriceT: prices[0], networkSubdealerPriceT: prices[1], networkBillingPriceT: prices[1],
      customerPriceT: prices[2], customerTotalPayable: '1354.73',
      pieces: [{ qty: 1, rate: '1055.08', networkPricing: { version: 1, billingIndex: 1, prices, regularPrices: prices } }],
      materialProcessingCost: '15.60', order: { status: { name: 'Pending' }, saleSubtotal: '1055.08', rate: '1055.08', rateReal: '890.41' },
    });
    const definition: PlanDefinition = { ...defaultPlan, withoutInstallation: [
      { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 }, { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
    ] };
    const snapshot = { version: 1 as const, name: '50/50', planId: 1, definition };
    const amounts = { material: '1055.08', installation: '0.00', permit: '0.00', city: '0.00' };
    const rows = planRows(snapshot, amounts, false);
    estimate.paymentPlanSnapshot = { ...snapshot, locked: { amounts, rows, at: '2026-11-01' } };
    estimate.payments = rows.map(row => ({ type: 'INSTALLMENT', sequence: row.sequence, baseAmount: row.amount,
      status: row.milestone === 'ORDER' ? 'PAID' : 'PENDING' }));
    const prisma = { estimate: { findUnique: jest.fn().mockResolvedValue(estimate) },
      branding: { findFirst: jest.fn().mockResolvedValue(null) }, sysConf: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new EstimatesService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      new EstimateCustomerChargesService(prisma as any), {} as any, {} as any);
    const admin = actor('admin');
    const details = async () => presentApiResponse(await service.findOneForUser(estimate.id, admin), admin);
    const afterDeposit = await details();
    expect(afterDeposit?.dealerEarnings).toMatchObject({ amount: '74.54', materialProvisionalReason: 'MATERIAL_BALANCE' });
    expect(afterDeposit?.networkProfitBreakdown?.members).toEqual([
      expect.objectContaining({ mode: 'EXTERNAL', material: calculated('211.02') }),
      expect.objectContaining({ mode: 'INTERNAL', material: calculated('74.54'), materialProvisionalReason: 'MATERIAL_BALANCE' }),
    ]);
    expect(afterDeposit?.networkProfitBreakdown?.members[0]).not.toHaveProperty('materialProvisionalReason', expect.anything());
    expect(afterDeposit?.networkProfitBreakdown?.company).toMatchObject({
      material: calculated('74.53'), total: calculated('74.53'), materialProvisionalReason: 'MATERIAL_BALANCE',
      materialExpected: calculated('-74.54'), expectedMaterialProvisionalReason: 'MATERIAL_BALANCE',
    });

    const raw = await service.estimate({ id: estimate.id });
    const rootViewer = { ...actor('dealer', 11), parentDealerId: null };
    const dealerView = await httpResponse(EstimatesController.prototype.findOne, rootViewer, raw);
    expect(dealerView.dealerNetwork.participantProfits).toEqual([
      expect.objectContaining({ userId: 12, total: calculated('211.02') }),
      expect.objectContaining({ userId: 11, total: calculated('74.54'), materialProvisionalReason: 'MATERIAL_BALANCE' }),
    ]);
    expect(dealerView).not.toHaveProperty('networkProfitBreakdown');
    expect(dealerView).not.toHaveProperty('materialProfits');
    expect(dealerView).not.toHaveProperty('dealerNetworkSnapshot');
    expect(dealerView.dealerCompanyMaterialProfit).toEqual({ material: calculated('74.53'), materialProvisionalReason: 'MATERIAL_BALANCE' });
    for (const viewer of [actor('dealer', 11), { ...rootViewer, parentDealerId: 88 }, { ...rootViewer, id: 12, parentDealerId: 11 },
      { ...rootViewer, id: 99 }, { ...actor('operator', 11), parentDealerId: null }, undefined]) {
      const otherView = await httpResponse(EstimatesController.prototype.findOne, viewer, raw);
      expect(otherView).not.toHaveProperty('dealerCompanyMaterialProfit');
    }

    estimate.payments[1].status = 'PAID';
    estimate.materialProcessingCostPending = true;
    const waitingForFee = await details();
    expect(waitingForFee?.dealerEarnings).toMatchObject({ amount: null, materialProvisionalReason: 'PROCESSING_COST' });
    expect(waitingForFee?.networkProfitBreakdown?.company).toMatchObject({
      material: { amount: null, status: 'PENDING_COST' }, total: { amount: null, status: 'PENDING_COST' },
    });

    estimate.materialProcessingCostPending = false;
    estimate.materialProcessingCost = '31.20';
    const settled = await details();
    expect(settled?.dealerEarnings).toMatchObject({ amount: '66.74' });
    expect(settled?.networkProfitBreakdown?.company).toMatchObject({ material: calculated('66.73'), total: calculated('66.73') });
    expect(settled?.networkProfitBreakdown?.members[1]).not.toHaveProperty('materialProvisionalReason', expect.anything());
    expect(settled?.networkProfitBreakdown?.company.materialProvisionalReason).toBeNull();
  });

  it.each([
    [null, '200.00', '300.00'],
    ['960.00', '30.00', '130.00'],
    ['990.00', '0.00', '100.00'],
    ['1001.00', '-11.00', '89.00'],
  ] as const)('uses the applicable company margin and adds installation once for factory cost %s', (factoryCost, material, total) => {
    const estimate = fixture();
    estimate.order = { saleSubtotal: '1000.00', rate: '800.00', rateReal: factoryCost };
    estimate.materialProcessingCost = '10.00';
    addInstallation(estimate, { sale: '600.00', provider: '500.00', addition: '0.00' });
    expect(buildNetworkProfitBreakdown(estimate)?.company).toMatchObject({
      material: calculated(material), total: calculated(total), installation: calculated('100.00'),
      materialExpected: calculated('200.00'), expectedTotal: calculated('300.00'),
    });
  });

  it('keeps net company profit pending when the factory cost is known and the fee is outstanding', () => {
    const estimate = fixture();
    estimate.order = { saleSubtotal: '1000.00', rate: '800.00', rateReal: '960.00' };
    estimate.materialProcessingCostPending = true;
    expect(buildNetworkProfitBreakdown(estimate)?.company).toMatchObject({
      materialExpected: calculated('200.00'), material: { amount: null, status: 'PENDING_COST' },
      total: { amount: null, status: 'PENDING_COST' },
    });
  });

  it.each([
    ['EXTERNAL', 'EXTERNAL', null, '300.00', '200.00', '300.00', '200.00'],
    ['INTERNAL', 'EXTERNAL', null, '150.00', '200.00', '300.00', '350.00'],
    ['INTERNAL', 'INTERNAL', 'AVAILABLE_PROFIT', '125.00', '125.00', '300.00', '450.00'],
    ['INTERNAL', 'INTERNAL', 'MARKUP', '150.00', '200.00', '300.00', '350.00'],
  ] as const)('reports all material participants for %s/%s/%s without duplicating margins',
    (rootMode, subMode, mode, dealer, subdealer, distributor, company) => {
      const estimate = fixture(rootMode, subMode);
      if (mode) estimate.dealerNetworkSnapshot.subdealerPlan = { mode, percent: mode === 'MARKUP' ? '100' : '50' };
      const report = buildNetworkProfitBreakdown(estimate)!;
      expect(report.version).toBe(1);
      expect(report.members.map(row => [row.userId, row.level, row.username])).toEqual([
        [13, 'DISTRIBUTOR', 'Saved distributor'], [12, 'SUBDEALER', 'Saved parent'], [11, 'DEALER', 'Saved grandparent'],
      ]);
      expect(member(report, 11).material).toEqual(calculated(dealer));
      expect(member(report, 12).material).toEqual(calculated(subdealer));
      expect(member(report, 13).material).toEqual(calculated(distributor));
      expect(report.company.materialExpected).toEqual(calculated(company));
      expect(report.company.materialReal).toMatchObject({ amount: null, status: 'PENDING_REAL_COST' });
      expect(report.company.installation).toEqual(calculated('0.00'));
      expect(report.company.expectedTotal).toEqual(calculated(company));
      const distributedProfit = report.members.reduce((sum, row) => sum.add(row.total.amount!), new Decimal(company));
      expect(distributedProfit.toFixed(2)).toBe('1000.00');
    });

  it.each([
    ['EXTERNAL', 'EXTERNAL', '400.00', '200.00', '300.00', '100.00'],
    ['INTERNAL', 'EXTERNAL', '100.00', '300.00', '300.00', '300.00'],
    ['INTERNAL', 'INTERNAL', '100.00', '100.00', '400.00', '400.00'],
  ] as const)('assigns a material discount only to the billed external account in %s/%s',
    (rootMode, subMode, dealer, subdealer, distributor, company) => {
      const estimate = fixture(rootMode, subMode);
      estimate.manualDiscount = { scope: 'MATERIAL', type: 'AMOUNT', value: '100', materialDiscountBasis: 'BEFORE_TAX' };
      const report = buildNetworkProfitBreakdown(estimate)!;
      expect(member(report, 11).material).toEqual(calculated(dealer));
      expect(member(report, 12).material).toEqual(calculated(subdealer));
      expect(member(report, 13).material).toEqual(calculated(distributor));
      expect(report.company.materialExpected).toEqual(calculated(company));
    });

  it('does not apply the material discount twice after an order records its net sale', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL');
    estimate.manualDiscount = { scope: 'MATERIAL', type: 'AMOUNT', value: '100', materialDiscountBasis: 'BEFORE_TAX' };
    estimate.order = { saleSubtotal: '1400.00', rate: '800.00', rateReal: '750.00' };
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 11).material).toEqual(calculated('100.00'));
    expect(member(report, 12).material).toEqual(calculated('100.00'));
    expect(member(report, 13).material).toEqual(calculated('400.00'));
    expect(report.company.materialExpected).toEqual(calculated('400.00'));
    expect(report.company.materialReal).toEqual(calculated('450.00'));
  });

  it('handles a two-level internal network without fabricating a distributor', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL', 2);
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(report.members.map(row => row.level)).toEqual(['SUBDEALER', 'DEALER']);
    expect(member(report, 11).material).toEqual(calculated('140.00'));
    expect(member(report, 12).material).toEqual(calculated('140.00'));
    expect(report.company.materialExpected).toEqual(calculated('480.00'));
  });

  it('preserves negative margins instead of replacing losses with zero', () => {
    const estimate = fixture();
    estimate.customerPriceT = '1400.00';
    estimate.rateT = '1200.00';
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 13).material).toEqual(calculated('-100.00'));
    expect(member(report, 13).total).toEqual(calculated('-100.00'));
    expect(report.company.materialExpected).toEqual(calculated('-200.00'));
  });

  it('preserves the saved participants and plans when current account terms change', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL');
    const expected = buildNetworkProfitBreakdown(estimate);
    Object.assign(estimate.user, { username: 'Renamed account', dealerMode: 'INTERNAL', networkMarkup: '0.90',
      subdealerEarningsPercent: '90', dealerEarningsPlan: { basis: 'EXPECTED_PROFIT', percent: '99' } });
    const before = JSON.stringify(estimate);
    expect(buildNetworkProfitBreakdown(estimate)).toEqual(expected);
    expect(JSON.stringify(estimate)).toBe(before);
  });

  it('keeps material earnings pending until the real factory cost is known', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL');
    estimate.dealerNetworkSnapshot.earningsPlan.basis = 'REAL_PROFIT';
    const report = buildNetworkProfitBreakdown(estimate)!;
    for (const id of [11, 12]) {
      expect(member(report, id).material).toEqual({ amount: null, status: 'PENDING_REAL_COST' });
      expect(member(report, id).total.amount).toBeNull();
    }
    expect(member(report, 13).material).toEqual(calculated('300.00'));
    expect(report.company.materialExpected.amount).toBeNull();
    expect(report.company.expectedTotal.amount).toBeNull();
  });

  it('knows a MARKUP subdealer amount while the root real-profit plan is still pending', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL');
    estimate.dealerNetworkSnapshot.earningsPlan.basis = 'REAL_PROFIT';
    estimate.dealerNetworkSnapshot.subdealerPlan = { mode: 'MARKUP', percent: '100' };
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 11).material.amount).toBeNull();
    expect(member(report, 12).material).toEqual(calculated('200.00'));
  });

  it('keeps real-profit shares pending when material processing fees await confirmation', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL');
    estimate.dealerNetworkSnapshot.earningsPlan.basis = 'REAL_PROFIT';
    estimate.order = { saleSubtotal: '1500.00', rate: '800.00', rateReal: '700.00' };
    estimate.materialProcessingCostPending = true;
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 11).material).toEqual({ amount: null, status: 'PENDING_COST' });
    expect(member(report, 12).material).toEqual({ amount: null, status: 'PENDING_COST' });
    expect(report.company.materialReal).toEqual({ amount: null, status: 'PENDING_COST' });
  });

  it('uses reconciled material processing cost exactly once in company real profit', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL');
    estimate.order = { saleSubtotal: '1500.00', rate: '800.00', rateReal: '700.00' };
    estimate.materialProcessingCost = '30.00';
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(report.company.materialExpected).toEqual(calculated('450.00'));
    expect(report.company.materialReal).toEqual(calculated('520.00'));
  });

  it('uses the existing company financial report after referral liability', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL');
    estimate.order = { id: 1, idEst: 71, status: { name: 'Pending' }, saleSubtotal: '1500.00', rate: '800.00', rateReal: '700.00',
      referralReward: { terms: { version: 1, mode: 'CUSTOM_PERCENT', percent: '20' } } };
    const financials = buildMaterialEarningsReport(estimate);
    expect(financials.materialProfits?.authenticExpectedProfit).toBe('310.00');
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(report.company.materialExpected).toEqual(calculated('310.00'));
    expect(report.company.materialReal).toEqual(calculated('410.00'));
    expect(member(report, 11).material).toEqual(calculated('125.00'));
  });

  it('returns no hierarchy for an estimate without a saved dealer network', () => {
    const estimate = fixture();
    estimate.dealerNetworkSnapshot = null;
    expect(buildNetworkProfitBreakdown(estimate)).toBeNull();
  });
});

describe('Network installation and service margins', () => {
  it('assigns service increases and custom charges to the owner once, apart from company profile profit', () => {
    const estimate = fixture();
    addInstallation(estimate);
    estimate.customerCharges.push({ id: 2, origin: 'DEALER', source: 'CUSTOM', sourceKey: null,
      description: 'Additional customer request', pricingMode: 'FINAL', pricingValue: '40.00', sortOrder: 20 });
    const before = JSON.stringify(estimate);
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 13).services).toEqual(calculated('190.00'));
    expect(member(report, 13).total).toEqual(calculated('490.00'));
    expect(member(report, 11).services).toEqual(calculated('0.00'));
    expect(member(report, 12).services).toEqual(calculated('0.00'));
    expect(report.company.installation).toEqual(calculated('100.00'));
    expect(report.company.expectedTotal).toEqual(calculated('300.00'));
    expect(JSON.stringify(estimate)).toBe(before);
  });

  it.each([
    ['EXTERNAL', 'EXTERNAL', 11], ['INTERNAL', 'EXTERNAL', 12], ['INTERNAL', 'INTERNAL', 13],
  ] as const)('assigns installation discount to billing account %s/%s, not automatically the owner', (root, sub, billedId) => {
    const estimate = fixture(root, sub);
    addInstallation(estimate);
    estimate.manualDiscount = { scope: 'INSTALLATION', type: 'AMOUNT', value: '20.00' };
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 13).services).toEqual(calculated(billedId === 13 ? '170.00' : '150.00'));
    for (const id of [11, 12]) expect(member(report, id).services).toEqual(calculated(id === billedId ? '20.00' : '0.00'));
    expect(report.company.installation).toEqual(calculated('80.00'));
  });

  it('keeps an internal owner increase intact when the customer receives an installation discount', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL', 2);
    addInstallation(estimate);
    estimate.manualDiscount = { scope: 'INSTALLATION', type: 'AMOUNT', value: '20.00' };
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 12).services).toEqual(calculated('150.00'));
    expect(member(report, 11).services).toEqual(calculated('0.00'));
    expect(report.company.installation).toEqual(calculated('80.00'));
  });

  it('does not count provider minimums and coverage as a second company margin', () => {
    const estimate = fixture();
    const quote = addInstallation(estimate, { provider: '550.00', sale: '610.00', addition: '0.00' });
    quote.installationSurcharge = '50.00';
    quote.providerCostSnapshot = { schema: 1, total: '550.00', baseSubtotal: '300.00',
      serviceMinimumAdjustment: '0.00', minimumAdjustment: '200.00', installationSurcharge: '50.00' };
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(report.company.installation).toEqual(calculated('60.00'));
    expect(member(report, 13).services).toEqual(calculated('0.00'));
  });

  it('uses the approved installation price and provider cost when a newer revision was rejected', () => {
    const estimate = fixture();
    const approved = addInstallation(estimate);
    approved.status = 'APPROVED';
    estimate.customerCharges[0].pricingMode = 'PERCENTAGE';
    estimate.customerCharges[0].pricingValue = '25.00';
    estimate.installationJob.quotes = [{ ...approved, id: 18, version: 2, status: 'REJECTED',
      total: '1000.00', needsRecalculation: true, providerCostSnapshot: { schema: 1, total: '300.00' } }, approved];
    estimate.manualDiscount = { scope: 'INSTALLATION', type: 'PERCENTAGE', value: '10.00' };
    const before = JSON.stringify(estimate);
    const report = buildNetworkProfitBreakdown(estimate)!;
    // The valid sale is 600, its supplier cost is 500, and its discount is 60.
    expect(report.company.installation).toEqual(calculated('40.00'));
    expect(report.company.expectedTotal).toEqual(calculated('240.00'));
    expect(member(report, 13).services).toEqual(calculated('150.00'));
    expect(member(report, 13).total).toEqual(calculated('450.00'));
    expect(member(report, 11).services).toEqual(calculated('60.00'));
    expect(JSON.stringify(estimate)).toBe(before);
  });

  it('keeps historical installation provider cost unknown instead of assuming zero', () => {
    const estimate = fixture();
    addInstallation(estimate, { provider: null });
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(report.company.installation).toEqual({ amount: null, status: 'PENDING_REVIEW' });
    expect(report.company).toMatchObject({ material: calculated('200.00'), total: { amount: null, status: 'PENDING_REVIEW' } });
    expect(report.company.expectedTotal.amount).toBeNull();
    expect(member(report, 13).services).toEqual(calculated('150.00'));
  });

  it('accepts a known zero provider cost while rejecting an unsupported snapshot', () => {
    const estimate = fixture();
    const quote = addInstallation(estimate, { provider: '0.00' });
    expect(buildNetworkProfitBreakdown(estimate)!.company.installation).toEqual(calculated('600.00'));
    quote.providerCostSnapshot.schema = 9;
    expect(buildNetworkProfitBreakdown(estimate)!.company.installation).toEqual({ amount: null, status: 'PENDING_REVIEW' });
  });

  it('preserves a company installation loss when the discount exceeds its profile increase', () => {
    const estimate = fixture();
    addInstallation(estimate);
    estimate.manualDiscount = { scope: 'INSTALLATION', type: 'AMOUNT', value: '200.00' };
    expect(buildNetworkProfitBreakdown(estimate)!.company.installation).toEqual(calculated('-100.00'));
  });

  it('does not publish a final margin for installation waiting to be recalculated', () => {
    const estimate = fixture();
    const quote = addInstallation(estimate);
    quote.needsRecalculation = true;
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(report.company.installation).toEqual({ amount: null, status: 'PENDING_REVIEW' });
    expect(report.company.expectedTotal.amount).toBeNull();
    expect(member(report, 13).services.amount).toBeNull();
  });

  it('keeps service margin pending when saved pricing is based on an obsolete system amount', () => {
    const estimate = fixture();
    addInstallation(estimate);
    estimate.customerCharges[0].systemAmountSnapshot = '500.00';
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 13).services).toEqual({ amount: null, status: 'PENDING_REVIEW' });
    expect(member(report, 13).total.amount).toBeNull();
    expect(report.company.installation).toEqual(calculated('100.00'));
  });

  it('does not hide an unknown city fee inside a calculated owner service total', () => {
    const estimate = fixture();
    addInstallation(estimate);
    estimate.installationJob.permit = { permitFeeSnapshot: '50.00', cityFee: null };
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 13).services).toEqual({ amount: null, status: 'PENDING_REVIEW' });
    expect(member(report, 11).services).toEqual(calculated('0.00'));
    expect(report.company.installation).toEqual(calculated('100.00'));
  });

  it('preserves the external owner cost when installation is omitted from the customer quote', () => {
    const estimate = fixture();
    addInstallation(estimate);
    estimate.customerCharges[0].usedInCustomerQuote = false;
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 13).services).toEqual(calculated('-600.00'));
    expect(report.company.installation).toEqual(calculated('100.00'));
  });

  it('keeps custom dealer services when no company installation is included', () => {
    const estimate = fixture();
    estimate.customerCharges = [{ id: 2, origin: 'DEALER', source: 'CUSTOM', sourceKey: null,
      description: 'Separate service', pricingMode: 'FINAL', pricingValue: '75.00', sortOrder: 20 }];
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(member(report, 13).services).toEqual(calculated('75.00'));
    expect(report.company.installation).toEqual(calculated('0.00'));
  });

  it('does not include a canceled installation or its system override as current profit', () => {
    const estimate = fixture();
    addInstallation(estimate);
    estimate.installationJob.status = 'CANCELED';
    const report = buildNetworkProfitBreakdown(estimate)!;
    expect(report.company.installation).toEqual(calculated('0.00'));
    expect(member(report, 13).services).toEqual(calculated('0.00'));
  });
});

describe('Network profit privacy', () => {
  it('scopes a direct root dealer company share to authenticated private detail and discount responses', async () => {
    const direct = fixture('INTERNAL', 'INTERNAL', 2);
    const plan = { ...direct.dealerNetworkSnapshot.earningsPlan, basis: 'REAL_PROFIT', percent: '50' };
    Object.assign(direct, {
      dealerNetworkSnapshot: null, dealerModeSnapshot: 'INTERNAL', dealerEarningsPlanSnapshot: plan,
      idUser: 11, user: { id: 11, dealerMode: 'INTERNAL', role: { name: 'dealer' }, parentDealerId: null },
      order: { rate: '800.00', rateReal: '700.00', saleSubtotal: '1000.00' },
    });
    const raw = { ...direct, ...buildMaterialEarningsReport(direct), networkProfitBreakdown: null };
    const user = { ...actor('dealer', 11), parentDealerId: null };
    const fromEstimate = await httpResponse(EstimatesController.prototype.findOne, user, raw);
    expect(fromEstimate.dealerCompanyMaterialProfit?.material).toEqual(calculated('150.00'));
    const order = { ...direct.order, idEst: direct.id, estimate: direct, materialProfits: raw.materialProfits, networkProfitBreakdown: null };
    const fromOrder = await httpResponse(OrdersController.prototype.findOne, user, order);
    expect(fromOrder.dealerCompanyMaterialProfit).toEqual(fromEstimate.dealerCompanyMaterialProfit);
    expect(fromOrder.estimate).not.toHaveProperty('dealerCompanyMaterialProfit');
    const controller = new EstimatesController({ findOneForUser: async () => raw } as any, {} as any, {} as any, {} as any);
    const discountPayload = await controller.getDiscount(direct.id, { user } as any);
    const fromDiscount = await httpResponse(EstimatesController.prototype.getDiscount, user, discountPayload);
    expect(fromDiscount.dealerCompanyMaterialProfit).toEqual(fromEstimate.dealerCompanyMaterialProfit);
    for (const other of [{ ...user, id: 22 }, { ...user, parentDealerId: 22 }, actor('dealer', 11), actor('client', 11)]) {
      expect(await httpResponse(EstimatesController.prototype.getDiscount, other, discountPayload)).not.toHaveProperty('dealerCompanyMaterialProfit');
    }
    const forged = { dealerCompanyMaterialProfit: JSON.parse(JSON.stringify(fromEstimate.dealerCompanyMaterialProfit)) };
    expect(await httpResponse(EstimatesController.prototype.getDiscount, user, forged)).not.toHaveProperty('dealerCompanyMaterialProfit');
    expect(await httpResponse(OrdersController.prototype.findAll, user, [order, fromOrder])).toEqual([
      expect.not.objectContaining({ dealerCompanyMaterialProfit: expect.anything() }),
      expect.not.objectContaining({ dealerCompanyMaterialProfit: expect.anything() }),
    ]);
    expect(await httpResponse(OrdersController.prototype.findOne, user, { nested: fromEstimate })).not.toHaveProperty('nested.dealerCompanyMaterialProfit');
    expect(await httpResponse(OrdersController.prototype.findAll, user, fromEstimate)).not.toHaveProperty('dealerCompanyMaterialProfit');
  });

  it.each([
    [11, null, [13, 12, 11]], [12, 11, [13, 12]], [13, 12, [13]], [99, null, undefined],
    [11, undefined, [11]], [12, 13, [12]],
  ] as const)('scopes estimate, order and discount participant rows to frozen dealer %i with parent %s', async (viewerId, parentDealerId, ids) => {
    const estimate = fixture('INTERNAL', 'INTERNAL');
    const report = buildNetworkProfitBreakdown(estimate)!;
    const viewer = { ...actor('dealer', viewerId), parentDealerId };
    const raw = { ...estimate, networkProfitBreakdown: report };
    const details = presentApiResponse(raw, viewer);
    const order = presentApiResponse({ estimate, networkProfitBreakdown: report }, viewer);
    const controller = new EstimatesController({ findOneForUser: async () => raw } as any, {} as any, {} as any, {} as any);
    const discount = presentApiResponse(await controller.getDiscount(estimate.id, { user: viewer } as any), viewer);
    for (const result of [details, order, discount]) {
      expect(result.dealerNetwork.participantProfits?.map((row: { userId: number }) => row.userId)).toEqual(ids);
      expect(result).not.toHaveProperty('networkProfitBreakdown');
      expect(result.dealerNetwork).not.toHaveProperty('company');
    }
    expect(order.estimate.dealerNetwork).not.toHaveProperty('participantProfits');
  });

  it('allowlists participant and amount fields and discards stale or unverified rows', () => {
    const estimate = fixture();
    const report = buildNetworkProfitBreakdown(estimate)!;
    const row = member(report, 12);
    Object.assign(row, { company: report.company, plan: { percent: 30 } });
    Object.assign(row.material, { factoryCost: '99' });
    const viewer = actor('dealer', 12);
    const raw = { ...estimate, networkProfitBreakdown: report };
    const result = presentApiResponse(raw, viewer);
    const safeRow = result.dealerNetwork.participantProfits.find((entry: { userId: number }) => entry.userId === 12);
    expect(Object.keys(safeRow).sort()).toEqual(['level', 'material', 'mode', 'services', 'total', 'userId', 'username']);
    expect(Object.keys(safeRow.material).sort()).toEqual(['amount', 'status']);
    const forwarded = { dealerNetwork: result.dealerNetwork };
    expect(presentApiResponse(forwarded, actor('dealer', 13)).dealerNetwork).not.toHaveProperty('participantProfits');
    const moved = { ...viewer, parentDealerId: 13 };
    expect(presentApiResponse(forwarded, moved).dealerNetwork).not.toHaveProperty('participantProfits');
    expect(presentApiResponse(raw, moved).dealerNetwork.participantProfits.map((entry: { userId: number }) => entry.userId)).toEqual([12]);
    expect(presentApiResponse(forwarded, actor('client', 12)).dealerNetwork).not.toHaveProperty('participantProfits');
    const legacy = { ...raw, dealerNetworkSnapshot: null, dealerNetwork: { participantProfits: report.members } };
    expect(presentApiResponse(legacy, viewer).dealerNetwork).not.toHaveProperty('participantProfits');
  });

  it.each(['dealer', 'operator', 'client', 'technician', undefined])('does not expose the new breakdown at any response depth to %s', role => {
    const estimate = fixture();
    const report = buildNetworkProfitBreakdown(estimate)!;
    const payload = { ...estimate, networkProfitBreakdown: report,
      nested: { networkProfitBreakdown: report }, rows: [{ networkProfitBreakdown: report }] };
    const result = presentApiResponse(payload, actor(role, 13));
    expect(result).not.toHaveProperty('networkProfitBreakdown');
    expect(result.nested).not.toHaveProperty('networkProfitBreakdown');
    expect(result.rows[0]).not.toHaveProperty('networkProfitBreakdown');
    if (role === 'dealer') expect(result.dealerNetwork.materialProfit).toBe('300.00');
    else expect(result.dealerNetwork).not.toHaveProperty('participantProfits');
  });

  it('preserves the complete breakdown for the administrator', () => {
    const estimate = fixture('INTERNAL', 'INTERNAL');
    const report = buildNetworkProfitBreakdown(estimate)!;
    const result = presentApiResponse({ ...estimate, networkProfitBreakdown: report }, actor('admin'));
    expect(result.networkProfitBreakdown).toEqual(report);
  });

  it.each(['detailed', 'total'] as const)('keeps the %s public customer report free of the breakdown', mode => {
    const estimate = fixture();
    addInstallation(estimate);
    estimate.networkProfitBreakdown = buildNetworkProfitBreakdown(estimate);
    const result = buildPublicEstimateData(estimate, { name: 'Dealer brand' }, [], mode);
    expect(result).not.toHaveProperty('networkProfitBreakdown');
    expect(JSON.stringify(result)).not.toContain('Saved grandparent');
    expect(JSON.stringify(result)).not.toContain('providerCostSnapshot');
  });
});
