import { Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { reconcileStripeProcessingCost } from '@/payments/processing-costs';
import {
  buildInstallationProcessingShare, freezeProcessingCostSnapshot, singleProcessingComponent, withInstallationProcessingShare,
} from '@/payments/processing-cost-snapshot';
import { attachLedgerStore } from '@/payments/testing/ledger-store';
import { reconcileCompanyProfit } from './company-profit-ledger';

const decimal = (amount: number) => new Prisma.Decimal(amount);
function ledger<T extends { id: number; payments: unknown[] }>(estimate: T, chargeIds: string[]) {
  const captures = chargeIds.map(stripeChargeId => ({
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
  const store = attachLedgerStore(tx, () => estimate.payments);
  return { tx, captures, ...store, estimate, run: () => reconcileCompanyProfit(tx, estimate.id) };
}

async function fixture(mixed = false) {
  const payments = ['INSTALLATION_DEPOSIT', 'INSTALLMENT'].map((type, index) => ({
    id: index + 1, idEst: 7, type, sequence: 1, status: 'PAID', baseAmount: decimal(index ? 1000 : 250),
    creditTransferred: decimal(0),
  }));
  const f = ledger({
    id: 7, payments, dealerModeSnapshot: 'EXTERNAL', totalPayable: decimal(1000), materialRevisions: [],
    order: { id: 8, saleSubtotal: decimal(1000), rate: decimal(700), rateReal: decimal(600) },
    paymentPlanSnapshot: { version: 1, definition: defaultPlan, installationCanceled: true },
    installationJob: { status: 'CANCELED' },
  }, mixed ? ['ch_deposit'] : ['ch_deposit', 'ch_material']);
  const { receipts, captures, tx } = f;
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
  return f;
}

describe('Material-first profit recognition', () => {
  async function project(internal = false, tax = 0) {
    const quote = { id: 4, version: 1, status: 'APPROVED', total: internal ? '9000' : '10000',
      providerCostSnapshot: { schema: 1, total: '8000' } };
    const share = buildInstallationProcessingShare({ quote, dealerAdditions: internal ? '1000' : '0' });
    const charges = [
      { stripeChargeId: 'ch_deposit', material: 0, installation: 250 },
      { stripeChargeId: 'ch_order', material: 9750 + tax * 0.5, installation: 0 },
      { stripeChargeId: 'ch_release', material: 250 + tax * 0.5, installation: 7750 - tax * 0.1 },
      { stripeChargeId: 'ch_complete', material: 0, installation: 2000 + tax * 0.1 },
    ];
    const paid = internal ? charges.slice(0, 1) : charges;
    const payments = paid.map(({ material, installation }, index) => ({
      id: index + 1, idEst: 7, type: index ? 'INSTALLMENT' : 'INSTALLATION_DEPOSIT', installationJobId: 3,
      sequence: index || 1, status: 'PAID', baseAmount: decimal(material + installation), creditTransferred: decimal(0),
    }));
    const order = { id: 8, saleSubtotal: decimal(10000), rate: decimal(7000), rateReal: decimal(6000) };
    const f = ledger({
      id: 7, idUser: 9, payments, dealerModeSnapshot: internal ? 'INTERNAL' : 'EXTERNAL', materialRevisions: [],
      totalPayable: decimal(10000 + tax), customerTotalPayable: decimal(10000 + tax), taxAmount: decimal(tax),
      order: internal ? null : order,
      installationJob: { id: 3, status: 'MATERIAL_PAYMENT_PENDING', quotes: [quote] },
      paymentPlanSnapshot: { version: 1, installationCanceled: false, definition: { ...defaultPlan, withInstallation: [
        { milestone: 'ORDER', basis: 'PROJECT', percent: 50 },
        { milestone: 'RELEASE', basis: 'PROJECT', percent: 40 },
        { milestone: 'COMPLETE', basis: 'PROJECT', percent: 10 },
      ] } },
    }, paid.map(c => c.stripeChargeId));
    if (internal) f.tx.companyProfitOrder.findUnique = async () => ({
      materialImpactBps: 4000, authenticYadrielBps: 6000, dealerUserId: 9,
    });
    for (const [index, { stripeChargeId, material, installation }] of paid.entries()) {
      const { id, baseAmount } = payments[index];
      const components = withInstallationProcessingShare({
        ...singleProcessingComponent('material', String(material)), installation: installation.toFixed(2),
        allocationPolicy: 'MATERIAL_FIRST', allocationJobId: 3,
      }, share);
      f.receipts.push({ id, paymentId: id, stripeChargeId, currency: 'usd', amount: baseAmount,
        baseAmount, surchargeAmount: decimal(0), processingCostSnapshot: freezeProcessingCostSnapshot({
          baseAmount, totalAmount: baseAmount, surchargeAmount: '0.00', processingComponents: components,
        }) });
      await reconcileStripeProcessingCost(f.tx, {} as Stripe, {
        id: stripeChargeId, amount_captured: (material + installation) * 100, currency: 'usd',
        balance_transaction: { id: 'txn_' + stripeChargeId, fee: 0, currency: 'usd' },
      } as Stripe.Charge, []);
    }
    return { ...f, order };
  }

  it('recognizes the $4,000 material margin only on the two installments covering material', async () => {
    const f = await project();
    await f.run();
    expect(f.captures).toMatchObject([
      { status: 'SETTLED', material: '0.00', installation: '50.00', evidence: { materialPrincipal: '0.00' } },
      { status: 'SETTLED', material: '3900.00', installation: '0.00', evidence: { materialPrincipal: '9750.00' } },
      { status: 'SETTLED', material: '100.00', installation: '1550.00', evidence: { materialPrincipal: '250.00' } },
      { status: 'SETTLED', material: '0.00', installation: '400.00', evidence: { materialPrincipal: '0.00' } },
    ]);
  });

  it('collects $10,700 including sales tax but recognizes only $10,000 less $6,000 of factory cost', async () => {
    const f = await project(false, 700);
    await f.run();
    expect(f.captures).toMatchObject([
      { material: '0.00' },
      { status: 'SETTLED', material: '3775.70', evidence: { materialGross: '10700.00', materialPrincipal: '10100.00' } },
      { status: 'SETTLED', material: '224.30', evidence: { materialPrincipal: '600.00' } },
      { material: '0.00' },
    ]);
  });

  it('defers both company and dealer deposit margins until conversion and recognizes them once', async () => {
    const f = await project(true);
    await f.run();
    expect(f.captures[0]).toMatchObject({ status: 'PROVISIONAL', reason: 'ORDER_PENDING',
      material: '0.00', installation: '0.00', impactPlus: '0.00', dealer: '0.00' });
    f.estimate.order = f.order;
    await f.run();
    await f.run();
    expect(f.captures[0]).toMatchObject({ status: 'SETTLED', material: '0.00',
      installation: '25.00', impactPlus: '25.00', dealer: '25.00' });
    expect(f.tx.companyProfitEntry.create).toHaveBeenCalledTimes(2);
  });

  it('does not release a deposit margin removed by the approved remeasurement', async () => {
    const f = await project(true);
    f.estimate.order = f.order;
    Object.assign(f.estimate.installationJob.quotes[0], { id: 5, version: 2, providerCostSnapshot: { schema: 1, total: '9000' } });
    await f.run();
    expect(f.captures[0]).toMatchObject({ status: 'PROVISIONAL', reason: 'INSTALLATION_REVIEW',
      material: '0.00', installation: '0.00', impactPlus: '0.00', dealer: '0.00' });
  });

  it('never distributes a retained deposit even if a materials-only order follows cancellation', async () => {
    const f = await project(true);
    f.estimate.installationJob.status = 'CANCELED';
    f.estimate.paymentPlanSnapshot.installationCanceled = true;
    await f.run();
    f.estimate.order = f.order;
    await f.run();
    expect(f.captures[0]).toMatchObject({ status: 'SETTLED', evidence: { retainedInstallationDeposit: true },
      material: '0.00', installation: '0.00', impactPlus: '0.00', dealer: '0.00' });
    expect(f.tx.companyProfitEntry.create).toHaveBeenCalledTimes(1);
  });
});

describe('Material profit with account credit transferred before the split', () => {
  it('deducts each lot on its own receipt, preserving fees, service amounts and the retained deposit', async () => {
    const f = await fixture();
    const payment = f.estimate.payments[1];
    // Another charge on the same installment includes $100 material, $100 permit and 3% surcharge.
    const stripeChargeId = 'ch_extra';
    f.captures.push({ ...f.captures[1], stripeChargeId });
    f.receipts.push({ id: 3, paymentId: payment.id, stripeChargeId, currency: 'usd',
      amount: decimal(206), baseAmount: decimal(200), surchargeAmount: decimal(6),
      processingCostSnapshot: freezeProcessingCostSnapshot({ baseAmount: '200', totalAmount: '206', surchargeAmount: '6',
        processingComponents: { ...singleProcessingComponent('material', '100'), permit: '100.00' } }),
    });
    await reconcileStripeProcessingCost(f.tx, {} as Stripe, {
      id: stripeChargeId, amount_captured: 20600, currency: 'usd',
      balance_transaction: { id: 'txn_extra', fee: 800, currency: 'usd' },
    } as Stripe.Charge, []);
    f.estimate.totalPayable = f.estimate.order.saleSubtotal = decimal(1050);
    payment.creditTransferred = decimal(50);
    const lots = [20, 30].map(amount => ({ receiptId: 3, receipt: { paymentId: payment.id },
      amount: decimal(amount), returned: decimal(0), available: decimal(0), frozen: false }));
    f.tx.creditLot = { findMany: async () => lots };
    await f.run();
    expect(f.captures[0]).toMatchObject({ material: '0.00', evidence: { retainedInstallationDeposit: true } });
    expect(f.captures[1]).toMatchObject({ status: 'SETTLED', evidence: { materialPrincipal: '1000.00' } });
    expect(f.captures[2]).toMatchObject({ status: 'SETTLED', evidence: { materialPrincipal: '50.00',
      materialCreditTransferred: '50.00', materialProcessingCost: '1.00', retainedMaterialSurcharge: '3.00' } });
    const total = (key: keyof typeof f.captures[number]) =>
      f.captures.reduce((sum, row) => sum.add(row[key]), decimal(0)).toFixed(2);
    // $1,050 sale - $600 factory - $30 and $1 net processing, split 40/60 then 60/40.
    expect(['material', 'impactPlus', 'yadriel', 'anthony'].map(key => total(key as keyof typeof f.captures[number])))
      .toEqual(['419.00', '167.60', '150.84', '100.56']);

    lots.forEach(lot => { lot.frozen = true; });
    f.allocations.push({ receiptId: 3, refundId: 're_external', amount: decimal(75), baseAmount: decimal(75) });
    f.refunds.push({ id: 're_external', status: 'pending' });
    await f.run();
    expect(f.captures[2]).toMatchObject({ reason: 'REFUND_PENDING' });
    expect(total('material')).toBe('419.00');
    f.refunds[0].status = 'failed';
    await f.run();
    expect(total('material')).toBe('419.00');
  });

  it('keeps an unverifiable transfer under review instead of assuming the excess was credited', async () => {
    const f = await fixture();
    f.estimate.payments[1].creditTransferred = decimal(50);
    f.tx.creditLot = { findMany: async () => [] };
    await f.run();
    expect(f.captures[1]).toMatchObject({ status: 'PROVISIONAL', reason: 'MATERIAL_REVIEW', material: '0.00' });
  });
});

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
