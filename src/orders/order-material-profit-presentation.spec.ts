import { defaultPlan, planRows } from '@/payment-plans/payment-plan';
import { buildPaymentSchedule } from '@/payment-plans/payment-schedule';
import { dealerCompanyMaterialProfit, materialProfitPresentation } from '@/common/material-profit-presentation';

const plans = ['REAL_PROFIT', 'EXPECTED_PROFIT', 'DEALER_MARKUP'] as const;
function run(basis: typeof plans[number], options: { materialPaid?: boolean; processingPending?: boolean; markupSubdealer?: boolean } = {}) {
  const amounts = { material: '1000.00', installation: '300.00', permit: '0.00', city: '0.00' };
  const snapshot = { version: 1 as const, name: 'Saved plan', planId: 1, definition: defaultPlan };
  const rows = planRows(snapshot, amounts, true);
  const estimate = {
    status: { name: 'Ordered' }, units: 1, dealerModeSnapshot: 'INTERNAL',
    customerTotalPayable: '1000.00', totalPayable: '1000.00',
    order: { status: { name: 'Pending' } },
    materialProcessingCostPending: Boolean(options.processingPending),
    paymentPlanSnapshot: { ...snapshot, locked: { amounts, rows, at: '2026-11-01' } },
    installationJob: { status: 'MATERIAL_PAID', quotes: [{ status: 'APPROVED', total: '300.00' }], permit: null },
    payments: rows.map(row => ({
      type: 'INSTALLMENT', sequence: row.sequence, baseAmount: row.amount,
      status: options.materialPaid && row.milestone === 'ORDER' ? 'PAID' : 'PENDING',
    })),
  };
  const dollars = { amount: '74.54', status: 'CALCULATED' as const };
  const earnings = { ...dollars, planId: 1, planName: 'Saved plan', label: '', basis, percent: '50' };
  const result = materialProfitPresentation({
    dealerEarnings: earnings,
    subdealerEarnings: { ...earnings, basis: options.markupSubdealer ? 'DEALER_MARKUP' : 'AVAILABLE_PROFIT' },
    materialProfits: {
      expectedProfit: '0.00', realProfit: '164.67', netProfitD: '70.00',
      processingCost: '15.60', processingCostStatus: 'CONFIRMED', netRealProfit: '149.07',
      authenticExpectedProfit: '-74.54', authenticRealProfit: '74.53',
    },
  }, {
    version: 1, members: [
      { userId: 1, username: 'dealer', level: 'DEALER', mode: 'INTERNAL', material: dollars, total: dollars, services: dollars },
      { userId: 2, username: 'subdealer', level: 'SUBDEALER', mode: options.markupSubdealer ? 'EXTERNAL' : 'INTERNAL', material: dollars, total: dollars, services: dollars },
    ],
    company: { materialExpected: dollars, materialReal: dollars, installation: dollars, expectedTotal: dollars },
  }, estimate);
  return { result, schedule: buildPaymentSchedule(estimate) };
}

describe('Order material profit presentation', () => {
  it.each(plans)('retains amounts and applies the notice only where fees can affect %s', basis => {
    const { result } = run(basis);
    expect(result.materialProfits).toMatchObject({ materialProvisionalReason: 'MATERIAL_BALANCE', authenticRealProfit: '74.53' });
    expect(result.dealerEarnings?.amount).toBe('74.54');
    const expected = basis === 'REAL_PROFIT' ? 'MATERIAL_BALANCE' : undefined;
    expect(result.dealerEarnings?.materialProvisionalReason).toBe(expected);
    expect(result.subdealerEarnings?.materialProvisionalReason).toBe(expected);
    expect(result.networkProfitBreakdown?.members[1].materialProvisionalReason).toBe(expected);
    expect(result.networkProfitBreakdown?.company.expectedMaterialProvisionalReason).toBe(expected);
  });

  it('does not mark an external subdealer markup provisional when the dealer shares real profit', () => {
    const { result } = run('REAL_PROFIT', { markupSubdealer: true });
    expect(result.dealerEarnings?.materialProvisionalReason).toBe('MATERIAL_BALANCE');
    expect(result.subdealerEarnings?.materialProvisionalReason).toBeUndefined();
    expect(result.networkProfitBreakdown?.members[1].materialProvisionalReason).toBeUndefined();
  });

  it('does not use an installation-only balance, but still flags an unconfirmed materials fee', () => {
    const paid = run('REAL_PROFIT', { materialPaid: true });
    expect(paid.schedule?.balance).toBe('300.00');
    expect(paid.result.materialProfits?.materialProvisionalReason).toBeUndefined();
    expect(paid.result.dealerEarnings?.materialProvisionalReason).toBeUndefined();
    const pending = run('REAL_PROFIT', { materialPaid: true, processingPending: true });
    expect(pending.result.materialProfits?.materialProvisionalReason).toBe('PROCESSING_COST');
    expect(pending.result.dealerEarnings?.materialProvisionalReason).toBe('PROCESSING_COST');
  });
});

describe('Company materials on a direct dealer sale', () => {
  const plan = { version: 2, planId: 1, revision: 1, name: 'Sales', basis: 'REAL_PROFIT', percent: '25' };
  const sale = {
    idUser: 31, dealerModeSnapshot: 'INTERNAL', dealerEarningsPlanSnapshot: plan,
    customerPriceT: '1000.00', priceT: '900.00', rateT: '850.00', materialProcessingCost: '20.00',
    order: { saleSubtotal: '1000.00', rate: '850.00', rateReal: '900.00' },
  };

  it.each([['900.00', '60.00'], ['980.00', '0.00'], ['1000.00', '-15.00']])(
    'uses the retained real profit for factory cost %s', (rateReal, companyShare) => {
      const estimate = { ...sale, order: { ...sale.order, rateReal } };
      expect(dealerCompanyMaterialProfit(estimate, 31, null)).toEqual({
        material: { amount: companyShare, status: 'CALCULATED' }, materialProvisionalReason: null,
      });
    },
  );

  it('keeps missing real cost and unconfirmed fees pending', () => {
    expect(dealerCompanyMaterialProfit({ ...sale, order: { ...sale.order, rateReal: null } }, 31, null)?.material)
      .toEqual({ amount: null, status: 'PENDING_REAL_COST' });
    expect(dealerCompanyMaterialProfit({ ...sale, materialProcessingCostPending: true }, 31, null)?.material)
      .toEqual({ amount: null, status: 'PENDING_COST' });
  });

  it('requires the current root, the sale owner and valid real-profit terms on the sale', () => {
    for (const terms of [null, { ...plan, revision: -1 }, { ...plan, percent: '0' },
      { ...plan, basis: 'DEALER_MARKUP' }, { ...plan, basis: 'EXPECTED_PROFIT' }]) {
      expect(dealerCompanyMaterialProfit({ ...sale, dealerEarningsPlanSnapshot: terms }, 31, null)).toBeUndefined();
    }
    expect(dealerCompanyMaterialProfit(sale, 32, null)).toBeUndefined();
    expect(dealerCompanyMaterialProfit(sale, 31, 7)).toBeUndefined();
    expect(dealerCompanyMaterialProfit(sale, 31)).toBeUndefined();
    expect(dealerCompanyMaterialProfit({ ...sale, dealerModeSnapshot: 'EXTERNAL' }, 31, null)).toBeUndefined();
  });
});
