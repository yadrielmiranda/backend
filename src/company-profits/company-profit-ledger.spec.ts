import { Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { reconcileStripeProcessingCost } from '@/payments/processing-costs';
import { freezeProcessingCostSnapshot, singleProcessingComponent } from '@/payments/processing-cost-snapshot';
import { attachLedgerStore } from '@/payments/testing/ledger-store';
import { reconcileCompanyProfit } from './company-profit-ledger';

const decimal = (amount: number) => new Prisma.Decimal(amount);
async function fixture(mixed = false) {
  const payments = ['INSTALLATION_DEPOSIT', 'INSTALLMENT'].map((type, index) => ({
    id: index + 1, idEst: 7, type, sequence: 1, status: 'PAID', baseAmount: decimal(index ? 1000 : 250),
  }));
  const estimate = {
    id: 7, payments, dealerModeSnapshot: 'EXTERNAL', totalPayable: decimal(1000), materialRevisions: [],
    order: { id: 8, saleSubtotal: decimal(1000), rate: decimal(700), rateReal: decimal(600) },
    paymentPlanSnapshot: { version: 1, definition: defaultPlan, installationCanceled: true },
    installationJob: { status: 'CANCELED' },
  };
  const captures = (mixed ? ['ch_deposit'] : ['ch_deposit', 'ch_material']).map(stripeChargeId => ({
    stripeChargeId, estimateId: 7, revision: 0, material: 0, dealer: 0, subdealer: 0, installation: 0,
    impactPlus: 0, yadriel: 0, anthony: 0,
  }));
  const tx: any = {
    $queryRaw: jest.fn(async () => []),
    payment: {},
    estimate: { findUnique: async () => estimate, findUniqueOrThrow: async () => estimate,
      update: async ({ data }) => Object.assign(estimate, data) },
    companyProfitEnrollment: { findUnique: async () => null },
    companyProfitOrder: { findUnique: async () => ({ materialImpactBps: 4000, authenticYadrielBps: 6000 }) },
    companyProfitCapture: { findMany: async () => captures,
      update: async ({ where, data }) => Object.assign(captures.find(c => c.stripeChargeId === where.stripeChargeId), data) },
    companyProfitEntry: { create: jest.fn() },
  };
  const { receipts } = attachLedgerStore(tx, () => payments);
  for (const { id, baseAmount } of payments) {
    const amount = baseAmount.toFixed(2);
    receipts.push({
      id, paymentId: id, stripeChargeId: captures[mixed ? 0 : id - 1].stripeChargeId,
      currency: 'usd', amount: baseAmount, baseAmount, surchargeAmount: decimal(0),
      processingCostSnapshot: freezeProcessingCostSnapshot({ baseAmount: amount, totalAmount: amount,
        surchargeAmount: '0.00', processingComponents: singleProcessingComponent('material', amount) }),
    });
  }
  for (const { stripeChargeId } of captures) {
    const captured = receipts.filter(r => r.stripeChargeId === stripeChargeId)
      .reduce((sum, r) => sum + Number(r.amount) * 100, 0);
    await reconcileStripeProcessingCost(tx, {} as Stripe, {
      id: stripeChargeId, amount_captured: captured, currency: 'usd',
      balance_transaction: { id: 'txn_' + stripeChargeId, fee: captured * 0.03, currency: 'usd' },
    } as Stripe.Charge, []);
  }
  return { tx, captures, receipts, run: () => reconcileCompanyProfit(tx, 7) };
}

describe('Company profit after cancellation of a paid installation request', () => {
  it('recognizes only the material sale and its fee even when the deposit was frozen as material', async () => {
    const f = await fixture();
    const before = JSON.stringify(f.receipts);
    await f.run();
    await f.run();
    expect(f.captures[0]).toMatchObject({
      status: 'SETTLED', material: '0.00', installation: '0.00', dealer: '0.00', subdealer: '0.00',
      impactPlus: '0.00', yadriel: '0.00', anthony: '0.00',
      evidence: { retainedInstallationDeposit: true, materialPrincipal: '0.00', materialProcessingCost: '0.00' },
    });
    expect(f.captures[1]).toMatchObject({ status: 'SETTLED', material: '370.00',
      evidence: { materialPrincipal: '1000.00', materialProcessingCost: '30.00' } });
    expect(f.tx.companyProfitEntry.create).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.receipts)).toBe(before);
  });

  it('keeps a mixed deposit and installment capture provisional without allocating earnings', async () => {
    const f = await fixture(true);
    await f.run();
    expect(f.captures[0]).toMatchObject({ status: 'PROVISIONAL', reason: 'RECEIPT_REVIEW', material: '0.00',
      installation: '0.00', impactPlus: '0.00', yadriel: '0.00', anthony: '0.00' });
  });
});
