import type { AuthUser } from '@/auth/types/auth-user.type';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { PlanSnapshot, planRows } from '@/payment-plans/payment-plan';
import { buildPaymentSchedule } from '@/payment-plans/payment-schedule';
import { InstallationWorkflowController } from './installation-workflow.controller';
import { InstallationWorkflowService } from './installation-workflow.service';
import { InstallationAppointmentResponse } from './dto/installation-workflow.dto';

const admin = { id: 1, role: { name: 'admin' } } as AuthUser;

// Reproduce la orden con City Fee pendiente y las cuotas 50/40 ya pagadas.
function fixture(releasePaid = true) {
  const amounts = { material: '435.06', installation: '450.00', permit: '1500.00', city: '0.00' };
  const snapshot: PlanSnapshot = {
    version: 1, planId: 2, name: '50/40/10',
    definition: {
      withInstallation: [
        { milestone: 'ORDER', basis: 'PROJECT', percent: 50 },
        { milestone: 'RELEASE', basis: 'PROJECT', percent: 40 },
        { milestone: 'COMPLETE', basis: 'PROJECT', percent: 10 },
      ],
      withoutInstallation: [{ milestone: 'ORDER', basis: 'MATERIAL', percent: 100 }],
    },
  };
  snapshot.locked = { amounts, rows: planRows(snapshot, amounts, true), at: '2026-09-16' };
  snapshot.adjustments = [{ sequence: 101, kind: 'CITY_FEE', milestone: 'ORDER', title: 'City Fee adjustment', description: '', amount: '200.00', amounts: { ...amounts, city: '200.00' } }];
  const payments: any[] = [
    { type: 'INSTALLATION_DEPOSIT', status: 'PAID', sequence: 1, baseAmount: '250.00' },
    { type: 'INSTALLMENT', status: 'PAID', sequence: 1, baseAmount: '942.53' },
  ];
  if (releasePaid) payments.push({ type: 'INSTALLMENT', status: 'PAID', sequence: 2, baseAmount: '954.02' });
  const estimate: any = {
    id: 32, idUser: 7, number: '190932', units: 2,
    totalPayable: amounts.material, paymentPlanSnapshot: snapshot, payments,
    status: { name: 'Ordered' },
    order: { id: 12, number: 'ORD-1012', status: { name: 'Ready to pick up' }, fulfillmentMethod: 'INSTALLATION_DELIVERY', deliveries: [] },
  };
  const job: any = {
    id: 20, estimateId: 32, estimate, status: 'INSTALLATION_PAYMENT_PENDING',
    quotes: [{ id: 1, version: 1, status: 'APPROVED', total: amounts.installation, lines: [] }],
    permit: { status: 'APPROVED', permitFeeSnapshot: amounts.permit, cityFee: '200.00' },
    payments, appointments: [], revisions: [], measurements: [],
  };
  estimate.installationJob = job;
  const tx: any = {
    $queryRaw: jest.fn(async () => [{ id: estimate.id, paymentPlanSnapshot: snapshot }]),
    estimate: { findUnique: jest.fn(async () => estimate) },
    installationJob: {
      findUnique: jest.fn(async () => job),
      update: jest.fn(async ({ data }) => Object.assign(job, data)),
    },
    installationAppointment: {
      findMany: jest.fn(async () => job.appointments),
      findUnique: jest.fn(async ({ where }) => ({ ...job.appointments.find(ap => ap.id === where.id), job })),
      create: jest.fn(async ({ data }) => {
        const appointment = { id: 31, status: 'PROPOSED', ...data };
        job.appointments.push(appointment);
        return appointment;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        const matches = job.appointments.filter(ap =>
          Object.entries(where).every(([key, value]) => ap[key] === value));
        matches.forEach(ap => Object.assign(ap, data));
        return { count: matches.length };
      }),
    },
    installationPermit: { findUnique: jest.fn(async () => job.permit) },
    orderStatus: { findUnique: jest.fn(async () => ({ id: 6, name: 'Installation in progress' })) },
    order: { update: jest.fn(async () => Object.assign(estimate.order, { status: { name: 'Installation in progress' } })) },
    eventLog: { create: jest.fn() },
    estimateAgreement: { findMany: jest.fn(async () => []) },
  };
  tx.$transaction = jest.fn(async work => work(tx));
  const notifications = { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() };
  const workflow = new InstallationWorkflowService(tx, {} as never, {} as never, {} as never, {} as never, notifications as never);
  return { job, estimate, tx, workflow, notifications };
}

describe('Installation scheduling follows the payment plan', () => {
  const propose = { type: 'INSTALLATION', startsAt: '2026-09-25T13:00:00Z' } as const;
  const override = (payment: object | null, status = 'PAYMENT_DUE') =>
    ({ id: 15, type: 'INSTALLATION_OVERRIDE', status, payment });
  const partialRefund = { status: 'PAID', originalBaseAmount: '100', netPaidBaseAmount: '75', refundedAmount: '25' };
  const creditedRefund = { status: 'REFUNDED', originalBaseAmount: '100', netPaidBaseAmount: '0',
    refundedAmount: '100', refundCreditAmount: '100' };

  it.each([
    ['partial refund', [override(partialRefund)], false, false],
    ['under review', [override({ ...creditedRefund, refundReviewPending: true })], false, false],
    ['approved credit', [override(creditedRefund)], true, true],
    ['canceled delivery', [override(null, 'CANCELED')], true, true],
    ['other deliveries', [{ ...override(null), type: 'STANDARD' }, { ...override(null), type: 'PRE_DELIVERY' }], true, true],
    ['completed exception', [override(partialRefund, 'COMPLETED')], true, false],
    ['later exception', [override(creditedRefund, 'COMPLETED'), override(null)], false, true],
  ] as const)('returns the same payment checks as scheduling and starting for %s', async (_, deliveries, schedule, start) => {
    const f = fixture();
    f.job.status = 'SCHEDULED';
    f.estimate.order.deliveries = deliveries;
    f.tx.orderDelivery = { update: jest.fn() };
    const result = await f.workflow.findJob(20, admin);
    expect(result.installationPaymentReadiness).toEqual({ schedule, start });
    expect(f.tx.estimate.findUnique).toHaveBeenCalledTimes(1);
    const appointment = f.workflow.proposeAppointment(20, propose, admin);
    if (schedule) await expect(appointment).resolves.toMatchObject({ status: 'SCHEDULING' });
    else await expect(appointment).rejects.toThrow('delivery charge must be paid before scheduling');
    f.job.status = 'SCHEDULED';
    const begin = f.workflow.startJob(20, admin);
    if (start) await expect(begin).resolves.toMatchObject({ status: 'IN_PROGRESS' });
    else await expect(begin).rejects.toThrow('delivery charge must be paid before installation');
  });

  it('limits readiness to authorized staff and keeps cancellation and permit controls independent', async () => {
    const f = fixture();
    f.job.status = 'SCHEDULED';
    f.job.permit.status = 'SUBMITTED';
    const operator = { id: 7, role: { name: 'operator' } } as AuthUser;
    const staff = await f.workflow.findJobByEstimate(32, operator);
    expect(staff?.installationPaymentReadiness).toEqual({ schedule: true, start: true });
    await expect(f.workflow.findJob(20, { ...operator, id: 19 })).rejects.toThrow('not found');
    f.estimate.installationJob = undefined; // No circular test-only references across the HTTP boundary.
    for (const role of ['dealer', 'client']) {
      const owner = { id: 7, role: { name: role } } as AuthUser;
      expect(await f.workflow.findJob(20, owner)).not.toHaveProperty('installationPaymentReadiness');
      expect(presentApiResponse(staff, owner)).not.toHaveProperty('installationPaymentReadiness');
    }
    f.job.canceledAt = new Date();
    expect(await f.workflow.findJob(20, admin)).not.toHaveProperty('installationPaymentReadiness');
  });

  it('checks the approved legacy amount only at start and the estimate refund guard at both steps', async () => {
    const f = fixture();
    f.job.status = 'SCHEDULED';
    f.estimate.paymentPlanSnapshot = null;
    f.job.payments = [{ type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250' }];
    f.estimate.payments = [...f.job.payments, { type: 'MATERIAL', ...partialRefund }];
    f.tx.payment = { findMany: jest.fn(async () => f.estimate.payments.filter(p => p.type !== 'MATERIAL')) };
    const read = async () => (await f.workflow.findJob(20, admin)).installationPaymentReadiness;
    expect(await read()).toEqual({ schedule: true, start: false });
    await expect(f.workflow.startJob(20, admin)).rejects.toThrow('fully paid');
    f.estimate.manualDiscount = { scope: 'MULTIPLE', installation: { type: 'AMOUNT', value: '100' } };
    f.job.payments.push({ type: 'INSTALLATION', ...creditedRefund });
    expect(await read()).toEqual({ schedule: true, start: true });
    f.estimate.payments.push({ type: 'INSTALLATION', ...partialRefund });
    expect(await read()).toEqual({ schedule: false, start: false });
    await expect(f.workflow.proposeAppointment(20, propose, admin)).rejects.toThrow('refund or balance');
    await expect(f.workflow.startJob(20, admin)).rejects.toThrow('refund or balance');
  });

  it('uses the credited principal and the approved quote for legacy installation status without a plan', async () => {
    const f = fixture();
    f.job.estimate.paymentPlanSnapshot = null;
    f.job.payments.splice(0, f.job.payments.length,
      { type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250', amount: '257.50',
        netPaidBaseAmount: '200', refundCreditAmount: '25' },
      { type: 'INSTALLATION', status: 'PAID', baseAmount: '50' },
      { type: 'MATERIAL', status: 'PAID', baseAmount: '200' });
    const current = await f.workflow.findJobByEstimate(32, admin);
    expect(current?.legacyPaymentSummary).toEqual({ depositCredited: '225.00', installationBalance: '175.00' });
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    f.job.status = 'DEPOSIT_PAYMENT_PENDING';
    f.job.payments.length = 0;
    f.job.depositAmountSnapshot = '250';
    f.job.estimate.manualDiscount = { scope: 'MULTIPLE', installation: { type: 'PERCENTAGE', value: '50' } };
    const deposit = await f.workflow.findJobByEstimate(32, admin);
    expect(deposit?.legacyPaymentSummary).toEqual({ depositCredited: '0.00', depositDue: '225.00' });
  });

  it.each(['job', 'estimate'])('reconciles an already blocked installation when opened through %s', async route => {
    const f = fixture();
    const result = route === 'job'
      ? await f.workflow.findJob(20, admin)
      : await f.workflow.findJobByEstimate(32, admin);
    expect(result?.status).toBe('INSTALLATION_PAID');
    expect(result?.legacyPaymentSummary).toBeUndefined();
    expect(result?.paymentSchedule).toMatchObject({ canInstall: true, paid: '2146.55', balance: '438.51' });
    expect(result?.paymentSchedule?.next).toMatchObject({ kind: 'CITY_FEE', balance: '200.00', status: 'DUE' });
    expect(f.tx.installationJob.update).toHaveBeenCalledTimes(1);
    await f.workflow.findJob(20, admin);
    expect(f.tx.installationJob.update).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });

  it('proposes, accepts and starts installation while City Fee remains payable', async () => {
    const f = fixture();
    await f.workflow.proposeAppointment(20, { type: 'INSTALLATION', startsAt: '2026-09-25T13:00:00Z' }, admin);
    expect(f.job.status).toBe('SCHEDULING');
    await f.workflow.respondAppointment(31, { response: InstallationAppointmentResponse.ACCEPT }, { id: 7, role: { name: 'client' } } as AuthUser);
    expect(f.job.appointments[0].status).toBe('ACCEPTED');
    expect(f.job.status).toBe('SCHEDULED');
    await f.workflow.startJob(20, admin);
    expect(f.job.status).toBe('IN_PROGRESS');
    expect(f.estimate.order.status.name).toBe('Installation in progress');
    expect(buildPaymentSchedule(f.estimate)?.next).toMatchObject({ kind: 'CITY_FEE', balance: '200.00', status: 'DUE' });
    expect(buildPaymentSchedule(f.estimate)?.rows.find(row => row.sequence === 3)?.status).toBe('UPCOMING');
    expect(f.estimate.payments).toHaveLength(3);
  });

  it.each([false, true])('announces the final installment on completion only if City Fee is already settled (%s)', async cityFeeSettled => {
    const f = fixture();
    f.job.status = 'IN_PROGRESS';
    f.estimate.order.status.name = 'Installation in progress';
    if (cityFeeSettled) f.estimate.payments.push({ type: 'INSTALLMENT', status: 'PAID', sequence: 101, baseAmount: '200.00' });
    f.estimate.user = {
      id: 7, role: { name: 'client' }, isActive: true, firstName: 'Robin', lastName: 'Test',
      email: 'robin@example.test', phone: '+12025550100', street: '100 Test Street',
      city: 'Miami', state: 'FL', postalCode: '33101',
    };
    f.tx.orderStatus.findUnique.mockResolvedValue({ id: 7, name: 'Installed' });
    f.tx.order.update.mockImplementation(async () => Object.assign(f.estimate.order, { status: { name: 'Installed' } }));
    f.tx.eventLog.findMany = jest.fn(async () => []);
    f.tx.eventLog.createMany = jest.fn();
    const controller = new InstallationWorkflowController(f.workflow);
    await controller.complete(20, { user: admin } as never);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    const [notice, db] = f.notifications.createAndSend.mock.calls[0];
    expect(db).toBe(f.tx);
    expect(notice.recipientId).toBe(7);
    if (cityFeeSettled) {
      expect(notice.message).toContain('The status of your order #ORD-1012 has changed to "Installed".');
      expect(notice.message).toContain('$238.51');
    } else {
      expect(notice.message).toBe('Installation completed for Order #ORD-1012.');
    }
    expect(notice.message).not.toContain('City Fee');
    expect(notice.actionUrl).toContain('/orders/12');
  });

  it('keeps scheduling and starting blocked when the required release installment is unpaid', async () => {
    const f = fixture(false);
    expect((await f.workflow.findJob(20, admin)).status).toBe('INSTALLATION_PAYMENT_PENDING');
    await expect(f.workflow.proposeAppointment(20, { type: 'INSTALLATION', startsAt: '2026-09-25T13:00:00Z' }, admin)).rejects.toThrow('paid before scheduling');
    f.job.status = 'SCHEDULED';
    expect((await f.workflow.findJob(20, admin)).installationPaymentReadiness).toEqual({ schedule: false, start: false });
    await expect(f.workflow.startJob(20, admin)).rejects.toThrow('installments required before installation');
    expect(f.tx.installationAppointment.create).not.toHaveBeenCalled();
    expect(f.tx.order.update).not.toHaveBeenCalled();
  });

  it('keeps the managed permit approval requirement before installation starts', async () => {
    const f = fixture();
    f.job.status = 'SCHEDULED';
    f.job.permit.status = 'SUBMITTED';
    await expect(f.workflow.startJob(20, admin)).rejects.toThrow('permit must be approved');
    expect(f.tx.order.update).not.toHaveBeenCalled();
  });

  it('checks access before reconciling a blocked job', async () => {
    const f = fixture();
    await expect(f.workflow.findJob(20, { id: 99, role: { name: 'client' } } as AuthUser)).rejects.toThrow('not found');
    expect(f.tx.$transaction).not.toHaveBeenCalled();
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
  });

  it('does not resume a canceled job when a stale page requests a start', async () => {
    const f = fixture();
    const previouslyScheduled = { ...f.job, status: 'SCHEDULED' };
    jest.spyOn(f.workflow, 'findJob').mockResolvedValueOnce(previouslyScheduled as never);
    f.job.status = 'CANCELED';
    f.job.canceledAt = new Date();
    await expect(f.workflow.startJob(20, admin)).rejects.toMatchObject({ status: 409 });
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    expect(f.tx.order.update).not.toHaveBeenCalled();
    expect(f.tx.eventLog.create).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });
});

describe('Concurrent installation changes', () => {
  const staff = { user: admin } as never;
  const owner = { user: { id: 7, role: { name: 'client' } } } as never;
  const closed = { status: 409, response: { code: 'INSTALLATION_CLOSED' } };
  const stageChanged = { status: 409, response: { code: 'INSTALLATION_STAGE_CHANGED' } };

  function activeJob(status = 'IN_PROGRESS') {
    const f = fixture();
    const { job, estimate, tx } = f;
    job.status = status;
    job.appointments.push({ id: 31, jobId: job.id, type: 'INSTALLATION', status: 'ACCEPTED' });
    if (status !== 'SCHEDULED') estimate.order.status.name = 'Installation in progress';
    // A prior read must not see another transaction's changes through shared references.
    tx.installationJob.findUnique.mockImplementation(async () => structuredClone(job));
    tx.orderStatus.findUnique.mockImplementation(async ({ where }) => ({
      id: where.name === 'Installed' ? 7 : 6, name: where.name,
    }));
    tx.order.update.mockImplementation(async ({ data }) => Object.assign(estimate.order, data, {
      status: { name: data.statusId === 7 ? 'Installed' : 'Installation in progress' },
    }));
    tx.eventLog.findMany = jest.fn(async () => []);
    tx.eventLog.createMany = jest.fn();
    const onLock = (change: () => void) => tx.$queryRaw.mockImplementationOnce(async () => {
      change();
      return [{ id: estimate.id, paymentPlanSnapshot: estimate.paymentPlanSnapshot }];
    });
    return { ...f, controller: new InstallationWorkflowController(f.workflow), onLock };
  }

  function expectNoChanges({ tx, notifications }: ReturnType<typeof activeJob>) {
    expect(tx.installationJob.update).not.toHaveBeenCalled();
    expect(tx.installationAppointment.updateMany).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
    expect(tx.eventLog.create).not.toHaveBeenCalled();
    expect(notifications.createAndSend).not.toHaveBeenCalled();
    expect(notifications.createAndSendToRoles).not.toHaveBeenCalled();
  }

  describe.each([true, false])('delivery at installation start (payment plan: %s)', planned => {
    function scheduled() {
      const f = activeJob('SCHEDULED');
      const { job, estimate, tx } = f;
      if (!planned) {
        estimate.paymentPlanSnapshot = null;
        job.payments = estimate.payments = [
          { type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250.00' },
          { type: 'INSTALLATION', status: 'PAID', baseAmount: '200.00' },
        ];
        tx.payment = { findMany: jest.fn(async () => job.payments) };
      }
      tx.orderDelivery = { update: jest.fn() };
      const start = () => f.controller.start(job.id, staff);
      return { ...f, order: estimate.order, start };
    }

    const paid = { status: 'PAID', originalBaseAmount: '300', netPaidBaseAmount: '300' };
    const charge = { id: 51, type: 'INSTALLATION_OVERRIDE', status: 'READY_TO_SCHEDULE', payment: paid };

    it.each([
      ['new unpaid charge', null],
      ['partial refund', { ...paid, netPaidBaseAmount: '250', refundedAmount: '50' }],
      ['refund under review', { ...paid, refundReviewPending: true }],
    ] as const)('blocks a %s saved before the start acquires the lock', async (_, payment) => {
      const f = scheduled();
      if (payment) f.order.deliveries = [charge];
      f.onLock(() => {
        f.order.deliveries = [{ ...charge, status: payment ? charge.status : 'PAYMENT_DUE', payment }];
      });
      await expect(f.start()).rejects.toThrow('delivery charge must be paid before installation');
      expect(f.job.status).toBe('SCHEDULED');
      expect(f.job.appointments[0].status).toBe('ACCEPTED');
      expect(f.tx.orderDelivery.update).not.toHaveBeenCalled();
      expectNoChanges(f);
    });

    it.each([false, true])('waits for a newly selected pre-delivery to be completed (paid: %s)', async isPaid => {
      const f = scheduled();
      f.order.status.name = 'Preparing for pickup';
      f.onLock(() => {
        f.order.fulfillmentMethod = 'COMPANY_DELIVERY';
        f.order.deliveries = [{
          ...charge, type: 'PRE_DELIVERY', status: isPaid ? charge.status : 'PAYMENT_DUE', payment: isPaid ? paid : null,
        }];
      });
      await expect(f.start()).rejects.toThrow('The order must be delivered beforehand');
      expectNoChanges(f);
      f.order.status.name = 'Delivered';
      Object.assign(f.order.deliveries[0], { status: 'COMPLETED', payment: paid });
      f.order.deliveries.push({ id: 52, type: 'REDELIVERY', status: 'PAYMENT_DUE', payment: null });
      await expect(f.start()).resolves.toMatchObject({ status: 'IN_PROGRESS' });
      expect(f.tx.orderDelivery.update).not.toHaveBeenCalled();
    });

    it.each([paid, { ...paid, netPaidBaseAmount: '250', refundedAmount: '50', refundCreditAmount: '50' }])(
      'completes a newly covered charge exactly once (net $netPaidBaseAmount)', async payment => {
        const f = scheduled();
        f.onLock(() => { f.order.deliveries = [{ ...charge, payment }]; });
        await expect(f.start()).resolves.toMatchObject({ status: 'IN_PROGRESS' });
        expect(f.tx.orderDelivery.update).toHaveBeenCalledTimes(1);
        expect(f.tx.orderDelivery.update).toHaveBeenCalledWith({
          where: { id: charge.id }, data: { status: 'COMPLETED', completedAt: expect.any(Date) },
        });
        expect(f.tx.eventLog.create).toHaveBeenCalledTimes(1);
        expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
      },
    );

    it('only completes the replacement charge when the original charge was canceled', async () => {
      const f = scheduled();
      f.order.deliveries = [charge];
      f.onLock(() => {
        f.order.deliveries = [{ ...charge, status: 'CANCELED' }, { ...charge, id: 52 }];
      });
      await f.start();
      expect(f.tx.orderDelivery.update).toHaveBeenCalledTimes(1);
      expect(f.tx.orderDelivery.update).toHaveBeenCalledWith({
        where: { id: 52 }, data: { status: 'COMPLETED', completedAt: expect.any(Date) },
      });
    });

    it.each(['CANCELED', 'COMPLETED'])('does not overwrite a charge that became %s', async status => {
      const f = scheduled();
      f.order.deliveries = [charge];
      f.onLock(() => { f.order.deliveries = [{ ...charge, status }]; });
      await expect(f.start()).resolves.toMatchObject({ status: 'IN_PROGRESS' });
      expect(f.tx.orderDelivery.update).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['addLine', 'IN_PROGRESS', 'APPROVED'],
    ['removeLine', 'QUOTE_DRAFT', 'DRAFT'],
    ['rebuild', 'QUOTE_DRAFT', 'DRAFT'],
    ['submit', 'QUOTE_DRAFT', 'DRAFT'],
    ['adminDecision', 'ADMIN_APPROVAL_PENDING', 'PENDING_ADMIN_APPROVAL'],
    ['customerDecision', 'CUSTOMER_APPROVAL_PENDING', 'PENDING_CUSTOMER_APPROVAL'],
  ] as const)('blocks %s from an open screen if the installation closed first', async (action, stage, quoteStatus) => {
    const f = activeJob(stage);
    const { controller, job, estimate } = f;
    const actor = action === 'customerDecision' ? owner : staff;
    const quote = job.quotes[0];
    quote.status = quoteStatus;
    quote.lines.push({ id: 15, origin: 'FIELD_ADDED', serviceId: 2, adjustedAmount: '450.00' });
    const { quoteReviewToken } = await controller.findOne(job.id, actor);
    const before = structuredClone({ quote, payments: estimate.payments, plan: estimate.paymentPlanSnapshot });
    f.onLock(() => {
      job.status = 'COMPLETED';
      job.completedAt = new Date(0);
      estimate.order.status.name = 'Installed';
    });
    const run = () => {
      switch (action) {
        case 'addLine': return controller.addLine(job.id, { serviceId: 3, origin: 'FIELD_ADDED' }, actor);
        case 'removeLine': return controller.removeLine(job.id, 15, actor);
        case 'rebuild': return controller.rebuild(job.id, actor);
        case 'submit': return controller.submit(job.id, {}, actor);
        default:
          expect(quoteReviewToken).toBeTruthy();
          return controller[action](job.id, { decision: 'APPROVED', reviewToken: quoteReviewToken! }, actor);
      }
    };
    await expect(run()).rejects.toMatchObject(closed);
    const detail = await controller.findOne(job.id, actor);
    expect(detail.quoteReviewToken).toBeNull();
    expect(detail.quotes[0].id).toBe(before.quote.id);
    expect(job).toMatchObject({ status: 'COMPLETED', completedAt: new Date(0), quotes: [before.quote] });
    expect(estimate.order.status.name).toBe('Installed');
    expect(estimate.payments).toEqual(before.payments);
    expect(estimate.paymentPlanSnapshot).toEqual(before.plan);
    expectNoChanges(f);
  });

  for (const action of ['start', 'complete'] as const) {
    it.each(['DRAFT', 'PENDING_ADMIN_APPROVAL', 'PENDING_CUSTOMER_APPROVAL'])(
      `blocks ${action} when a %s quote was already open`, async status => {
        const f = activeJob(action === 'start' ? 'SCHEDULED' : 'IN_PROGRESS');
        f.job.quotes.unshift({ id: 2, version: 2, status, total: '350.00', lines: [] });
        await expect(f.controller[action](f.job.id, staff)).rejects.toMatchObject(stageChanged);
        expectNoChanges(f);
      },
    );

    it('stops ' + action + ' when the order stage changes while waiting for the lock', async () => {
      const f = activeJob(action === 'start' ? 'SCHEDULED' : 'IN_PROGRESS');
      f.onLock(() => { f.estimate.order.status.name = 'In production'; });
      await expect(f.controller[action](f.job.id, staff)).rejects.toMatchObject(stageChanged);
      expectNoChanges(f);
    });

    it.each(['COMPLETED', 'completedAt', 'Installed'])(`blocks a stale ${action} on %s alone`, async marker => {
      const f = activeJob(action === 'start' ? 'SCHEDULED' : 'IN_PROGRESS');
      f.onLock(() => {
        if (marker === 'COMPLETED') f.job.status = 'COMPLETED';
        if (marker === 'completedAt') f.job.completedAt = new Date(0);
        if (marker === 'Installed') f.estimate.order.status.name = 'Installed';
      });
      await expect(f.controller[action](f.job.id, staff)).rejects.toMatchObject(closed);
      expectNoChanges(f);
    });

    it.each(['DRAFT', 'APPROVED'])(`blocks ${action} if a newer %s quote arrives without a job status change`, async status => {
      const f = activeJob(action === 'start' ? 'SCHEDULED' : 'IN_PROGRESS');
      f.onLock(() => {
        if (status === 'APPROVED') f.job.quotes[0].status = 'SUPERSEDED';
        f.job.quotes.unshift({ id: 2, version: 2, status, total: '350.00', lines: [] });
      });
      await expect(f.controller[action](f.job.id, staff)).rejects.toMatchObject(stageChanged);
      expect(f.job.quotes[0]).toMatchObject({ id: 2, status });
      expectNoChanges(f);
    });
  }

  it('does not complete a job that returned to quote editing before the lock', async () => {
    const f = activeJob();
    f.onLock(() => {
      f.job.status = 'QUOTE_DRAFT';
      f.job.quotes.unshift({ id: 2, version: 2, status: 'DRAFT', total: '550.00', lines: [] });
    });
    await expect(f.controller.complete(f.job.id, staff)).rejects.toMatchObject(stageChanged);
    expect(f.job.status).toBe('QUOTE_DRAFT');
    expect(f.estimate.order.status.name).toBe('Installation in progress');
    expectNoChanges(f);
  });

  it('starts and completes once when two completion requests read the same in-progress job', async () => {
    const { tx, controller, estimate, job, notifications } = activeJob('SCHEDULED');
    const payments = structuredClone(estimate.payments);
    await expect(controller.start(job.id, staff)).resolves.toMatchObject({ status: 'IN_PROGRESS' });
    tx.$transaction.mockImplementationOnce(async work => {
      await expect(controller.complete(job.id, staff)).resolves.toMatchObject({ status: 'COMPLETED' });
      return work(tx);
    });
    await expect(controller.complete(job.id, staff)).rejects.toMatchObject(closed);
    expect(job).toMatchObject({ status: 'COMPLETED', completedAt: expect.any(Date), appointments: [{ status: 'COMPLETED' }] });
    expect(estimate.order.status.name).toBe('Installed');
    expect(estimate.payments).toEqual(payments);
    expect(tx.order.update).toHaveBeenCalledTimes(2);
    expect(tx.installationAppointment.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.eventLog.create.mock.calls.map(([{ data }]) => data.action)).toEqual(['START', 'COMPLETE']);
    expect(notifications.createAndSend).toHaveBeenCalledTimes(2);
  });
});
