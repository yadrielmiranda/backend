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
