import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { installationDisplayAmounts, installationSummaryAmounts } from './installation-display-amounts';
import { presentInstallationPricing } from './installation-pricing.interceptor';

const bucket = (before: string, discount: string, total: string) => ({ before, discount, total });
const discount = {
  installation: bucket('762.34', '12.31', '750.03'),
  permit: bucket('1500.00', '10.01', '1489.99'),
  city: bucket('75.00', '3.23', '71.77'),
};
const line = (serviceId: number, origin: string, adjustedAmount: string) =>
  ({ serviceId, origin, serviceNameSnapshot: 'Service ' + serviceId, adjustedAmount, occurrences: 1 });
const quote = {
  id: 7, version: 2, status: 'PENDING_CUSTOMER_APPROVAL', total: '762.34', installationSurcharge: '50.00',
  baseSubtotal: '582.34', adjustedSubtotal: '682.34', profileNameSnapshot: 'Retail',
  providerCostSnapshot: { schema: 1, total: '700.44' },
  lines: [line(1, 'AUTO', '580.00'), line(1, 'FIELD_ADDED', '22.34'),
    line(2, 'USER_SELECTED', '50'), line(2, 'FIELD_ADDED', '30')],
  serviceMinimumsSnapshot: [{ serviceId: 1, adjustment: '10' }, { serviceId: 2, adjustment: '20' }],
};
const job = {
  id: 19, estimateId: 9, status: 'CUSTOMER_APPROVAL_PENDING', payments: [],
  manualDiscountSummary: discount, permit: { permitFeeSnapshot: '1500', cityFee: '75' },
  quotes: [quote, { ...quote, id: 6, version: 1, status: 'APPROVED', total: '802.34' }],
  estimate: { idUser: 7 },
};
const summary = { installationTotal: '762.34', permitIncluded: true, permitFee: '1500', cityFee: '75' };
const projected = {
  installationBase: '590.00', installationDiscount: '12.31', installationTotal: '750.03',
  permitFee: '1489.99', cityFee: '71.77', total: '2311.79',
};

describe('installation amounts for the current viewer', () => {
  it.each(['admin', 'operator', 'client', 'dealer'] as const)('uses saved minimums and counts the surcharge once for %s', role => {
    const viewer = { id: 7, role: { name: role } };
    const detail = presentApiResponse(presentInstallationPricing(job, viewer), viewer);
    expect(detail.installationAmounts).toEqual(projected);
    expect(detail.quotes[0].additionalServices).toEqual([
      { serviceId: 1, name: 'Service 1', amount: '22.34' },
      { serviceId: 2, name: 'Service 2', amount: '100.00' },
    ]);
    if (role === 'admin') {
      expect(detail.quotes[0]).toMatchObject({ companyGrossMargin: '61.90', profileIncrease: '100.00' });
      expect(detail.quotes[1].companyGrossMargin).toBe('101.90');
    } else {
      for (const row of detail.quotes) {
        expect(row).not.toHaveProperty('companyGrossMargin');
        expect(row).not.toHaveProperty('profileIncrease');
        expect(row).not.toHaveProperty('providerCostSnapshot');
      }
    }
  });

  it('preserves the distinction between zero, pending and excluded permit fees', () => {
    expect(installationDisplayAmounts({ ...job, permit: { ...job.permit, cityFee: null } }))
      .toEqual({ ...projected, cityFee: null, total: '2240.02' });
    expect(installationDisplayAmounts({ ...job, permit: null }))
      .toEqual({ ...projected, permitFee: null, cityFee: null, total: '750.03' });
    expect(installationDisplayAmounts({ ...job, manualDiscountSummary: null,
      permit: { permitFeeSnapshot: '0', cityFee: '0' } }))
      .toMatchObject({ permitFee: '0.00', cityFee: '0.00', total: '762.34' });
    expect(installationDisplayAmounts({ ...job, quotes: [] }))
      .toMatchObject({ installationBase: null, installationTotal: null, total: null });
  });

  it.each([{ status: 'CANCELED' }, { canceledAt: '2026-10-21' }])('keeps historical fees on cancellation %j', cancellation => {
    expect(installationDisplayAmounts({ ...job, ...cancellation })).toEqual({
      installationBase: null, installationTotal: null, installationDiscount: '0.00',
      permitFee: '1500.00', cityFee: '75.00', total: null,
    });
  });

  it('uses the separately selected order summary and preserves unknown amounts', () => {
    expect(installationSummaryAmounts({ ...summary, installationTotal: null, cityFee: null }, discount))
      .toEqual({ installationTotal: null, permitFee: '1489.99', cityFee: null });
    const order = { idEst: 9, estimate: { installationSummary: summary, manualDiscountSummary: discount } };
    const operator = { id: 2, role: { name: 'operator' as const } };
    const response = presentApiResponse(order, operator, true);
    expect(response.estimate.installationSummary.amounts)
      .toEqual({ installationTotal: '750.03', permitFee: '1489.99', cityFee: '71.77' });
    expect(response.estimate).not.toHaveProperty('quotes');
    expect(summary).not.toHaveProperty('amounts');
  });

  it('cannot reveal a private payer discount through a derived installation total', () => {
    const estimate = {
      idUser: 7, dealerNetworkSnapshot: {
        version: 1, billingIndex: 0, billingAccountId: 5, payerType: 'ACCOUNT_OWNER', billingTaxRate: '0',
        nodes: [{ id: 5, level: 'DEALER', mode: 'EXTERNAL' }, { id: 7, level: 'SUBDEALER', mode: 'EXTERNAL' }],
      },
    };
    const detail = { ...job, estimate, installationAmounts: projected };
    const dealer = (id: number) => ({ id, role: { name: 'dealer' as const } });
    const result = presentApiResponse(detail, dealer(7));
    expect(result.manualDiscountSummary).toBeNull();
    expect(result.installationAmounts).toMatchObject({
      installationDiscount: '0.00', installationTotal: '762.34', permitFee: '1500.00', cityFee: '75.00', total: '2337.34',
    });
    expect(presentApiResponse(detail, dealer(5)).installationAmounts).toEqual(projected);
    expect(presentApiResponse(detail)).not.toHaveProperty('installationAmounts');
  });
});
