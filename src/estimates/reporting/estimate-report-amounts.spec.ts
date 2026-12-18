import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { PublicContractsController } from '@/contracts/contracts.controller';
import { reportAmounts, reportCompanyAmounts } from './estimate-report-amounts';

const project = {
  idUser: 3, user: { id: 3, role: { name: 'dealer' } }, pieces: [],
  priceT: '1000.00', taxRate: '0', taxAmount: '0', totalPayable: '1000.00',
  customerPriceT: '1300.00', customerTaxRate: '0', customerTaxAmount: '0', customerTotalPayable: '1300.00',
  dealerModeSnapshot: 'EXTERNAL', rateT: '589.11',
  manualDiscountSummary: {
    payer: 'ACCOUNT_OWNER',
    material: { netDiscount: '100', subtotal: '900', total: '900', tax: '0' },
    installation: { discount: '0' }, permit: { discount: '0' }, city: { discount: '0' },
  },
};
const dealer = (id: number) => ({ id, parentDealerId: id === 1 ? null : id - 1, role: { name: 'dealer' as const } });

describe('project amounts at the estimate HTTP boundary', () => {
  it('adds internal service increases only to the owning plan, independently of customer discounts', () => {
    const estimate = {
      ...project, dealerModeSnapshot: 'INTERNAL',
      dealerEarnings: { amount: '40' }, subdealerEarnings: { amount: '17' },
      manualDiscountSummary: { payer: 'CUSTOMER', installation: { discount: '100' },
        permit: { discount: '0' }, city: { discount: '0' }, material: { netDiscount: '0', total: '1300' } },
      customerChargesSummary: { customerTotal: '1600', systemTotal: '1000', lines: [] },
    };
    const check = (data: any, viewer: any, expected: object) => {
      const detail = presentApiResponse(data, viewer, true);
      expect(detail.reportAmounts.serviceEarnings).toEqual(expected);
      expect(detail.editorAmounts.serviceEarnings).toEqual(expected);
      const order = presentApiResponse({
        idEst: 4, estimate: data, dealerEarnings: data.dealerEarnings, subdealerEarnings: data.subdealerEarnings,
      }, viewer, true);
      expect(order.serviceEarnings).toEqual(expected);
    };
    check(estimate, dealer(3), { dealer: 600, dealerTotal: 640 });
    check({ ...estimate, dealerEarnings: { amount: null } }, dealer(3), { dealer: 600, dealerTotal: null });
    check({ ...estimate, customerChargesSummary: { customerTotal: '0', systemTotal: '0', lines: [] } },
      dealer(3), { dealer: 0, dealerTotal: 40 });
    for (const partial of [null, { customerTotalIncomplete: true }, { systemTotalIncomplete: true }, { lines: [{ needsReview: true }] }]) {
      check({ ...estimate, customerChargesSummary: partial && { ...estimate.customerChargesSummary, ...partial } },
        dealer(3), { dealer: null, dealerTotal: null });
    }
    const subdealer = {
      ...estimate, idUser: 2, user: { id: 2, role: { name: 'dealer' } },
      dealerNetworkSnapshot: {
        version: 1, billingIndex: 2, billingAccountId: 2, payerType: 'CUSTOMER', billingTaxRate: '0',
        subdealerPlan: { mode: 'MARKUP', percent: '100' },
        nodes: [{ id: 1, level: 'DEALER', mode: 'INTERNAL' }, { id: 2, level: 'SUBDEALER', mode: 'INTERNAL' }],
      },
    };
    check(subdealer, dealer(1), {});
    check(subdealer, dealer(2), { dealer: 600, dealerTotal: 617 });
    check(subdealer, { id: 10, role: { name: 'admin' } }, { subdealer: 600, subdealerTotal: 617 });
  });

  it('keeps the estimated margin independent of order costs, including zero and negative values', () => {
    const order = { saleSubtotal: '950.00', rate: '625.00' };
    const company = (overrides: object) => reportCompanyAmounts({ ...project, order, ...overrides } as any);
    expect(company({ materialProfits: { expectedProfit: '325.00' } })).toEqual({
      materialSaleSubtotal: 900, factoryRate: 589.11, estimatedCompanyProfit: 310.89,
    });
    expect(company({ dealerNetwork: { level: 'SUBDEALER' }, networkBillingPriceT: '760', manualDiscountSummary: null })).toEqual({
      materialSaleSubtotal: 760, factoryRate: 589.11, estimatedCompanyProfit: 170.89,
    });
    expect(company({ manualDiscountSummary: { payer: 'ACCOUNT_OWNER', material: { subtotal: '0.00' } } })).toEqual({
      materialSaleSubtotal: 0, factoryRate: 589.11, estimatedCompanyProfit: -589.11,
    });
    expect(company({ priceT: '0.00', rateT: '0.00', manualDiscountSummary: null }).estimatedCompanyProfit).toBe(0);
  });

  it('keeps an external dealer discount in their own margin', () => {
    const response = presentApiResponse(project, dealer(3), true);
    expect(response.reportAmounts).toMatchObject({
      internal: { subtotal: 1000, manualNetDiscount: 100, afterDiscount: 900 },
      customer: { subtotal: 1300, manualNetDiscount: 0 },
      internalProjectTotal: 900, ownerProjectTotal: 900, customerProjectTotal: 1300,
      profit: { material: 400, services: 0, total: 400 },
    });
    expect(response.reportAmounts).not.toHaveProperty('company');
    expect(response.editorAmounts.customerProjectTotal).toBe(response.reportAmounts.customerProjectTotal);
    expect(response.editorAmounts.profit).toEqual(response.reportAmounts.profit);
  });

  it('keeps discounts and service increases scoped to the selected network participant', () => {
    const estimate = {
      ...project, networkRootPriceT: '750', networkBillingPriceT: '750', networkSubdealerPriceT: '850',
      dealerNetworkSnapshot: {
        version: 1, billingIndex: 0, billingAccountId: 1, payerType: 'ACCOUNT_OWNER', billingTaxRate: '0',
        nodes: ['DEALER', 'SUBDEALER', 'DISTRIBUTOR'].map((level, index) =>
          ({ id: index + 1, level, mode: 'EXTERNAL', taxRate: '0' })),
      },
      manualDiscountSummary: {
        ...project.manualDiscountSummary,
        material: { netDiscount: '100', subtotal: '650', total: '650', tax: '0' },
      },
      installationSummary: { installationAmount: '500', installationTotal: '500', permitIncluded: false },
      customerChargesSummary: { customerTotal: '530', systemTotal: '500', lines: [] },
    };
    for (const [id, material, services] of [[1, 200, 0], [2, 150, 0], [3, 300, 30]]) {
      const { reportAmounts: report, editorAmounts: editor } = presentApiResponse(estimate, dealer(id), true);
      expect(report.profit).toEqual({ material, services, total: material + services });
      expect(editor.profit).toEqual(report.profit);
      expect(report).toMatchObject({ ownerProjectTotal: 1500, customerProjectTotal: 1830 });
      expect(report).not.toHaveProperty('company');
      if (id !== 1) expect(report.internal.manualNetDiscount).toBe(0);
    }
    const outside = presentApiResponse(estimate, dealer(10), true).reportAmounts;
    expect(outside).not.toHaveProperty('profit');
    expect(outside).not.toHaveProperty('serviceEarnings');
  });

  it('retains taxes and zero net prices while protecting internal company metrics', () => {
    const saved = {
      ...project, user: { id: 3, role: { name: 'client' } }, dealerModeSnapshot: null, manualDiscountSummary: null,
      priceT: '100.60', taxRate: '0.075', taxAmount: '7.55', totalPayable: '108.15',
      fulfillmentSummary: { choice: 'DELIVERY', deliveryTotal: '100.16' },
    };
    const client = presentApiResponse(saved, { id: 3, role: { name: 'client' } }, true).reportAmounts;
    expect(client).toMatchObject({ internal: { taxAmount: 7.55, total: 108.15 }, internalProjectTotal: 208.31 });
    for (const field of ['customer', 'customerProjectTotal', 'company', 'profit', 'serviceEarnings']) {
      expect(client).not.toHaveProperty(field);
    }
    expect(presentApiResponse(saved, { id: 1, role: { name: 'admin' } }, true).reportAmounts.company)
      .toEqual({ factoryRate: 589.11, materialSaleSubtotal: 100.6, estimatedCompanyProfit: -488.51 });
    expect(reportAmounts({ ...saved, totalPayable: '0' } as any).internalProjectTotal).toBe(100.16);
  });

  it.each(['detailed', 'total'])('derives only visible prices from a %s agreement without touching the saved snapshot', async mode => {
    const snapshot = {
      publicPricingMode: mode, publicProjectTotal: mode === 'total' ? 124.01 : undefined,
      customerTotalPayable: mode === 'total' ? 0 : '124.01',
      pieces: [{ qty: 2, customerPrice: mode === 'total' ? 0 : '55.33',
        regularCustomerPrice: mode === 'total' ? undefined : '70.09' }],
    };
    const original = JSON.stringify(snapshot);
    const controller = new PublicContractsController({ publicSnapshot: async () => snapshot } as any);
    const response = await controller.snapshot('sample', 'test', { set: jest.fn() } as any);
    const payload = presentApiResponse(response);
    const pieceSummary = { totalUnits: 2, groups: [{ name: null, qty: 2 }] };
    expect(payload.pieceSummary).toEqual(pieceSummary);
    if (mode === 'total') expect(payload).toEqual({ ...snapshot, pieceSummary });
    else expect(payload).toMatchObject({
      reportAmounts: { customerProjectTotal: 124.01 },
      pieces: [{ customerSubtotal: '110.66', regularCustomerSubtotal: '140.18' }],
    });
    expect(JSON.stringify(snapshot)).toBe(original);
  });
});
