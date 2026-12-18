import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { buildInstallationDepositSummary } from './installation-deposit-summary';

const admin = { id: 1, role: { name: 'admin' as const } };
const deposit = { type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250.00', surchargeAmount: '7.50' };
const detail = {
  estimateId: 1, status: 'MEASUREMENT_SCHEDULING', quotes: [], estimate: { idUser: 7 },
  canCancelPaidInstallation: true, paidInstallationCancellationBlock: null, payments: [deposit],
};

describe('installation deposit display', () => {
  it.each(['admin', 'operator'] as const)('keeps net principal separate from reviewed credits for %s', name => {
    const payments = [
      { ...deposit, netPaidBaseAmount: '199.94', refundCreditAmount: '50.00' },
      { ...deposit, baseAmount: '0.06', surchargeAmount: '0.01' },
      { ...deposit, type: 'MATERIAL', baseAmount: '1500.00' },
    ];
    const result = buildInstallationDepositSummary({ ...detail, payments }, { id: 1, role: { name } });
    expect(result).toEqual({
      canCancelPaidInstallation: true,
      depositSummary: {
        netDeposit: '200.00', depositCredited: '250.00', installationCredited: '0.00',
        hasDepositCredit: true, hasNetDeposit: true,
      },
    });
  });

  it('keeps the additional zero-balance check without treating fees or unpaid attempts as credits', () => {
    const payment = { type: 'INSTALLATION', status: 'PENDING', baseAmount: '900', refundCreditAmount: '40' };
    const check = (balance: typeof payment & { netPaidBaseAmount?: string }) =>
      buildInstallationDepositSummary({ ...detail, payments: [deposit, balance] }, admin);
    expect(check(payment).canCancelPaidInstallation).toBe(true);
    expect(check({ ...payment, status: 'REFUNDED', netPaidBaseAmount: '0' })).toMatchObject({
      canCancelPaidInstallation: false, depositSummary: { installationCredited: '40.00' },
    });
    expect(check({ ...payment, netPaidBaseAmount: '0.01', refundCreditAmount: '0' }).canCancelPaidInstallation).toBe(false);
  });

  it('never reopens a denied cancellation or reports a waived or refunded deposit as retained', () => {
    expect(buildInstallationDepositSummary({ ...detail, canCancelPaidInstallation: false }, admin).canCancelPaidInstallation).toBe(false);
    expect(buildInstallationDepositSummary({ ...detail, paidInstallationCancellationBlock: 'OPEN_CHECKOUT' }, admin).canCancelPaidInstallation).toBe(false);
    expect(buildInstallationDepositSummary({ ...detail, payments: [] }, admin)).toMatchObject({
      canCancelPaidInstallation: false, depositSummary: { hasDepositCredit: false, hasNetDeposit: false, netDeposit: '0.00' },
    });
    const refunded = { ...deposit, status: 'REFUNDED', netPaidBaseAmount: '0', refundCreditAmount: '250' };
    const result = presentApiResponse({
      ...detail, payments: [refunded], canCancelPaidInstallation: false, paidInstallationCancellationBlock: 'DEPOSIT_REFUNDED',
    }, admin);
    expect(result).toMatchObject({
      canCancelPaidInstallation: false, paidInstallationCancellationBlock: 'DEPOSIT_REFUNDED',
      depositSummary: { hasDepositCredit: true, hasNetDeposit: false, netDeposit: '0.00' },
    });
  });

  it('computes only the indicators visible after account filtering', () => {
    const networkJob = {
      ...detail, estimate: {
        ...detail.estimate, priceT: '1250', customerPriceT: '1400', networkBillingPriceT: '1000',
        dealerNetworkSnapshot: {
          version: 1, billingAccountId: 5, billingIndex: 0, payerType: 'ACCOUNT_OWNER', billingTaxRate: '0',
          nodes: [{ id: 5, level: 'DEALER', mode: 'EXTERNAL' }, { id: 7, level: 'SUBDEALER', mode: 'EXTERNAL' }],
        },
      },
    };
    const dealer = (id: number) => ({ id, role: { name: 'dealer' as const } });
    const owner = presentApiResponse(networkJob, dealer(7));
    expect(owner.payments[0]).not.toHaveProperty('baseAmount');
    expect(owner.depositSummary).toEqual({ hasDepositCredit: false, hasNetDeposit: false });
    for (const response of [
      presentApiResponse(networkJob, dealer(5)),
      presentApiResponse(detail, { id: 7, role: { name: 'client' } }),
    ]) {
      expect(response.depositSummary).toEqual({ hasDepositCredit: true, hasNetDeposit: true });
      expect(response.canCancelPaidInstallation).toBe(false);
    }
  });
});
