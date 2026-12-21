import { InstallationPermitStatus, Prisma } from '@prisma/client';
import { InstallationWorkflowController } from './installation-workflow.controller';
import { InstallationWorkflowService } from './installation-workflow.service';
import { buildPaymentSchedule } from '@/payment-plans/payment-schedule';
import { planRows, PlanSnapshot } from '@/payment-plans/payment-plan';
import type { AuthUser } from '@/auth/types/auth-user.type';

const admin = { id: 1, role: { name: 'admin' } } as AuthUser;

function fixture(status: InstallationPermitStatus = 'PAID', planned = false) {
  const permit = {
    id: 8,
    jobId: 3,
    status,
    permitFeeSnapshot: '1500.00',
    cityFee: null as Prisma.Decimal | null,
    notes: null as string | null,
    submittedAt: status === 'PAID' ? null : new Date('2026-09-01T12:00:00Z'),
    approvedAt: status === 'APPROVED' ? new Date('2026-09-02T12:00:00Z') : null,
    updatedAt: new Date('2026-09-02T12:00:00Z'),
  };
  const job = {
    id: 3, estimateId: 7, permit, canceledAt: null as Date | null,
    status: status === 'APPROVED' ? 'MATERIAL_PAYMENT_PENDING' : 'PERMIT_PROCESSING',
    quotes: [{ status: 'APPROVED', total: '2000.00' }], appointments: [],
  };
  const snapshot: PlanSnapshot = { version: 1, planId: 1, name: '50/40/10', definition: {
    withInstallation: [{ milestone: 'ORDER', basis: 'PROJECT', percent: 50 }, { milestone: 'RELEASE', basis: 'PROJECT', percent: 40 }, { milestone: 'COMPLETE', basis: 'PROJECT', percent: 10 }],
    withoutInstallation: [{ milestone: 'ORDER', basis: 'MATERIAL', percent: 100 }],
  } };
  const amounts = { material: '8000.00', installation: '2000.00', permit: '1500.00', city: '0.00' };
  snapshot.locked = { amounts, rows: planRows(snapshot, amounts, true), at: new Date().toISOString() };
  if (planned) job.status = 'MATERIAL_PAID';
  const estimate: any = { id: 7, idUser: 9, number: '190999', units: 2, totalPayable: '8000.00', status: { name: 'Ordered' },
    order: { id: 10, status: { name: 'Pending' } },
    paymentPlanSnapshot: planned ? snapshot : null,
    payments: planned ? [{ id: 12, type: 'INSTALLMENT', sequence: 1, status: 'PAID', baseAmount: '5750.00' }] : [],
    installationJob: job,
  };
  const db = {
    $queryRaw: jest.fn(async () => [{ id: 7, paymentPlanSnapshot: estimate.paymentPlanSnapshot }]),
    installationJob: {
      findUnique: jest.fn(async ({ select }) => select
        ? Object.fromEntries(Object.entries(job).filter(([key]) => select[key]))
        : { ...job }),
      update: jest.fn(async ({ data }) => Object.assign(job, data)),
    },
    eventLog: { findMany: jest.fn(async () => []), createMany: jest.fn() },
    installationPermit: {
      findUnique: jest.fn(async () => ({ ...permit })),
      update: jest.fn(async ({ data }) => {
        Object.assign(permit, data, { updatedAt: new Date() });
        if (data.cityFee !== undefined)
          permit.cityFee = new Prisma.Decimal(data.cityFee);
        return { ...permit };
      }),
    },
    estimate: { findFirst: jest.fn(async () => estimate), findUnique: jest.fn(async () => estimate), update: jest.fn(async ({ data }) => Object.assign(estimate, data)) },
    payment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    installationQuote: {
      findFirst: jest.fn().mockResolvedValue({ id: 4, status: 'APPROVED' }),
    },
    estimateAgreement: { findMany: jest.fn().mockResolvedValue([]) },
  };
  // El bloqueo serializa los reintentos como la transacción real del estimado.
  let tail = Promise.resolve();
  const prisma = {
    ...db,
    $transaction: jest.fn((work) => {
      const result = tail.then(() => work(db));
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    }),
  };
  const notifications = {
    createAndSend: jest.fn().mockResolvedValue(undefined),
  };
  const workflow = new InstallationWorkflowService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    notifications as never,
  );
  jest.spyOn(workflow, 'findJob').mockImplementation(
    async () =>
      ({
        id: 3,
        estimateId: 7,
        estimate,
        paymentSchedule: buildPaymentSchedule(estimate),
        status: job.status,
        canceledAt: job.canceledAt,
        permit: { ...permit },
      }) as never,
  );
  return { workflow, db, permit, notifications, estimate, job };
}

describe.each([false, true])('Canceled installation permits (payment plan: %s)', planned => {
  function beforeOrder(status: InstallationPermitStatus) {
    const f = fixture(status, planned);
    f.estimate.status.name = 'Active';
    f.estimate.order = null;
    f.estimate.payments = [{ type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250.00' }];
    if (planned) {
      f.job.status = 'MATERIAL_PAYMENT_PENDING';
      delete f.estimate.paymentPlanSnapshot.locked;
    }
    return f;
  }

  it.each([
    { action: 'submission', from: planned ? 'PAYMENT_PENDING' : 'PAID', dto: { status: 'SUBMITTED' } },
    { action: 'notes', from: 'SUBMITTED', dto: { status: 'SUBMITTED', notes: 'Changed' } },
    { action: 'approval', from: 'SUBMITTED', dto: { status: 'APPROVED', cityFee: 310 } },
    { action: 'City Fee correction', from: 'APPROVED', dto: { status: 'APPROVED', cityFee: 320 } },
  ] as const)('rejects $action after cancellation without changing the job, charges or notices', async ({ from, dto }) => {
    const f = beforeOrder(from);
    if (planned) f.estimate.paymentPlanSnapshot.installationCanceled = true;
    f.job.status = 'CANCELED';
    f.permit.notes = 'Previously recorded';
    if (from === 'APPROVED') f.permit.cityFee = new Prisma.Decimal(300);
    const original = { ...f.permit };
    const plan = structuredClone(f.estimate.paymentPlanSnapshot);
    const controller = new InstallationWorkflowController(f.workflow);
    await expect(controller.updatePermit(3, dto, { user: admin } as never)).rejects.toMatchObject({ status: 409 });
    expect(f.job.status).toBe('CANCELED');
    expect(f.permit).toEqual(original);
    expect(f.estimate.paymentPlanSnapshot).toEqual(plan);
    expect(f.db.installationPermit.update).not.toHaveBeenCalled();
    expect(f.db.installationJob.update).not.toHaveBeenCalled();
    expect(f.db.estimate.update).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });

  it('rejects a save when cancellation wins the estimate lock', async () => {
    const f = beforeOrder('SUBMITTED');
    f.db.$queryRaw.mockImplementationOnce(async () => {
      f.job.status = 'CANCELED';
      f.job.canceledAt = new Date();
      return [{ id: 7, paymentPlanSnapshot: f.estimate.paymentPlanSnapshot }];
    });
    await expect(f.workflow.updatePermit(3, { status: 'APPROVED', cityFee: 310 }, admin))
      .rejects.toMatchObject({ status: 409 });
    expect(f.job.canceledAt).toBeInstanceOf(Date);
    expect(f.db.installationPermit.update).not.toHaveBeenCalled();
    expect(f.db.installationJob.update).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });

  it('keeps permit history read-only when a previous edit overwrote the canceled status', async () => {
    const f = beforeOrder('SUBMITTED');
    f.job.canceledAt = new Date();
    await expect(f.workflow.updatePermit(3, { status: 'SUBMITTED', notes: 'New note' }, admin))
      .rejects.toMatchObject({ status: 409 });
    expect(f.db.installationPermit.update).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });
});

it.each(['PAYMENT_PENDING', 'SUBMITTED'] as const)(
  'does not change the permit of a canceled installation on payment reconciliation (%s)', async status => {
    const f = fixture(status);
    if (status === 'PAYMENT_PENDING') f.job.status = 'CANCELED';
    else f.job.canceledAt = new Date();
    const payment = { type: 'PERMIT' as const, installationJobId: 3, extraChargeId: null };
    await expect(f.workflow.markPaymentPaid(f.db as never, payment)).resolves.toBe(false);
    expect(f.db.installationPermit.update).not.toHaveBeenCalled();
    expect(f.db.installationJob.update).not.toHaveBeenCalled();
  },
);

describe('Permit processing and repeated saves', () => {
  it.each([false, true])('retains permit access without reopening completed work (payment plan: %s)', async planned => {
    const f = fixture('SUBMITTED', planned);
    f.job.status = 'COMPLETED';
    f.estimate.order.status.name = 'Installed';
    const payments = structuredClone(f.estimate.payments);
    await f.workflow.updatePermit(3, { status: 'APPROVED', cityFee: 300 }, admin);
    expect(f.permit.cityFee?.toFixed(2)).toBe('300.00');
    expect(f.job.status).toBe('COMPLETED');
    expect(f.estimate.order.status.name).toBe('Installed');
    expect(f.estimate.payments).toEqual(payments);
    expect(f.db.installationJob.update).not.toHaveBeenCalled();
  });

  it('submits a paid permit without a City Fee and ignores identical retries', async () => {
    const f = fixture();
    await f.workflow.updatePermit(3, { status: 'SUBMITTED' }, admin);
    const submittedAt = f.permit.submittedAt;
    await f.workflow.updatePermit(3, { status: 'SUBMITTED' }, admin);
    expect(f.permit.status).toBe('SUBMITTED');
    expect(f.permit.cityFee).toBeNull();
    expect(f.permit.submittedAt).toBe(submittedAt);
    expect(f.db.installationPermit.update).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
  });

  it('rejects entering City Fee when submitting the permit', async () => {
    const f = fixture();
    await expect(
      f.workflow.updatePermit(3, { status: 'SUBMITTED', cityFee: 300 }, admin),
    ).rejects.toThrow('only be entered');
    expect(f.db.installationPermit.update).not.toHaveBeenCalled();
  });

  it('preserves the existing pre-order payment action on legacy permit approval', async () => {
    const f = fixture('SUBMITTED');
    f.estimate.order = null;
    f.estimate.status.name = 'Active';
    await f.workflow.updatePermit(3, { status: 'APPROVED', cityFee: 300 }, admin);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Permit status for Estimate #190999 changed to approved.',
      actionLabel: 'Open payment', actionUrl: '/estimates/7/edit',
    }), f.db);
  });

  it('requires submission before approval', async () => {
    const f = fixture();
    await expect(
      f.workflow.updatePermit(3, { status: 'APPROVED', cityFee: 300 }, admin),
    ).rejects.toThrow('PAID to APPROVED');
    expect(f.db.installationPermit.update).not.toHaveBeenCalled();
  });

  it.each([undefined, null, -1, Number.NaN])(
    'rejects approval with invalid City Fee %s',
    async (cityFee) => {
      const f = fixture('SUBMITTED');
      await expect(
        f.workflow.updatePermit(3, { status: 'APPROVED', cityFee }, admin),
      ).rejects.toThrow('valid City Fee');
      expect(f.db.installationPermit.update).not.toHaveBeenCalled();
      expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    },
  );

  it.each([0, 300])(
    'approves with City Fee %s only once for simultaneous saves',
    async (cityFee) => {
      const f = fixture('SUBMITTED');
      const dto = { status: 'APPROVED' as const, cityFee, notes: '  Ready  ' };
      await Promise.all([
        f.workflow.updatePermit(3, dto, admin),
        f.workflow.updatePermit(3, dto, admin),
      ]);
      expect(f.permit.status).toBe('APPROVED');
      expect(f.permit.cityFee?.toNumber()).toBe(cityFee);
      expect(f.permit.notes).toBe('Ready');
      expect(f.permit.approvedAt).toBeInstanceOf(Date);
      expect(f.db.installationPermit.update).toHaveBeenCalledTimes(1);
      expect(f.db.installationJob.update).toHaveBeenCalledTimes(1);
      expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    },
  );

  it('allows correcting City Fee and notes before checkout without changing the approval date', async () => {
    const f = fixture('APPROVED');
    f.permit.cityFee = new Prisma.Decimal(300);
    f.permit.notes = 'Old note';
    const approvedAt = f.permit.approvedAt;
    await f.workflow.updatePermit(
      3,
      { status: 'APPROVED', cityFee: 320, notes: '' },
      admin,
    );
    await f.workflow.updatePermit(
      3,
      { status: 'APPROVED', cityFee: 320, notes: ' ' },
      admin,
    );
    expect(f.permit.cityFee.toNumber()).toBe(320);
    expect(f.permit.notes).toBeNull();
    expect(f.permit.approvedAt).toBe(approvedAt);
    expect(f.db.installationPermit.update).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
  });

  it('preserves submission date when only notes change', async () => {
    const f = fixture('SUBMITTED');
    const submittedAt = f.permit.submittedAt;
    await f.workflow.updatePermit(
      3,
      { status: 'SUBMITTED', notes: 'Updated' },
      admin,
    );
    expect(f.permit.submittedAt).toBe(submittedAt);
    expect(f.permit.notes).toBe('Updated');
  });

  it.each(['SUBMITTED', 'CHANGES_REQUIRED', 'REJECTED'] as const)(
    'cannot move an approved permit to %s',
    async (status) => {
      const f = fixture('APPROVED');
      f.permit.cityFee = new Prisma.Decimal(300);
      await expect(
        f.workflow.updatePermit(3, { status }, admin),
      ).rejects.toThrow(`APPROVED to ${status}`);
      expect(f.db.installationPermit.update).not.toHaveBeenCalled();
    },
  );

  it('keeps City Fee locked after material checkout starts', async () => {
    const f = fixture('APPROVED');
    f.permit.cityFee = new Prisma.Decimal(300);
    f.db.payment.findFirst.mockResolvedValue({ id: 12 });
    await expect(
      f.workflow.updatePermit(3, { status: 'APPROVED', cityFee: 320 }, admin),
    ).rejects.toThrow('frozen');
    expect(f.permit.cityFee.toNumber()).toBe(300);
    expect(f.db.installationPermit.update).not.toHaveBeenCalled();
  });
});


describe('Permits in a project payment plan', () => {
  it('allows processing the included Permit Fee without a separate permit payment', async () => {
    const f = fixture('PAYMENT_PENDING', true);
    await f.workflow.updatePermit(3, { status: 'SUBMITTED' }, admin);
    expect(f.permit.status).toBe('SUBMITTED');
    expect(f.estimate.installationJob.status).toBe('MATERIAL_PAID');
    expect(f.db.installationJob.update).not.toHaveBeenCalled();
    expect(f.estimate.payments).toHaveLength(1);
  });

  it('adds a late City Fee once inside the permit transaction without resetting the order stage', async () => {
    const f = fixture('SUBMITTED', true);
    const controller = new InstallationWorkflowController(f.workflow);
    const request = { user: admin } as never;
    f.estimate.user = {
      id: 9, role: { name: 'client' }, isActive: true, firstName: 'Robin', lastName: 'Test',
      email: 'robin@example.test', phone: '+12025550100', street: '100 Test Street',
      city: 'Miami', state: 'FL', postalCode: '33101',
    };
    const originalRows = structuredClone(f.estimate.paymentPlanSnapshot.locked.rows);
    await Promise.all([
      controller.updatePermit(3, { status: 'APPROVED', cityFee: 300 }, request),
      controller.updatePermit(3, { status: 'APPROVED', cityFee: 300 }, request),
    ]);
    expect(f.estimate.paymentPlanSnapshot.adjustments).toHaveLength(1);
    expect(f.estimate.paymentPlanSnapshot.adjustments[0]).toMatchObject({ kind: 'CITY_FEE', amount: '300.00' });
    expect(f.estimate.paymentPlanSnapshot.locked.rows).toEqual(originalRows);
    expect(f.estimate.installationJob.status).toBe('MATERIAL_PAID');
    expect(f.db.installationPermit.update).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)?.next?.title).toBe('City Fee adjustment');
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      recipientId: 9, message: expect.stringMatching(/City Fee.*\$300\.00/), actionUrl: expect.stringContaining('/orders/10'),
    }), f.db);
    await controller.updatePermit(3, { status: 'APPROVED', notes: 'Receipt filed' }, request);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(2);
    expect(f.notifications.createAndSend.mock.calls[1][0]).toMatchObject({ actionLabel: 'View permit' });
    expect(f.notifications.createAndSend.mock.calls[1][0].message).not.toContain('$300.00');
  });

  it('does not change a City Fee while a checkout is open', async () => {
    const f = fixture('SUBMITTED', true);
    f.db.payment.findFirst.mockResolvedValue({ id: 99 });
    await expect(f.workflow.updatePermit(3, { status: 'APPROVED', cityFee: 300 }, admin)).rejects.toThrow('Cancel the open checkout');
    expect(f.db.installationPermit.update).not.toHaveBeenCalled();
    expect(f.permit.cityFee).toBeNull();
  });

  it('keeps fabrication approval separate from permission to start a managed-permit installation', async () => {
    const f = fixture('SUBMITTED', true);
    f.estimate.paymentPlanSnapshot = null;
    f.estimate.order = { id: 10, status: { name: 'Ready to pick up' }, fulfillmentMethod: 'INSTALLATION_DELIVERY', deliveries: [] };
    jest.spyOn(f.workflow, 'findJob').mockResolvedValue({ id: 3, estimateId: 7, status: 'SCHEDULED', estimate: f.estimate,
      quotes: [{ status: 'APPROVED', total: '2000.00' }], payments: [{ type: 'INSTALLATION', status: 'PAID', baseAmount: '2000.00' }],
    } as never);
    await expect(f.workflow.startJob(3, admin)).rejects.toThrow('company-managed permit must be approved');
    expect(f.db.installationJob.update).not.toHaveBeenCalled();
  });
});
