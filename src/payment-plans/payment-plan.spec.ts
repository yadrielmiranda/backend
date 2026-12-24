import {
  allocateSchedule,
  defaultPlan,
  planRows,
  PlanDefinition,
  PlanSnapshot,
  validatePlan,
} from './payment-plan';
import {
  assertScheduleMilestone,
  buildPaymentSchedule,
  getPaymentSchedule,
  installmentContext,
  resolveNewPlan,
  synchronizeScheduleChanges,
} from './payment-schedule';

const project: PlanDefinition = {
  withInstallation: [
    { milestone: 'ORDER', basis: 'PROJECT', percent: 50 },
    { milestone: 'RELEASE', basis: 'PROJECT', percent: 40 },
    { milestone: 'COMPLETE', basis: 'PROJECT', percent: 10 },
  ],
  withoutInstallation: [
    { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
    { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
  ],
};
const split: PlanDefinition = {
  ...project,
  withInstallation: [
    ...project.withoutInstallation,
    { milestone: 'INSTALL', basis: 'INSTALLATION', percent: 50 },
    { milestone: 'COMPLETE', basis: 'INSTALLATION', percent: 50 },
  ],
};
const snapshot = (definition = project): PlanSnapshot => ({
  version: 1,
  planId: 2,
  name: 'Project plan',
  definition,
});
const amounts = {
  material: '8000.00',
  installation: '2000.00',
  permit: '0.00',
  city: '0.00',
};
const paid = (type: string, baseAmount: string, sequence = 1) => ({
  type,
  baseAmount,
  sequence,
  status: 'PAID',
});
function estimate(definition = project): any {
  return {
    id: 1,
    idUser: 8,
    number: '190999',
    units: 2,
    totalPayable: '8000.00',
    priceT: '8000.00',
    taxAmount: '0.00',
    taxRate: 0,
    customerTotalPayable: '9000.00',
    paymentPlanSnapshot: snapshot(definition),
    status: { name: 'Active' },
    payments: [],
    order: null,
    installationJob: {
      status: 'MATERIAL_PAYMENT_PENDING',
      quotes: [{ status: 'APPROVED', total: '2000.00' }],
      permit: null,
      appointments: [],
    },
  };
}

describe('Configurable payment plans', () => {
  it('applies only the excess from a prepaid release installment to the shortfall at order after cancellation', async () => {
    const est = estimate();
    const original = { ...amounts, material: '1000.00', installation: '500.00' };
    est.totalPayable = original.material;
    est.paymentPlanSnapshot.locked = { amounts: original, rows: planRows(est.paymentPlanSnapshot, original, true), at: '2026-01-01' };
    est.installationJob.status = 'CANCELED';
    est.payments = [paid('INSTALLATION_DEPOSIT', '250.00'), paid('INSTALLMENT', '250.00'), paid('INSTALLMENT', '600.00', 2)];
    const history = JSON.stringify(est);
    expect(buildPaymentSchedule(est)).toMatchObject({
      paid: '850.00', balance: '150.00', next: { sequence: 1, balance: '150.00' },
      fullBalance: { amount: '150.00', sequences: [1] },
      rows: [{ paid: '250.00', credit: '100.00', balance: '150.00' }, { paid: '500.00', balance: '0.00' }],
    });
    const schedule = await getPaymentSchedule({ estimate: { findUnique: jest.fn().mockResolvedValue(est) } } as never, 1);
    expect(schedule?.rows.map(row => row.paidAndCredited)).toEqual(['350.00', '500.00']);
    expect(JSON.stringify(est)).toBe(history);
  });

  it('preserves confirmation of the initial installment when the only prepayment was on a removed step', () => {
    const est = estimate(split);
    est.paymentPlanSnapshot.locked = { amounts, rows: planRows(est.paymentPlanSnapshot, amounts, true), at: '2026-01-01' };
    est.totalPayable = '1800.00';
    est.installationJob.status = 'CANCELED';
    est.payments = [paid('INSTALLATION_DEPOSIT', '250.00'), paid('INSTALLMENT', '1000.00', 3)];
    expect(buildPaymentSchedule(est)).toMatchObject({
      paid: '1000.00', balance: '800.00', next: { sequence: 1, balance: '0.00' },
      fullBalance: { amount: '800.00', sequences: [1, 2] },
    });
  });

  it('does not create a negative final installment from rounding tiny amounts', () => {
    const definition: PlanDefinition = {
      ...project,
      withInstallation: ['ORDER', 'RELEASE', 'INSTALL', 'COMPLETE'].map(
        (milestone) => ({
          milestone: milestone as any,
          basis: 'PROJECT',
          percent: 25,
        }),
      ),
    };
    const rows = planRows(
      snapshot(definition),
      { material: '0.02', installation: '0.00', permit: '0.00', city: '0.00' },
      true,
    );
    expect(rows.map((row) => row.amount)).toEqual([
      '0.01',
      '0.01',
      '0.00',
      '0.00',
    ]);
  });
  it('recalculates the whole unpaid order installment after canceling checkout and changing its estimate', async () => {
    const est = estimate();
    est.paymentPlanSnapshot.locked = {
      amounts,
      rows: planRows(snapshot(), amounts, true),
      at: '2026-09-15',
    };
    est.payments = [
      paid('INSTALLATION_DEPOSIT', '250.00'),
      {
        ...paid('INSTALLMENT', '4750.00'),
        status: 'CANCELED',
        stripeSessionId: null,
      },
    ];
    est.installationJob.quotes[0].total = '3000.00';
    const db: any = {
      estimate: {
        findUnique: jest.fn(async () => est),
        update: jest.fn(async ({ data }) => Object.assign(est, data)),
      },
    };
    await synchronizeScheduleChanges(db, est.id);
    expect(est.paymentPlanSnapshot.locked).toBeUndefined();
    expect(est.paymentPlanSnapshot.adjustments).toBeUndefined();
    expect(buildPaymentSchedule(est)?.next?.balance).toBe('5250.00');
    expect(buildPaymentSchedule(est)?.total).toBe('11000.00');
  });
  it.each([project, split, defaultPlan])('validates a complete plan', (plan) =>
    expect(validatePlan(plan)).toEqual(plan),
  );
  it.each([
    {
      ...project,
      withoutInstallation: [
        { milestone: 'COMPLETE', basis: 'MATERIAL', percent: 100 },
      ],
    },
    {
      ...project,
      withInstallation: [{ milestone: 'ORDER', basis: 'PROJECT', percent: 99 }],
    },
    {
      ...project,
      withInstallation: [
        { milestone: 'ORDER', basis: 'PROJECT', percent: 100 },
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 100 },
      ],
    },
    {
      ...project,
      withInstallation: [
        { milestone: 'ORDER', basis: 'MATERIAL', percent: 100 },
      ],
    },
    {
      ...project,
      withoutInstallation: [
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 100 },
      ],
    },
    {
      ...project,
      withoutInstallation: [
        { milestone: 'ORDER', basis: 'MATERIAL', percent: -1 },
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 101 },
      ],
    },
  ])('rejects incomplete or contradictory plans', (plan) =>
    expect(() => validatePlan(plan)).toThrow(),
  );

  it('deducts the deposit from the initial project percentage, not from the price or the final installation payment', () => {
    const rows = planRows(snapshot(), amounts, true);
    const result = allocateSchedule(
      rows,
      [paid('INSTALLATION_DEPOSIT', '250.00')],
      ['ORDER'],
      false,
    );
    expect(result.rows.map((row) => row.amount)).toEqual([
      '5000.00',
      '4000.00',
      '1000.00',
    ]);
    expect(result.next?.balance).toBe('4750.00');
    expect(result.total).toBe('10000.00');
    expect(result.balance).toBe('9750.00');
    const after = allocateSchedule(
      rows,
      [paid('INSTALLATION_DEPOSIT', '250.00'), paid('INSTALLMENT', '4750.00')],
      ['ORDER', 'RELEASE'],
      true,
    );
    expect(after.next?.balance).toBe('4000.00');
    expect(after.rows[2].balance).toBe('1000.00');
  });

  it('preserves the original first installment credit on an unmarked historical split plan', () => {
    const rows = planRows(snapshot(split), amounts, true);
    const result = allocateSchedule(
      rows,
      [paid('INSTALLATION_DEPOSIT', '250.00')],
      ['ORDER'],
      false,
    );
    expect(result.rows.map((row) => row.balance)).toEqual([
      '3750.00',
      '4000.00',
      '1000.00',
      '1000.00',
    ]);
  });

  function newSplit(definition = split) {
    const est = estimate(definition);
    est.installationJob.id = 3;
    est.payments = [{ ...paid('INSTALLATION_DEPOSIT', '250.00'),
      processingCostSnapshot: { allocationJobId: 3, allocationPolicy: 'MATERIAL_FIRST' } }];
    return est;
  }

  it('applies the deposit to the first installation half, preserving the other half and both material dues', () => {
    const est = newSplit();
    est.totalPayable = est.priceT = '10000.00';
    est.installationJob.quotes[0].total = '10000.00';
    const schedule = buildPaymentSchedule(est)!;
    expect(schedule.depositAppliesToInstallation).toBe(true);
    expect(schedule.rows.map(row => row.balance)).toEqual(['5000.00', '5000.00', '4750.00', '5000.00']);
    expect(schedule.fullBalance?.amount).toBe('19750.00');
    est.payments = [];
    expect(buildPaymentSchedule(est)?.rows.map(row => row.balance)).toEqual(['5000.00', '5000.00', '5000.00', '5000.00']);
  });

  it('carries excess only to later installation portions, skipping material, permit and city charges', () => {
    const est = newSplit({ ...split, withInstallation: [
      ...split.withoutInstallation, { milestone: 'ORDER', basis: 'INSTALLATION', percent: 5 },
      { milestone: 'INSTALL', basis: 'INSTALLATION', percent: 95 },
    ] });
    est.installationJob.permit = { permitFeeSnapshot: '1500.00', cityFee: '180.00' };
    const schedule = buildPaymentSchedule(est)!;
    expect(schedule.rows.map(row => row.credit)).toEqual(['100.00', '0.00', '150.00']);
    expect(schedule.rows.map(row => row.balance)).toEqual(['5680.00', '4000.00', '1750.00']);
    expect(schedule.balance).toBe('11430.00');
  });

  it('reviews a refunded deposit on installation and keeps an approved credit on that same step', () => {
    const est = newSplit();
    const deposit = est.payments[0];
    Object.assign(deposit, { netPaidBaseAmount: '150.00', refundedAmount: '100.00',
      refundReviewPending: true, refundReviewBaseAmount: '100.00' });
    const pending = buildPaymentSchedule(est)!;
    expect(pending.rows.map(row => row.status)).toEqual(['DUE', 'UPCOMING', 'REVIEW', 'UPCOMING']);
    expect(pending.fullBalance).toBeNull();
    Object.assign(deposit, { refundReviewPending: false, refundCreditAmount: '100.00' });
    expect(buildPaymentSchedule(est)).toMatchObject({ paid: '150.00', balance: '9750.00', total: '9900.00',
      rows: [{ credit: '0.00' }, { credit: '0.00' }, { credit: '250.00', balance: '750.00' }, { credit: '0.00' }] });
  });

  it('preserves the first project installment credit for a marked 50/40/10 plan and excludes a retained deposit', () => {
    const est = newSplit(project);
    expect(buildPaymentSchedule(est)?.rows.map(row => row.balance)).toEqual(['4750.00', '4000.00', '1000.00']);
    const canceled = newSplit();
    canceled.installationJob.status = 'CANCELED';
    expect(buildPaymentSchedule(canceled)).toMatchObject({ installationCanceled: true, depositPaid: '0.00',
      paid: '0.00', balance: '8000.00', rows: [{ balance: '4000.00' }, { balance: '4000.00' }] });
  });

  it('carries a deposit exceeding the first installment and still requires confirmation to place the order', () => {
    const rows = planRows(
      snapshot(),
      { ...amounts, material: '300.00', installation: '100.00' },
      true,
    );
    const result = allocateSchedule(
      rows,
      [paid('INSTALLATION_DEPOSIT', '250.00')],
      ['ORDER'],
      false,
    );
    expect(result.next?.sequence).toBe(1);
    expect(result.next?.balance).toBe('0.00');
    expect(result.rows[1].balance).toBe('110.00');
    expect(result.rows[2].balance).toBe('40.00');
    const after = allocateSchedule(
      rows,
      [paid('INSTALLATION_DEPOSIT', '250.00'), paid('INSTALLMENT', '0.00')],
      ['ORDER', 'RELEASE'],
      true,
    );
    expect(after.next?.sequence).toBe(2);
    expect(after.paid).toBe('250.00');
  });

  it('does not credit pending, refunded, delivery, extra-charge or card fee amounts', () => {
    const rows = planRows(snapshot(), amounts, true);
    const result = allocateSchedule(
      rows,
      [
        {
          ...paid('INSTALLATION_DEPOSIT', '250.00'),
          amount: '260.00',
          surchargeAmount: '10.00',
        } as any,
        { ...paid('INSTALLMENT', '1000.00'), status: 'PENDING' },
        { ...paid('INSTALLMENT', '500.00'), status: 'REFUNDED' },
        paid('DELIVERY', '100.00'),
        paid('EXTRA', '80.00'),
      ],
      ['ORDER'],
      false,
    );
    expect(result.paid).toBe('250.00');
    expect(result.next?.balance).toBe('4750.00');
  });

  it('allocates rounding cents to the final installment without losing a cent', () => {
    const plan: PlanDefinition = {
      ...project,
      withoutInstallation: [
        { milestone: 'ORDER', basis: 'MATERIAL', percent: 33.33 },
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 66.67 },
      ],
    };
    expect(
      planRows(
        snapshot(plan),
        { ...amounts, material: '10.01', installation: '0.00' },
        false,
      ).map((row) => row.amount),
    ).toEqual(['3.34', '6.67']);
  });

  it.each([project, split])(
    'credits an earlier permit payment exactly once',
    (plan) => {
      const rows = planRows(
        snapshot(plan),
        { ...amounts, permit: '1000.00', city: '200.00' },
        true,
      );
      const result = allocateSchedule(
        rows,
        [paid('PERMIT', '1000.00'), paid('INSTALLATION_DEPOSIT', '250.00')],
        ['ORDER'],
        false,
      );
      expect(result.total).toBe('11200.00');
      expect(result.balance).toBe('9950.00');
      expect(result.paid).toBe('1250.00');
      expect(result.next?.balance).toBe(
        plan === project ? '4350.00' : '3950.00',
      );
    },
  );

  it('uses company prices for external dealers and customer prices for internal dealers', () => {
    const external = { ...estimate(), dealerModeSnapshot: 'EXTERNAL' };
    const internal = { ...estimate(), dealerModeSnapshot: 'INTERNAL' };
    expect(buildPaymentSchedule(external)?.total).toBe('10000.00');
    expect(buildPaymentSchedule(internal)?.total).toBe('11000.00');
  });

  it('opens the release installment at Awaiting release, blocks release until paid, and does not invent installation', async () => {
    const est = {
      ...estimate(),
      installationJob: null,
      order: { id: 4, status: { name: 'In production' } },
      payments: [paid('INSTALLMENT', '4000.00')],
      status: { name: 'Ordered' },
    };
    expect(buildPaymentSchedule(est)?.next).toBeNull();
    est.order.status.name = 'Awaiting release';
    expect(buildPaymentSchedule(est)?.next?.sequence).toBe(2);
    expect(buildPaymentSchedule(est)?.canRelease).toBe(false);
    const db: any = { estimate: { findUnique: jest.fn(async () => est) } };
    await expect(
      assertScheduleMilestone(db, est.id, 'RELEASE'),
    ).rejects.toThrow('release');
    est.payments.push(paid('INSTALLMENT', '4000.00', 2));
    expect(buildPaymentSchedule(est)?.canRelease).toBe(true);
    expect(buildPaymentSchedule(est)?.rows).toHaveLength(2);
  });

  it('allows installation after 90% and opens the last 10% only after completion', () => {
    const est = estimate();
    est.order = { id: 4, status: { name: 'Preparing for pickup' } };
    est.payments = [
      paid('INSTALLMENT', '5000.00'),
      paid('INSTALLMENT', '4000.00', 2),
    ];
    expect(buildPaymentSchedule(est)?.canInstall).toBe(true);
    expect(buildPaymentSchedule(est)?.next).toBeNull();
    est.order.status.name = 'Installed';
    est.installationJob.status = 'COMPLETED';
    expect(buildPaymentSchedule(est)?.next?.balance).toBe('1000.00');
  });

  it('separates the release payment from the pre-installation payment in a split plan', () => {
    const est = estimate(split);
    est.order = { id: 4, status: { name: 'Preparing for pickup' } };
    est.payments = [
      paid('INSTALLATION_DEPOSIT', '250.00'),
      paid('INSTALLMENT', '3750.00'),
      paid('INSTALLMENT', '4000.00', 2),
    ];
    expect(buildPaymentSchedule(est)?.canRelease).toBe(true);
    expect(buildPaymentSchedule(est)?.canInstall).toBe(false);
    expect(buildPaymentSchedule(est)?.next?.balance).toBe('1000.00');
    est.payments.push(paid('INSTALLMENT', '1000.00', 3));
    expect(buildPaymentSchedule(est)?.canInstall).toBe(true);
    expect(buildPaymentSchedule(est)?.balance).toBe('1000.00');
  });

  it.each([
    { definition: project, required: 'RELEASE', sequence: 2, installment: '4000.00' },
    { definition: split, required: 'INSTALL', sequence: 3, installment: '1000.00' },
  ])('uses the plan $required installment even with other due adjustments', ({ definition, sequence, installment }) => {
    const est = estimate(definition);
    const originalRows = planRows(snapshot(definition), amounts, true);
    est.paymentPlanSnapshot.locked = { amounts, rows: originalRows, at: '2026-09-16' };
    est.paymentPlanSnapshot.adjustments = [
      { sequence: 101, kind: 'CITY_FEE', milestone: 'ORDER', title: 'City Fee adjustment', description: '', amount: '200.00', amounts },
      { sequence: 102, milestone: 'INSTALL', title: 'Change order adjustment', description: '', amount: '300.00', amounts },
    ];
    est.order = { id: 4, status: { name: 'Ready to pick up' } };
    est.payments = [paid('INSTALLMENT', originalRows[0].amount)];
    if (definition === split)
      est.payments.push(paid('INSTALLMENT', originalRows[1].amount, 2));
    expect(buildPaymentSchedule(est)?.canInstall).toBe(false);
    est.payments.push(paid('INSTALLMENT', String(Number(installment) - 0.01), sequence));
    expect(buildPaymentSchedule(est)?.canInstall).toBe(false);
    est.payments.push(paid('INSTALLMENT', '0.01', sequence));
    const schedule = buildPaymentSchedule(est)!;
    expect(schedule.canInstall).toBe(true);
    expect(schedule.rows.filter(row => [101, 102].includes(row.sequence)).map(row => row.status)).toEqual(['DUE', 'DUE']);
    expect(schedule.rows.find(row => row.milestone === 'COMPLETE')?.status).toBe('UPCOMING');
    // INSTALL conserva su hito y las cuotas anteriores deben seguir cubiertas.
    if (definition === split) expect(schedule.rows.find(row => row.sequence === 2)?.balance).toBe('0.00');
    expect(est.paymentPlanSnapshot.locked.rows).toEqual(originalRows);
  });

  it.each([
    { definition: project, refundedSequence: 1 },
    { definition: split, refundedSequence: 1 },
    { definition: split, refundedSequence: 2 },
  ])('blocks installation when a refund reopens prior installment $refundedSequence', async ({ definition, refundedSequence }) => {
    const est = estimate(definition);
    est.order = { id: 4, status: { name: 'Preparing for pickup' } };
    const originalRows = planRows(snapshot(definition), amounts, true);
    est.payments = originalRows.filter(row => row.milestone !== 'COMPLETE')
      .map(row => paid('INSTALLMENT', row.amount, row.sequence));
    const refunded = est.payments.find(payment => payment.sequence === refundedSequence);
    Object.assign(refunded, {
      originalBaseAmount: refunded.baseAmount,
      netPaidBaseAmount: String(Number(refunded.baseAmount) - 100),
      refundedAmount: '100.00',
      refundCreditAmount: '0.00',
      refundReviewPending: false,
      refundReviewBaseAmount: '100.00',
    });
    expect(buildPaymentSchedule(est)).toMatchObject({ canRelease: false, canInstall: false });
    const db: any = { estimate: { findUnique: jest.fn(async () => est) } };
    await expect(assertScheduleMilestone(db, est.id, 'INSTALL')).rejects.toThrow('before installation');
    // El crédito comercial aprobado cubre el saldo, pero una revisión abierta lo bloquea.
    refunded.refundCreditAmount = '100.00';
    expect(buildPaymentSchedule(est)?.canInstall).toBe(true);
    refunded.refundReviewPending = true;
    expect(buildPaymentSchedule(est)?.canInstall).toBe(false);
    refunded.refundReviewPending = false;
    expect(buildPaymentSchedule(est)?.rows.find(row => row.milestone === 'COMPLETE')?.status).toBe('UPCOMING');
  });

  it('keeps a City Fee already included in the original plan inside its installment', () => {
    const est = estimate();
    est.installationJob.permit = { permitFeeSnapshot: '0.00', cityFee: '200.00' };
    est.order = { id: 4, status: { name: 'Ready to pick up' } };
    est.payments = [paid('INSTALLMENT', '5100.00'), paid('INSTALLMENT', '4000.00', 2)];
    expect(buildPaymentSchedule(est)?.canInstall).toBe(false);
    expect(buildPaymentSchedule(est)?.rows.find(row => row.sequence === 2)?.balance).toBe('80.00');
    est.payments.push(paid('INSTALLMENT', '80.00', 2));
    expect(buildPaymentSchedule(est)?.canInstall).toBe(true);
  });

  it('supports a plan paid entirely at order placement without inventing a release installment', () => {
    const definition: PlanDefinition = { ...project, withInstallation: [{ milestone: 'ORDER', basis: 'PROJECT', percent: 100 }] };
    const est = estimate(definition);
    est.payments = [paid('INSTALLMENT', '10000.00')];
    expect(buildPaymentSchedule(est)?.canInstall).toBe(false);
    est.order = { id: 4, status: { name: 'Ready to pick up' } };
    expect(buildPaymentSchedule(est)?.canInstall).toBe(true);
    est.payments[0].status = 'REFUNDED';
    expect(buildPaymentSchedule(est)?.canInstall).toBe(false);
  });

  it.each(['PENDING', 'REFUNDED'])('keeps installation blocked when its required installment is %s', status => {
    const est = estimate(split);
    est.order = { id: 4, status: { name: 'Ready to pick up' } };
    est.payments = [paid('INSTALLMENT', '4000.00'), paid('INSTALLMENT', '4000.00', 2), { ...paid('INSTALLMENT', '1000.00', 3), status }];
    expect(buildPaymentSchedule(est)?.canInstall).toBe(false);
  });

  it('freezes the original installments and adds approved changes separately', async () => {
    const est = estimate();
    const originalRows = planRows(snapshot(), amounts, true);
    est.paymentPlanSnapshot.locked = {
      amounts,
      rows: originalRows,
      at: new Date().toISOString(),
    };
    est.order = { id: 4, status: { name: 'In production' } };
    est.payments = [paid('INSTALLMENT', '5000.00')];
    est.installationJob.quotes[0].total = '3000.00';
    const db: any = {
      estimate: {
        findUnique: jest.fn(async () => est),
        update: jest.fn(async ({ data }) => Object.assign(est, data)),
      },
    };
    await synchronizeScheduleChanges(db, est.id);
    expect(est.paymentPlanSnapshot.locked.rows).toEqual(originalRows);
    expect(est.paymentPlanSnapshot.adjustments.map(row => [row.sequence, row.milestone, row.amount])).toEqual([
      [101, 'ORDER', '500.00'], [102, 'RELEASE', '400.00'], [103, 'COMPLETE', '100.00'],
    ]);
    await synchronizeScheduleChanges(db, est.id);
    expect(est.paymentPlanSnapshot.adjustments).toHaveLength(3);
    expect(buildPaymentSchedule(est)?.balance).toBe('6000.00');
  });

  it('keeps unpaid changes out of the schedule until approved and blocks changes during checkout', async () => {
    const est = estimate();
    est.paymentPlanSnapshot.locked = {
      amounts,
      rows: planRows(snapshot(), amounts, true),
      at: '2026-09-15',
    };
    est.installationJob.quotes[0] = { status: 'DRAFT', total: '3000.00' };
    const db: any = {
      estimate: { findUnique: jest.fn(async () => est), update: jest.fn() },
    };
    await synchronizeScheduleChanges(db, est.id);
    expect(db.estimate.update).not.toHaveBeenCalled();
    est.installationJob.quotes[0].status = 'APPROVED';
    est.payments = [
      {
        ...paid('INSTALLMENT', '5000.00'),
        status: 'PENDING',
        stripeSessionId: 'cs_test',
      },
    ];
    await expect(synchronizeScheduleChanges(db, est.id)).rejects.toThrow(
      'Cancel',
    );
  });

  it('treats approved reductions as credits without overwriting any payment', () => {
    const rows = planRows(snapshot(), amounts, true);
    const result = allocateSchedule(
      [
        ...rows,
        {
          sequence: 101,
          milestone: 'RELEASE',
          title: 'Adjustment',
          description: '',
          amount: '-700.00',
        },
      ],
      [paid('INSTALLMENT', '5000.00')],
      ['ORDER', 'RELEASE'],
      true,
    );
    expect(result.next?.balance).toBe('3300.00');
    expect(result.paid).toBe('5000.00');
    expect(result.total).toBe('9300.00');
  });

  it('rejects unavailable installments on the server and freezes amounts only at checkout', async () => {
    const est = estimate();
    const db: any = {
      estimate: {
        findUniqueOrThrow: jest.fn(async () => est),
        update: jest.fn(),
      },
    };
    await expect(installmentContext(db, 1, 2)).rejects.toThrow('not available');
    await installmentContext(db, 1, 1, true);
    expect(db.estimate.update).not.toHaveBeenCalled();
    await installmentContext(db, 1, 1);
    expect(db.estimate.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          paymentPlanSnapshot: expect.objectContaining({
            locked: expect.any(Object),
          }),
        },
      }),
    );
  });

  it('uses the user override first, then the role, and preserves a copied definition', async () => {
    const user = { paymentPlanId: 3, role: { paymentPlanId: 2 } };
    const db: any = {
      user: { findUniqueOrThrow: jest.fn(async () => user) },
      paymentPlan: {
        findUnique: jest.fn(async ({ where }) => ({
          id: where.id,
          name: 'Assigned',
          definition: project,
        })),
      },
    };
    const selected = await resolveNewPlan(db, 8);
    expect(selected.planId).toBe(3);
    user.paymentPlanId = null as any;
    expect((await resolveNewPlan(db, 8)).planId).toBe(2);
    expect(selected.definition).not.toBe(project);
  });
  it('leaves historical estimates on their existing payment rules', () =>
    expect(
      buildPaymentSchedule({ ...estimate(), paymentPlanSnapshot: null }),
    ).toBeNull());
});


describe('Identified City Fee changes', () => {
  it('keeps a simultaneous installation change separate from the City Fee and preserves the next comparison baseline', async () => {
    const est = estimate();
    est.paymentPlanSnapshot.locked = { amounts, rows: planRows(snapshot(), amounts, true), at: '2026-09-16' };
    est.order = { id: 4, status: { name: 'In production' } };
    est.payments = [paid('INSTALLMENT', '5000.00')];
    est.installationJob.quotes[0].total = '2300.00';
    est.installationJob.permit = { status: 'APPROVED', permitFeeSnapshot: '0.00', cityFee: '200.00' };
    const db: any = { estimate: { findUnique: jest.fn(async () => est), update: jest.fn(async ({ data }) => Object.assign(est, data)) } };
    await synchronizeScheduleChanges(db, est.id);
    expect(est.paymentPlanSnapshot.adjustments).toHaveLength(4);
    expect(est.paymentPlanSnapshot.adjustments.slice(0, 3).map(row => [row.milestone, row.amount])).toEqual([
      ['ORDER', '150.00'], ['RELEASE', '120.00'], ['COMPLETE', '30.00'],
    ]);
    expect(est.paymentPlanSnapshot.adjustments[3]).toMatchObject({ kind: 'CITY_FEE', amount: '200.00', milestone: 'ORDER' });
    await synchronizeScheduleChanges(db, est.id);
    expect(est.paymentPlanSnapshot.adjustments).toHaveLength(4);
    est.installationJob.permit.cityFee = '180.00';
    await synchronizeScheduleChanges(db, est.id);
    expect(est.paymentPlanSnapshot.adjustments[4]).toMatchObject({ kind: 'CITY_FEE', amount: '-20.00' });
    expect(buildPaymentSchedule(est)?.total).toBe('10480.00');
    expect(buildPaymentSchedule(est)?.paid).toBe('5000.00');
  });
});


it('requires City Fee acceptance even when existing credit covers the entire adjustment', () => {
  const rows: any[] = [{ sequence: 1, milestone: 'ORDER', title: 'Order', amount: '100.00' },
    { sequence: 101, milestone: 'ORDER', kind: 'CITY_FEE', title: 'City Fee adjustment', amount: '25.00' }];
  const payments = [paid('INSTALLATION_DEPOSIT', '150.00'), paid('INSTALLMENT', '0.00', 1)];
  const before = allocateSchedule(rows, payments, ['ORDER'], true);
  expect(before.next).toMatchObject({ kind: 'CITY_FEE', amount: '25.00', balance: '0.00', status: 'DUE' });
  expect(before.paid).toBe('150.00');
  const after = allocateSchedule(rows, [...payments, paid('INSTALLMENT', '0.00', 101)], ['ORDER'], true);
  expect(after.next).toBeNull();
  expect(after.rows[1].status).toBe('PAID');
  expect(after.paid).toBe('150.00');
});

describe('Refund balances and operational milestones', () => {
  function ready(definition = project) {
    const e = estimate(definition);
    e.status.name = 'Ordered'; e.order = { id: 1, status: { name: 'Ready to pick up' } };
    e.installationJob.status = 'INSTALLATION_PAID';
    return e;
  }
  it.each(['DELIVERY', 'EXTRA'])('keeps a refunded %s out of a fully paid material plan', type => {
    const e = ready(defaultPlan);
    e.installationJob = null;
    e.totalPayable = '1000.00';
    e.payments = [
      paid('INSTALLMENT', '1000.00'),
      { ...paid(type, '100.00'), status: 'REFUNDED', netPaidBaseAmount: '0.00',
        refundedAmount: '103.00', refundCreditAmount: '100.00' },
    ];
    expect(buildPaymentSchedule(e)).toMatchObject({
      total: '1000.00', paid: '1000.00', balance: '0.00', creditBalance: '0.00',
      approvedRefundCredit: '0.00', refunded: '0.00', canRelease: true,
    });
  });

  it('keeps the full-balance hold during a delivery review without changing installment balances', () => {
    const e = ready();
    e.payments = [
      paid('INSTALLMENT', '5000.00'),
      { ...paid('DELIVERY', '100.00'), netPaidBaseAmount: '60.00', refundedAmount: '40.00',
        refundReviewPending: true, refundReviewBaseAmount: '40.00' },
    ];
    expect(buildPaymentSchedule(e)).toMatchObject({
      refundReviewPending: true, fullBalance: null, refunded: '0.00', balance: '5000.00',
      next: { sequence: 2, status: 'DUE', balance: '4000.00' },
    });
  });

  it('counts refunds on deposits, permits and mapped legacy payments once, excluding separate charges', () => {
    const e = ready(defaultPlan);
    e.paymentPlanSnapshot.legacyPaymentCredits = [
      { paymentId: 1, type: 'MATERIAL', sequence: 1 },
      { paymentId: 2, type: 'INSTALLATION', sequence: 2 },
    ];
    const refunded = (type: string, id: number, amount: number) => ({
      ...paid(type, String(amount)), id, netPaidBaseAmount: String(amount - 10),
      refundedAmount: '10.30', refundCreditAmount: '10.00',
    });
    e.installationJob.permit = { permitFeeSnapshot: '100.00', cityFee: '0.00' };
    e.payments = [
      refunded('MATERIAL', 1, 7750), refunded('INSTALLATION', 2, 2000),
      refunded('INSTALLATION_DEPOSIT', 3, 250), refunded('PERMIT', 4, 100),
      refunded('EXTRA', 5, 50),
    ];
    expect(buildPaymentSchedule(e)).toMatchObject({
      total: '10060.00', paid: '10060.00', balance: '0.00', creditBalance: '0.00',
      approvedRefundCredit: '40.00', refunded: '41.20', canRelease: true, canInstall: true,
    });
  });

  it('holds only the refunded release payment while another due adjustment remains payable', () => {
    const e = ready();
    e.payments = [paid('INSTALLMENT', '5000', 1), { ...paid('INSTALLMENT', '4000', 2), netPaidBaseAmount: '3500', refundedAmount: '500', refundReviewPending: true, refundReviewBaseAmount: '500' }];
    e.paymentPlanSnapshot.adjustments = [{ sequence: 101, milestone: 'ORDER', kind: 'CITY_FEE', title: 'City Fee', description: '', amount: '200' }];
    const s = buildPaymentSchedule(e)!;
    expect(s.rows.find(r => r.sequence === 2)).toMatchObject({ balance: '500.00', status: 'REVIEW' });
    expect(s.next?.sequence).toBe(101); expect(s.fullBalance).toBeNull(); expect(s.canInstall).toBe(false);
  });
  it('blocks installation when Release materials has a refunded balance, even with Before installation paid', () => {
    const e = ready(split);
    e.payments = [paid('INSTALLMENT', '4000', 1), { ...paid('INSTALLMENT', '4000', 2), netPaidBaseAmount: '3900', refundedAmount: '100' }, paid('INSTALLMENT', '1000', 3)];
    const s = buildPaymentSchedule(e)!;
    expect(s.canRelease).toBe(false); expect(s.canInstall).toBe(false);
  });
  it('does not block installation because of a refund on the After installation installment', () => {
    const e = ready();
    e.payments = [paid('INSTALLMENT', '5000', 1), paid('INSTALLMENT', '4000', 2), { ...paid('INSTALLMENT', '1000', 3), netPaidBaseAmount: '900', refundReviewPending: true, refundReviewBaseAmount: '100' }];
    expect(buildPaymentSchedule(e)).toMatchObject({ canRelease: true, canInstall: true });
  });
  it('preserves a reduction already recorded in the project and does not add a second credit', () => {
    const e = ready();
    e.payments = [{ ...paid('INSTALLMENT', '5000', 1), netPaidBaseAmount: '4900', refundedAmount: '100', refundCreditAmount: '0' }];
    e.paymentPlanSnapshot.adjustments = [{ sequence: 101, milestone: 'ORDER', title: 'Reduction', description: '', amount: '-100' }];
    expect(buildPaymentSchedule(e)).toMatchObject({ total: '9900.00', paid: '4900.00', balance: '5000.00' });
    expect(buildPaymentSchedule(e)!.rows[0].balance).toBe('0.00');
  });
});
