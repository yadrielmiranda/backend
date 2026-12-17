import { HttpException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { InstallationPricingService } from './installation-pricing.service';
import { InstallationWorkflowService } from './installation-workflow.service';

const admin = { id: 1, role: { name: 'admin' } } as const;
const owner = { id: 7, role: { name: 'dealer' } } as const;
const address = { street: '123 Example Street', city: 'Miami', state: 'FL', postalCode: '33101' };
const request = {
  installationAddress: address,
  installationAddressConfirmed: true,
  permitRequested: false,
  selectedServices: [{ serviceId: 5, occurrences: 2, description: 'Owner service note' }],
};
const dec = (value: number) => new Prisma.Decimal(value);

function fixture() {
  const estimate: any = {
    id: 2, idUser: owner.id, number: '190001', status: { name: 'Active' },
    user: { id: owner.id, role: owner.role }, order: null, payments: [], manualDiscount: null,
  };
  const quote: any = {
    id: 11, jobId: 3, version: 1, status: 'DRAFT', total: dec(500), lines: [],
    profileId: 9, profileNameSnapshot: 'Owner pricing', profileAdjustmentPercent: dec(80),
    profileMinimumSnapshot: dec(500), profileRateAdjustmentsSnapshot: {
      schema: 1, adjustments: [{ serviceId: 5, ruleId: null, type: 'PERCENT', value: '20' }],
    },
    job: { installationAddressConfirmedAt: new Date(0) },
    coverageSnapshot: { data: { schema: 1, revision: 1, range: { type: 'FIXED', value: '0' } } },
  };
  const job: any = {
    id: 3, estimateId: estimate.id, estimate, status: 'DEPOSIT_PAYMENT_PENDING',
    installationAddress: address, installationAddressConfirmedAt: new Date(0),
    depositAmountSnapshot: dec(250), dealerMeasurementsAcceptedAt: null,
    quotes: [quote], payments: [], permit: null, revisions: [], measurements: [],
  };
  const service = {
    id: 5, name: 'Selected service', billingUnit: 'UNIT', ruleMetric: 'NONE',
    baseRate: dec(100), minimumCharge: dec(0), estimatedMinutes: dec(15), rules: [],
    isActive: true, availableForRequest: true, availableForField: true,
  };
  const tx: any = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: estimate.id }]),
    user: { findUnique: jest.fn().mockResolvedValue(null) },
    estimate: { findUnique: jest.fn(async () => estimate) },
    estimateFulfillment: { delete: jest.fn() },
    estimateAgreement: { findMany: jest.fn().mockResolvedValue([]) },
    stripeProcessingCost: { findMany: jest.fn().mockResolvedValue([]) },
    installationJob: {
      findUnique: jest.fn(async () => job),
      update: jest.fn(async ({ data }) => Object.assign(job, data)),
      delete: jest.fn(),
    },
    installationQuote: {
      findUnique: jest.fn(async () => quote),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(async ({ data }) => Object.assign(quote, data)),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    estimateRevision: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    installationQuoteCoverageSnapshot: {
      findUnique: jest.fn(async () => quote.coverageSnapshot),
      upsert: jest.fn(async ({ update }) => { quote.coverageSnapshot = update; }),
    },
    installationQuoteLine: {
      aggregate: jest.fn(async () => ({ _max: { sortOrder: -1 } })),
      create: jest.fn(async ({ data }) => {
        const line = { ...data, id: 20, service };
        quote.lines.push(line);
        return line;
      }),
      deleteMany: jest.fn(async () => { quote.lines = []; }),
      count: jest.fn(async () => quote.lines.length),
    },
    installationService: { findUnique: jest.fn(async () => service) },
    installationAppointment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const prisma = { ...tx, $transaction: jest.fn(async (work) => work(tx)) };
  const pricing = new InstallationPricingService(prisma as never);
  const resolveProfile = jest.spyOn(pricing, 'resolveProfileForUser');
  const logs = { log: jest.fn() };
  const notifications = { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() };
  const workflow = new InstallationWorkflowService(prisma as never, pricing, logs as never,
    {} as never, {} as never, notifications as never);
  return { workflow, estimate, job, quote, tx, prisma, logs, notifications, resolveProfile };
}

describe('Preliminary installation request management', () => {
  it.each([['non-owner admin', admin], ['estimate owner', owner]] as const)(
    'allows the %s to edit with the saved owner profile and remove before payment', async (_, actor) => {
      const f = fixture();
      f.estimate.fulfillment = { choice: 'INSTALLATION', orderId: null };
      await f.workflow.updateInstallationRequest(f.job.id, request, actor);

      expect(f.quote.lines[0].baseAmount.toFixed(2)).toBe('200.00');
      expect(f.quote.lines[0].adjustedAmount.toFixed(2)).toBe('240.00');
      expect(f.quote.lines[0].description).toBe('Owner service note');
      expect(f.quote.total.toFixed(2)).toBe('540.00');
      expect(f.quote.profileId).toBe(9);
      expect(f.quote.profileNameSnapshot).toBe('Owner pricing');
      expect(f.quote.profileMinimumSnapshot.toFixed(2)).toBe('500.00');
      expect(f.resolveProfile).not.toHaveBeenCalled();
      expect(f.tx.user.findUnique).not.toHaveBeenCalled();
      expect(f.logs.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'UPDATE', userId: actor.id }));

      await expect(f.workflow.cancelInstallation(f.job.id, {}, actor)).resolves.toBeNull();
      expect(f.tx.installationJob.delete).toHaveBeenCalledWith({ where: { id: f.job.id } });
      expect(f.tx.estimateFulfillment.delete).toHaveBeenCalledWith({ where: { estimateId: f.estimate.id } });
      expect(f.logs.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'DELETE', userId: actor.id }));
      expect(f.notifications.createAndSend).not.toHaveBeenCalled();
      expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    },
  );

  it('uses the customer owner rules for service descriptions when an admin edits', async () => {
    const f = fixture();
    f.estimate.user.role = { name: 'client' };
    await f.workflow.updateInstallationRequest(f.job.id, request, admin);
    expect(f.quote.lines[0].description).toBeNull();
    expect(f.quote.total.toFixed(2)).toBe('540.00');
  });

  it.each(['dealer', 'client', 'operator'] as const)(
    'denies an unrelated %s without changing the request', async (role) => {
      const f = fixture();
      const actor = { id: 99, role: { name: role } };
      await expect(f.workflow.updateInstallationRequest(f.job.id, request, actor)).rejects.toBeInstanceOf(NotFoundException);
      await expect(f.workflow.cancelInstallation(f.job.id, {}, actor)).rejects.toBeInstanceOf(NotFoundException);
      expect(f.tx.installationJob.update).not.toHaveBeenCalled();
      expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['material checkout', { type: 'MATERIAL', status: 'PENDING', stripeSessionId: 'cs_started' }],
    ['permit payment', { type: 'PERMIT', status: 'PAID' }],
    ['refunded payment', { type: 'MATERIAL', status: 'REFUNDED' }],
    ['recorded payment', { type: 'MATERIAL', status: 'CANCELED', paidAt: new Date(0) }],
    ['canceled checkout with a session', { type: 'MATERIAL', status: 'CANCELED', stripeSessionId: 'cs_saved' }],
  ])('blocks admin edits after %s, including estimate-only payments', async (_, payment) => {
    const f = fixture();
    f.estimate.payments.push(payment);
    await expect(f.workflow.updateInstallationRequest(f.job.id, request, admin)).rejects.toThrow('before payment starts');
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
  });

  it.each(['MATERIAL', 'PERMIT'].flatMap(type => [
    { label: `${type} checkout`, type, status: 'PENDING', stripeSessionId: 'cs_started' },
    { label: `${type} paid`, type, status: 'PAID' },
    { label: `${type} refunded`, type, status: 'REFUNDED' },
    { label: `${type} recorded payment`, type, status: 'CANCELED', paidAt: new Date(0) },
    { label: `${type} canceled checkout`, type, status: 'CANCELED', stripeSessionId: 'cs_saved' },
  ]))('blocks preliminary admin removal after estimate-only $label', async ({ label, ...payment }) => {
    const f = fixture();
    f.estimate.payments.push(payment);
    await expect(f.workflow.cancelInstallation(f.job.id, {}, admin)).rejects.toThrow('before payment starts');
    expect(f.job.payments).toEqual([]);
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    expect(f.logs.log).not.toHaveBeenCalled();
  });

  it('also prevents the owner from removing preliminary installation after project checkout starts', async () => {
    const f = fixture();
    f.estimate.payments.push({ type: 'MATERIAL', status: 'PENDING', stripeSessionId: 'cs_started' });
    await expect(f.workflow.cancelInstallation(f.job.id, {}, owner)).rejects.toThrow('before payment starts');
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
  });

  it.each(['MATERIAL', 'PERMIT'])('rechecks estimate-only %s checkout under the transaction before admin removal', async (type) => {
    const f = fixture();
    f.prisma.$transaction.mockImplementationOnce(async (work) => {
      f.estimate.payments.push({ type, status: 'PENDING', stripeSessionId: 'cs_started' });
      return work(f.tx);
    });
    await expect(f.workflow.cancelInstallation(f.job.id, {}, admin)).rejects.toThrow('before payment starts');
    expect(f.job.payments).toEqual([]);
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
  });

  it('rechecks payment start under the transaction before admin editing', async () => {
    const f = fixture();
    f.prisma.$transaction.mockImplementationOnce(async (work) => {
      f.estimate.payments.push({ type: 'MATERIAL', status: 'PENDING', stripeSessionId: 'cs_started' });
      return work(f.tx);
    });
    await expect(f.workflow.updateInstallationRequest(f.job.id, request, admin)).rejects.toThrow('before payment starts');
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
  });

  it('blocks admin removal while an installation deposit checkout is open', async () => {
    const f = fixture();
    f.job.payments.push({ type: 'INSTALLATION_DEPOSIT', status: 'PENDING', stripeSessionId: 'cs_started' });
    await expect(f.workflow.cancelInstallation(f.job.id, {}, admin)).rejects.toThrow('Cancel the active');
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
  });

  it('rechecks installation deposit checkout before admin removal', async () => {
    const f = fixture();
    f.prisma.$transaction.mockImplementationOnce(async (work) => {
      f.job.payments.push({ type: 'INSTALLATION_DEPOSIT', status: 'PENDING', stripeSessionId: 'cs_started' });
      return work(f.tx);
    });
    await expect(f.workflow.cancelInstallation(f.job.id, {}, admin)).rejects.toThrow('payments changed');
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
  });

  it.each(['closed', 'ordered'])('blocks admin editing of a %s estimate', async (state) => {
    const f = fixture();
    if (state === 'closed') f.estimate.status.name = 'Closed';
    else f.estimate.order = { id: 15 };
    await expect(f.workflow.updateInstallationRequest(f.job.id, request, admin)).rejects.toThrow();
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
  });

  it('allows removal with an unused canceled payment', async () => {
    const f = fixture();
    f.estimate.payments.push({ type: 'MATERIAL', status: 'CANCELED', stripeSessionId: null });
    await expect(f.workflow.cancelInstallation(f.job.id, {}, admin)).resolves.toBeNull();
  });
});

describe('Admin cancellation after the installation deposit is paid', () => {
  function paidFixture() {
    const f = fixture();
    f.job.status = 'MEASUREMENT_SCHEDULING';
    const deposit = { id: 51, type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: dec(250), paidAt: new Date(0) };
    f.job.payments.push(deposit);
    f.estimate.payments.push(deposit);
    f.estimate.installationJob = f.job;
    f.estimate.totalPayable = dec(1000);
    f.estimate.paymentPlanSnapshot = { version: 1, name: 'Default', planId: 1, definition: defaultPlan };
    return f;
  }

  const unavailable = { canCancelPaidInstallation: false, paidInstallationCancellationBlock: null };
  const available = { canCancelPaidInstallation: true, paidInstallationCancellationBlock: null };

  it('keeps preliminary removal separate from paid cancellation', async () => {
    const unpaid = fixture();
    await expect(unpaid.workflow.findJob(unpaid.job.id, admin)).resolves.toMatchObject(unavailable);
  });

  it('hides staff controls from the owner and denies unrelated operators', async () => {
    const f = paidFixture();
    await expect(f.workflow.findJobByEstimate(f.estimate.id, owner)).resolves.toMatchObject(unavailable);
    await expect(f.workflow.cancelInstallation(f.job.id, {}, owner)).rejects.toThrow('only company staff');
    f.estimate.materialRevisions = [{ id: 3, activeSlot: 1 }];
    await expect(f.workflow.findJob(f.job.id, owner)).resolves.toMatchObject(unavailable);
    await expect(f.workflow.findJobByEstimate(f.estimate.id, { id: 99, role: { name: 'operator' } }))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps a legacy order without a plan eligible for the operator who owns it', async () => {
    const f = paidFixture();
    const operator = { id: owner.id, role: { name: 'operator' } } as const;
    f.estimate.user.role = operator.role;
    f.estimate.paymentPlanSnapshot = null;
    f.estimate.order = { id: 10, status: { name: 'Pending' }, deliveries: [], extraCharges: [] };
    f.estimate.status.name = 'Ordered';
    await expect(f.workflow.findJob(f.job.id, operator)).resolves.toMatchObject(available);
    await expect(f.workflow.cancelInstallation(f.job.id, {}, operator)).resolves.toMatchObject({
      ...unavailable, status: 'CANCELED',
    });
  });

  it('retains the record and payment, stores the reason and cancels appointments', async () => {
    const f = fixture();
    f.job.status = 'MEASUREMENT_SCHEDULING';
    const deposit = { id: 51, type: 'INSTALLATION_DEPOSIT', status: 'PAID', amount: dec(250), paidAt: new Date(0) };
    f.job.payments.push(deposit);
    f.estimate.payments.push(deposit, { type: 'MATERIAL', status: 'PAID' });
    const paymentBefore = { ...deposit };

    const result = await f.workflow.cancelInstallation(f.job.id, { reason: '  Customer changed scope  ' }, admin);

    expect(result).toMatchObject({ id: f.job.id, status: 'CANCELED', cancellationReason: 'Customer changed scope' });
    expect(result.canceledAt).toBeInstanceOf(Date);
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
    expect(f.job.payments).toEqual([paymentBefore]);
    expect(f.tx.installationAppointment.updateMany).toHaveBeenCalledWith({
      where: {
        jobId: f.job.id,
        status: { in: ['PROPOSED', 'ACCEPTED', 'RESCHEDULE_REQUESTED'] },
      },
      data: { status: 'CANCELED' },
    });
    expect(f.logs.log).toHaveBeenCalledWith(expect.objectContaining({
      action: 'UPDATE', entityId: f.job.id, userId: admin.id,
      after: { status: 'CANCELED', cancellationReason: 'Customer changed scope' },
    }));
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      recipientId: owner.id, actorId: admin.id,
      dedupeKey: `installation:${f.job.id}:canceled:owner`,
    }));
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
  });

  const restrictions: [string, string | null, (f: ReturnType<typeof fixture>) => void][] = [
    ['canceled estimate', null, ({ estimate }) => { estimate.status.name = 'Canceled'; }],
    ['in progress', 'IN_PROGRESS', ({ job }) => { job.status = 'IN_PROGRESS'; }],
    ['completed', 'COMPLETED', ({ job }) => { job.status = 'COMPLETED'; }],
    ['paid balance', 'INSTALLATION_PAID', ({ job }) => job.payments.push({ type: 'INSTALLATION', status: 'PAID' })],
    ['refunded deposit', 'DEPOSIT_REFUNDED', ({ job }) => { job.payments[0].status = 'REFUNDED'; }],
    ['placed order', 'ORDER_WITH_PLAN', ({ estimate }) => {
      estimate.order = { id: 10, status: { name: 'Pending' }, deliveries: [], extraCharges: [] };
      estimate.status.name = 'Ordered';
    }],
    ['pending material revision', 'MATERIAL_REVISION', ({ estimate }) => { estimate.materialRevisions = [{ id: 4, activeSlot: 1 }]; }],
    ['installation checkout', 'OPEN_CHECKOUT', ({ job, estimate }) => {
      const payment = { type: 'INSTALLATION', status: 'PENDING', stripeSessionId: 'cs_started' };
      job.payments.push(payment);
      estimate.payments.push(payment);
    }],
    ['estimate-only checkout', 'OPEN_CHECKOUT', ({ estimate }) => estimate.payments.push(
      { type: 'INSTALLMENT', status: 'PENDING', stripeSessionId: 'cs_material' },
    )],
    ['payment intent without a session', 'OPEN_CHECKOUT', ({ estimate }) => estimate.payments.push(
      { type: 'INSTALLMENT', status: 'PENDING', stripePaymentIntentId: 'pi_started', stripeSessionId: null },
    )],
  ];

  async function expectCancellationBlocked(f: ReturnType<typeof fixture>) {
    await expect(f.workflow.cancelInstallation(f.job.id, {}, admin)).rejects.toBeInstanceOf(HttpException);
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    expect(f.tx.installationAppointment.updateMany).not.toHaveBeenCalled();
    expect(f.logs.log).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  }

  it.each(restrictions)('reports and enforces the same restriction for %s', async (_, block, restrict) => {
    const f = paidFixture();
    restrict(f);
    const expected = { canCancelPaidInstallation: false, paidInstallationCancellationBlock: block };
    await expect(f.workflow.findJob(f.job.id, admin)).resolves.toMatchObject(expected);
    await expect(f.workflow.findJobByEstimate(f.estimate.id, admin)).resolves.toMatchObject(expected);
    await expectCancellationBlocked(f);
  });

  it.each(restrictions)('rechecks a concurrent change under the lock for %s', async (_, _block, restrict) => {
    const f = paidFixture();
    await expect(f.workflow.findJob(f.job.id, admin)).resolves.toMatchObject(available);
    f.prisma.$transaction.mockImplementationOnce(async (work) => {
      restrict(f);
      return work(f.tx);
    });
    await expectCancellationBlocked(f);
  });
});
