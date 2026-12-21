import Decimal from 'decimal.js';
import { PaymentType } from '@prisma/client';
import { EstimatesService } from './estimates.service';
import { estimateLifecycleAction } from './estimate-lifecycle-policy';
import { BadRequestException } from '@nestjs/common';
import { EstimatePieceCalculatorService, EstimatePieceDimensionsNotAllowedException } from './calculation/estimate-piece-calculator.service';
import { PaymentsService } from '@/payments/payments.service';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import {
  buildPaymentSchedule,
  installmentContext,
} from '@/payment-plans/payment-schedule';
import { withAgreementTransaction } from '@/contracts/agreement-content';
import { applyNetworkPricing } from '@/dealer-network/dealer-network';

const dealer: any = { id: 7, role: { name: 'dealer' } };

describe('private estimate lifecycle actions', () => {
  const draft = { idUser: 7, status: { name: 'Active' }, payments: [], order: null, materialRevisions: [] };
  const canceled = { ...draft, status: { name: 'Canceled' } };
  it('reflects access, status, order and active material revisions', () => {
    for (const name of ['admin', 'operator']) {
      expect(estimateLifecycleAction(draft, { id: 9, role: { name } } as any)).toBe('cancel');
    }
    for (const actor of [{ ...dealer, id: 8 }, { id: 7, role: { name: 'client' } }]) {
      expect(estimateLifecycleAction(draft, actor)).toBeNull();
    }
    expect(estimateLifecycleAction({ ...draft, status: { name: 'Expired' } }, dealer)).toBe('cancel');
    expect(estimateLifecycleAction(canceled, dealer)).toBe('reactivate');
    expect(estimateLifecycleAction({ ...canceled, promotionLockedAt: new Date() }, dealer)).toBeNull();
    for (const row of [draft, canceled]) {
      expect(estimateLifecycleAction({ ...row, order: { id: 1 } }, dealer)).toBeNull();
      expect(estimateLifecycleAction({ ...row, materialRevisions: [{ id: 3 }] }, dealer)).toBeNull();
    }
  });
  it.each([
    { status: 'PAID' }, { status: 'REFUNDED' }, { paidAt: '2026-09-01' }, { netPaidBaseAmount: '1' },
    { refundedAmount: '10' }, { refundCreditAmount: '2' }, { refundReviewPending: true },
    { status: 'PENDING', _count: { receipts: 1 } }, { stripePaymentIntentId: 'pi_pending' },
  ])('suppresses both actions for history or unresolved payment %j', payment => {
    for (const row of [draft, canceled]) {
      expect(estimateLifecycleAction({ ...row, payments: [payment] }, dealer)).toBeNull();
    }
  });
  it('leaves closing an unpaid checkout to cancellation only', () => {
    const payments = [{ status: 'PENDING', stripeSessionId: 'cs_1' }];
    expect(estimateLifecycleAction({ ...draft, payments }, dealer)).toBe('cancel');
    expect(estimateLifecycleAction({ ...canceled, payments }, dealer)).toBeNull();
  });
});
const plan = {
  version: 1,
  name: 'Half now',
  definition: {
    withoutInstallation: [
      { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
      { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
    ],
  },
};
const session = (status = 'open', payment_status = 'unpaid') => ({
  id: 'cs_1',
  status,
  payment_status,
  amount_total: 10000,
});

// Doble con rollback: los servicios y el calculador de totales son reales.
function fixture() {
  let estimate: any = {
    id: 1,
    number: '190001',
    idUser: 7,
    status: { id: 1, name: 'Active' },
    order: null,
    payments: [],
    pieces: [{ id: 2, qty: 1, mark: 'W1', dealerMarkup: '.2' }],
    materialRevisions: [],
    units: 1,
    totalPayable: '100',
    customerTotalPayable: '120',
    customerTaxRate: '.07',
    dealerModeSnapshot: 'INTERNAL',
    dealerEarningsPlanSnapshot: {
      version: 2, planId: 15, revision: 1, name: 'Saved plan', basis: 'DEALER_MARKUP', percent: '100',
    },
    user: {
      id: 7,
      dealerMode: 'INTERNAL',
      isTaxExempt: false,
      markupOverride: '.15',
      role: { name: 'dealer', markup: '.5' },
    },
  };
  const tx: any = {
    $queryRaw: jest.fn(async () => [{ id: 1 }]),
    estimate: {
      findUnique: jest.fn(async () => estimate),
      findUniqueOrThrow: jest.fn(async () => estimate),
      findFirst: jest.fn(async () => estimate),
      update: jest.fn(async ({ data }) => {
        Object.assign(estimate, data);
        if (data.statusId === 5) estimate.status = { id: 5, name: 'Canceled' };
        if (data.status?.connect) estimate.status = { id: 1, name: 'Active' };
        return estimate;
      }),
    },
    estimateStatus: {
      findUnique: jest.fn(async ({ where }) => ({
        id: where.name === 'Canceled' ? 5 : 1,
        name: where.name,
      })),
    },
    payment: {
      findMany: jest.fn(async () => estimate.payments),
      updateMany: jest.fn(async ({ data }) => {
        estimate.payments.forEach((payment: any) =>
          Object.assign(payment, data),
        );
        return { count: estimate.payments.length };
      }),
    },
    user: { findUnique: jest.fn(async () => estimate.user) },
    product: { findUnique: jest.fn(async () => ({ kind: 'GLAZED_UNIT' })) },
    energyRating: { findMany: jest.fn(async () => []) },
    globalParameter: {
      findUnique: jest.fn(async ({ where }) => ({
        value: where.key === 'SALES_TAX' ? '.08' : 30,
      })),
    },
    piece: { update: jest.fn() },
    pieceMuntin: { deleteMany: jest.fn() },
    estimateAgreement: { findMany: jest.fn(async () => []) },
  };
  tx.$transaction = jest.fn(async (work) => {
    const before = JSON.parse(JSON.stringify(estimate));
    try {
      return await work(tx);
    } catch (error) {
      estimate = before;
      throw error;
    }
  });
  const stripe = {
    checkout: {
      sessions: {
        retrieve: jest.fn(async () => session()),
        expire: jest.fn(async () => session('expired')),
      },
    },
  };
  const payments: any = Object.create(PaymentsService.prototype);
  Object.assign(payments, { prisma: tx, stripe });
  const calculator = new EstimatePieceCalculatorService({} as any, {} as any);
  const calculate = jest
    .spyOn(calculator, 'calculatePieceMetrics')
    .mockImplementation(
      async (input, _markup, _tx, cache) =>
        applyNetworkPricing({
          ...input,
          rate: new Decimal(80),
          price: new Decimal(100),
          customerPrice: new Decimal(120),
          subtotal: new Decimal(100),
          customerSubtotal: new Decimal(120),
          markup: new Decimal('.15'),
          dealerMarkupDecimal: new Decimal('.2'),
          netProfit: new Decimal(20),
          netProfitD: new Decimal(20),
          dpPosPsf: new Decimal(0),
          dpNegPsf: new Decimal(0),
        } as any, cache?.networkSnapshot),
    );
  const logs = { log: jest.fn() };
  const workflow = {
    assertEstimateEditAllowed: jest.fn(),
    refreshUnpaidDealerMeasurements: jest.fn(),
    refreshAfterEstimateChange: jest.fn(),
  };
  const eligible = jest.fn(async () => []);
  const service = new EstimatesService(
    tx,
    logs as any,
    {} as any,
    {} as any,
    calculator,
    {} as any,
    workflow as any,
    {} as any,
    { eligible } as any,
    payments,
  );
  return {
    estimate: () => estimate,
    tx,
    stripe: stripe.checkout.sessions,
    payments,
    service,
    logs,
    workflow,
    calculate,
    eligible,
  };
}

describe('Payment protection across installment retries', () => {
  it.each([
    { netPaidBaseAmount: '0.01' },
    { receipts: [{ id: 10 }] },
    { netPaidBaseAmount: '0', refundedAmount: '100' },
    { refundCreditAmount: '25' },
    { refundReviewPending: true },
    { paidAt: new Date('2026-01-01') },
    { status: 'REFUNDED' },
  ])('protects active and previously expired estimates with history %j', async history => {
    const f = fixture();
    f.estimate().payments = [
      { type: 'INSTALLMENT', status: 'CANCELED', originalBaseAmount: '500' },
      { type: 'INSTALLMENT', status: 'EXPIRED', stripeSessionId: null, ...history },
    ];
    for (const status of ['Active', 'Expired']) {
      f.estimate().status.name = status;
      await expect(f.service.recalculateEstimate(1, dealer)).rejects.toThrow('payment process');
    }
    expect(f.calculate).not.toHaveBeenCalled();
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
  });

  it('keeps cancellation of a first unfunded checkout reversible', async () => {
    const f = fixture();
    f.estimate().payments = [{
      type: 'INSTALLMENT', status: 'CANCELED', stripeSessionId: null,
      originalBaseAmount: '500', baseAmount: '100', netPaidBaseAmount: '0', receipts: [],
    }];
    const result = await f.service.recalculateEstimate(1, dealer);
    expect(result.materialPaymentLocked).toBe(false);
    expect(f.calculate).toHaveBeenCalledTimes(1);
  });

  it('excludes funded retries in the same update that expires unpaid estimates', async () => {
    const f = fixture();
    f.tx.estimate.updateMany = jest.fn();
    await f.service.expireOldActiveEstimatesJob();
    const { where } = f.tx.estimate.updateMany.mock.calls[0][0];
    expect(where).toMatchObject({ order: null, expiresAt: { lt: expect.any(Date) } });
    expect(where.payments.none.OR).toEqual([
      { status: 'PAID' },
      { stripeSessionId: { not: null } },
      {
        type: { in: ['MATERIAL', 'INSTALLMENT'] },
        OR: expect.arrayContaining([
          { status: 'REFUNDED' }, { paidAt: { not: null } }, { receipts: { some: {} } },
          { netPaidBaseAmount: { gt: 0 } }, { creditApplied: { gt: 0 } }, { refundedAmount: { gt: 0 } },
          { refundCreditAmount: { gt: 0 } }, { refundReviewPending: true },
        ]),
      },
    ]);
  });
});

describe('Recalculation dimension errors', () => {
  it.each([[' W-03 ', 'W-03'], ['   ', 'ID #3']])('identifies the failing piece using mark %p', async (mark, label) => {
    const f = fixture();
    f.estimate().pieces.push({
      id: 3, qty: 1, mark, dealerMarkup: '.2', width: '60.125', height: '80',
      prod: { name: 'Sliding Glass Door' }, syst: { name: 'Serie 700' }, conf: { conf: 'OX' },
    });
    // The first piece passes; only the second fails.
    f.calculate.mockResolvedValueOnce({} as any)
      .mockRejectedValueOnce(new EstimatePieceDimensionsNotAllowedException());
    await expect(f.service.recalculateEstimate(1, dealer)).rejects.toMatchObject({
      status: 400,
      message: `Piece ${label} (Sliding Glass Door · Serie 700 · OX · 60.125″ × 80″): the entered dimensions are not allowed. Please review the measurements.`,
    });
    expect(f.calculate).toHaveBeenCalledTimes(2);
    expect(f.tx.piece.update).not.toHaveBeenCalled();
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
  });

  it('preserves other errors', async () => {
    const f = fixture();
    const error = new BadRequestException('Unrelated error');
    f.calculate.mockRejectedValueOnce(error);
    await expect(f.service.recalculateEstimate(1, dealer)).rejects.toBe(error);
  });
});

describe('Estimate cancellation and reactivation', () => {
  it.each(
    ['recalculate', 'reactivate'].flatMap(action =>
      [false, true].map(network => ({ action, network })),
    ),
  )('keeps unpaid estimates editable through $action without capturing a threshold (network: $network)', async ({ action, network }) => {
    const f = fixture(), estimate = f.estimate();
    estimate.paymentPlanSnapshot = {
      ...plan,
      ...(action === 'reactivate' ? {
        locked: { at: 'old', rows: [], effectiveDefinition: plan.definition, materialOnlyUpfrontApplied: true },
        adjustments: [],
      } : {}),
    };
    estimate.payments = [{ id: 35, status: 'CANCELED', stripeSessionId: null, baseAmount: '50.00' }];
    const originalPayments = JSON.parse(JSON.stringify(estimate.payments));
    if (network) {
      Object.assign(estimate.user, { username: 'subdealer', isActive: true, dealerMode: 'EXTERNAL',
        parentDealerId: 1, networkMarkup: '.2', networkTaxRate: '.08' });
      const root = { ...estimate.user, id: 1, username: 'root', parentDealerId: null };
      f.tx.user.findUnique.mockImplementation(async ({ where }: any) => where.id === 1 ? root : estimate.user);
      f.tx.user.findUniqueOrThrow = f.tx.user.findUnique;
    }
    f.tx.globalParameter.findUnique.mockImplementation(async ({ where }: any) => ({
      value: where.key === 'MATERIAL_ONLY_UPFRONT_THRESHOLD' ? '750'
        : where.key === 'SALES_TAX' ? '.08' : 30,
    }));

    if (action === 'reactivate') {
      estimate.status.name = 'Canceled';
      await f.service.reactivateEstimate(1, dealer);
    } else await f.service.recalculateEstimate(1, dealer);

    const saved = f.estimate().paymentPlanSnapshot;
    expect(saved).not.toHaveProperty('materialOnlyUpfront');
    expect(saved).not.toHaveProperty('locked');
    expect(saved).not.toHaveProperty('adjustments');
    expect(f.estimate().payments).toEqual(originalPayments);
    expect(f.tx.payment.updateMany).not.toHaveBeenCalled();
    expect(f.estimate().status.name).toBe('Active');
    expect(f.calculate).toHaveBeenCalled();
    expect(f.tx.globalParameter.findUnique).not.toHaveBeenCalledWith({
      where: { key: 'MATERIAL_ONLY_UPFRONT_THRESHOLD' },
    });
  });

  it.each(['recalculate', 'reactivate'])('%s replaces old network tax with current terms while keeping customer tax', async action => {
    const f = fixture(), estimate = f.estimate();
    Object.assign(estimate.user, { username: 'subdealer', isActive: true, dealerMode: 'EXTERNAL',
      parentDealerId: 1, networkMarkup: '.2', networkTaxRate: '.0825', isTaxExempt: true });
    const root = { ...estimate.user, id: 1, username: 'root', parentDealerId: null, networkTaxRate: null, isTaxExempt: false };
    f.tx.user.findUnique.mockImplementation(async ({ where }: any) => where.id === 1 ? root : estimate.user);
    f.tx.user.findUniqueOrThrow = f.tx.user.findUnique;
    estimate.taxRate = '.01';
    if (action === 'reactivate') {
      estimate.status.name = 'Canceled';
      await f.service.reactivateEstimate(1, dealer);
    } else await f.service.recalculateEstimate(1, dealer);
    expect(f.estimate().taxRate.toString()).toBe('0.0825');
    expect(f.estimate().taxAmount.toString()).toBe('9.9');
    expect(f.estimate().totalPayable.toString()).toBe('129.9');
    expect(f.estimate().customerTaxRate.toString()).toBe('0.07');
    expect(f.estimate().dealerNetworkSnapshot.billingTaxRate).toBe('0.08');
    expect(f.estimate().dealerNetworkSnapshot.nodes[1].taxRate).toBe('0.0825');
  });

  it.each([
    dealer,
    { id: 90, role: { name: 'admin' } },
    { id: 91, role: { name: 'operator' } },
  ])(
    'allows an authorized actor and records the cancellation in the same transaction',
    async (actor) => {
      const f = fixture();
      f.estimate().payments = [
        { id: 1, status: 'PENDING', stripeSessionId: 'cs_1' },
      ];
      await f.service.cancelEstimate(1, actor);
      expect(f.estimate().status.name).toBe('Canceled');
      expect(f.stripe.expire).toHaveBeenCalledWith('cs_1');
      expect(f.estimate().payments[0]).toMatchObject({
        status: 'CANCELED',
        stripeSessionId: null,
      });
      expect(f.logs.log).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: actor.id,
          after: { status: 'Canceled' },
        }),
        f.tx,
      );
      expect(f.tx.estimateAgreement.findMany).not.toHaveBeenCalled();
      await f.service.cancelEstimate(1, actor);
      expect(f.logs.log).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    { id: 8, role: { name: 'dealer' } },
    { id: 7, role: { name: 'client' } },
  ])('rejects unauthorized actors', async (actor) => {
    const f = fixture();
    await expect(f.service.cancelEstimate(1, actor as any)).rejects.toThrow(
      'not found',
    );
    expect(f.stripe.retrieve).not.toHaveBeenCalled();
    expect(f.estimate().status.name).toBe('Active');
  });
  it('rejects an existing order and an unfinished material revision', async () => {
    const f = fixture();
    f.estimate().order = { id: 8 };
    await expect(f.service.cancelEstimate(1, dealer)).rejects.toThrow('order');
    f.estimate().order = null;
    f.estimate().materialRevisions = [{ id: 3 }];
    await expect(f.service.cancelEstimate(1, dealer)).rejects.toThrow(
      'pending material revision',
    );
    expect(f.tx.payment.updateMany).not.toHaveBeenCalled();
  });
  it.each([
    { status: 'PAID' },
    { status: 'REFUNDED' },
    { paidAt: '2026-09-01' },
    { receipts: [{ id: 1 }] },
    { netPaidBaseAmount: '1' },
    { netPaidBaseAmount: '0', refundedAmount: '100' },
    { refundReviewPending: true },
  ])(
    'preserves estimates with money or payment history: %j',
    async (payment) => {
      const f = fixture();
      f.estimate().payments = [{ status: 'CANCELED', ...payment }];
      await expect(f.service.cancelEstimate(1, dealer)).rejects.toThrow(
        'payment or refund history',
      );
      expect(f.estimate().status.name).toBe('Active');
      expect(f.tx.payment.updateMany).not.toHaveBeenCalled();
    },
  );
  it.each([
    session('complete'),
    session('complete', 'paid'),
    session('open', 'paid'),
    { ...session('complete', 'no_payment_required'), amount_total: 0 },
  ])('blocks a completed or processing checkout: %j', async (checkout) => {
    const f = fixture();
    f.estimate().payments = [{ status: 'PENDING', stripeSessionId: 'cs_1' }];
    f.stripe.retrieve.mockResolvedValue(checkout);
    await expect(f.service.cancelEstimate(1, dealer)).rejects.toThrow(
      'completed or is processing',
    );
    expect(f.estimate().status.name).toBe('Active');
    expect(f.stripe.expire).not.toHaveBeenCalled();
  });
  it('fails closed on a Stripe retrieval error and leaves the estimate active', async () => {
    const f = fixture();
    f.estimate().payments = [{ status: 'PENDING', stripeSessionId: 'cs_1' }];
    f.stripe.retrieve.mockRejectedValue(new Error('Stripe unavailable'));
    await expect(f.service.cancelEstimate(1, dealer)).rejects.toThrow(
      'Stripe unavailable',
    );
    expect(f.estimate().status.name).toBe('Active');
    expect(f.logs.log).not.toHaveBeenCalled();
  });
  it('does not cancel when the customer finishes checkout during expiration', async () => {
    const f = fixture();
    f.estimate().payments = [{ status: 'PENDING', stripeSessionId: 'cs_1' }];
    f.stripe.retrieve
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(session('complete', 'paid'));
    f.stripe.expire.mockRejectedValue(new Error('Already complete'));
    await expect(f.service.cancelEstimate(1, dealer)).rejects.toThrow(
      'completed or is processing',
    );
    expect(f.estimate().status.name).toBe('Active');
    expect(f.estimate().payments[0].stripeSessionId).toBe('cs_1');
  });
  it('closes a shared checkout once and accepts a session that expired concurrently', async () => {
    const f = fixture();
    f.estimate().payments = [1, 2].map((id) => ({
      id,
      status: 'PENDING',
      stripeSessionId: 'cs_1',
    }));
    f.stripe.retrieve
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(session('expired'));
    f.stripe.expire.mockRejectedValue(new Error('Already expired'));
    await f.service.cancelEstimate(1, dealer);
    expect(f.stripe.expire).toHaveBeenCalledTimes(1);
    expect(f.estimate().payments.every((p) => p.status === 'CANCELED')).toBe(
      true,
    );
  });
  it('rejects an unreconciled payment intent', async () => {
    const f = fixture();
    f.estimate().payments = [
      { status: 'PENDING', stripePaymentIntentId: 'pi_1' },
    ];
    await expect(f.service.cancelEstimate(1, dealer)).rejects.toThrow(
      'reconciliation',
    );
  });
  it('reactivates with current owner prices, taxes, promotions, expiry and installation in one transaction', async () => {
    const f = fixture();
    f.estimate().status.name = 'Canceled';
    f.estimate().paymentPlanSnapshot = {
      ...plan,
      locked: { at: 'old' },
      adjustments: [],
      legacyPaymentCredits: [],
    };
    f.estimate().payments = [{ status: 'CANCELED', stripeSessionId: null }];
    const start = Date.now();
    await f.service.reactivateEstimate(1, {
      id: 99,
      role: { name: 'admin' },
    } as any);
    expect(f.calculate.mock.calls[0][1].toString()).toBe('0.15');
    expect(f.eligible).toHaveBeenCalledWith(7, f.tx);
    expect(f.estimate().totalPayable.toString()).toBe('108');
    expect(f.estimate().customerTotalPayable.toString()).toBe('128.4');
    expect(f.estimate().expiresAt.getTime()).toBeGreaterThan(
      start + 29 * 86400000,
    );
    expect(f.estimate().paymentPlanSnapshot).toEqual(plan);
    expect(f.estimate().status.name).toBe('Active');
    expect(f.workflow.refreshAfterEstimateChange).toHaveBeenCalledWith(
      1,
      expect.anything(),
      f.tx,
    );
    expect(f.logs.log).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: { source: 'EstimatesService.reactivateEstimate' },
      }),
      f.tx,
    );
  });
  it('keeps canceled state if current pricing or installation cannot be recalculated', async () => {
    const f = fixture();
    f.estimate().status.name = 'Canceled';
    f.workflow.refreshAfterEstimateChange.mockRejectedValue(
      new Error('Installation price unavailable') as never,
    );
    await expect(f.service.reactivateEstimate(1, dealer)).rejects.toThrow(
      'Installation price unavailable',
    );
    expect(f.estimate().status.name).toBe('Canceled');
    expect(f.estimate().totalPayable).toBe('100');
  });
  it('does not reactivate an active estimate or one with unresolved payments', async () => {
    const f = fixture();
    await expect(f.service.reactivateEstimate(1, dealer)).rejects.toThrow(
      'Only canceled',
    );
    f.estimate().status.name = 'Canceled';
    f.estimate().payments = [{ status: 'PENDING' }];
    await expect(f.service.reactivateEstimate(1, dealer)).rejects.toThrow(
      'Reconcile',
    );
    expect(f.calculate).not.toHaveBeenCalled();
  });
  it('blocks ordinary edits and recalculation while canceled', async () => {
    const f = fixture();
    f.estimate().status.name = 'Canceled';
    const work = jest.fn();
    await expect(withAgreementTransaction(f.tx, 1, work)).rejects.toThrow(
      'canceled',
    );
    await expect(f.service.recalculateEstimate(1, dealer)).rejects.toThrow(
      'canceled',
    );
    expect(work).not.toHaveBeenCalled();
    expect(f.calculate).not.toHaveBeenCalled();
  });
  it('removes public and scheduled payment options while retaining historical amounts', async () => {
    const f = fixture();
    f.estimate().status.name = 'Canceled';
    f.estimate().paymentPlanSnapshot = plan;
    const schedule = buildPaymentSchedule(f.estimate())!;
    expect(schedule).toMatchObject({
      estimateCanceled: true,
      next: null,
      fullBalance: null,
      canRelease: false,
      canInstall: false,
    });
    expect(schedule.rows).toHaveLength(2);
    expect(await f.payments.getPublicPaymentContext('customer')).toEqual({
      enabled: true,
      status: 'canceled',
      payment: null,
    });
    expect(
      await f.payments.publicPaymentOptions(f.tx, f.estimate(), schedule),
    ).toMatchObject({ payments: [], fullBalance: null });
    await expect(installmentContext(f.tx, 1, 2, true, true)).rejects.toThrow(
      'canceled',
    );
  });
  it.each(Object.values(PaymentType))(
    'blocks preview, owner and manual checkout context for %s',
    async (type) => {
      const f = fixture();
      f.estimate().status.name = 'Canceled';
      const workflow: any = Object.create(
        InstallationWorkflowService.prototype,
      );
      for (const preview of [true, false])
        await expect(
          workflow.getPaymentContext(1, type, 1, true, dealer, f.tx, {
            preview,
          }),
        ).rejects.toThrow('canceled');
    },
  );
});
