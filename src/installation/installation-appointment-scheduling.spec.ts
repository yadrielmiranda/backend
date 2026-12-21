import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ValidationPipe } from '@nestjs/common';
import {
  InstallationAppointmentStatus,
  InstallationAppointmentType,
  InstallationJobStatus,
} from '@prisma/client';
import { InstallationAppointmentResponse, ProposeInstallationAppointmentDto } from './dto/installation-workflow.dto';
import { InstallationWorkflowService } from './installation-workflow.service';

const stages = [
  {
    type: InstallationAppointmentType.INSTALLATION,
    scheduling: InstallationJobStatus.SCHEDULING,
    scheduled: InstallationJobStatus.SCHEDULED,
    advanced: InstallationJobStatus.IN_PROGRESS,
    unpaid: InstallationJobStatus.INSTALLATION_PAYMENT_PENDING,
    paymentMessage:
      'Installation must be paid before scheduling its appointment.',
  },
  {
    type: InstallationAppointmentType.REMEASUREMENT,
    scheduling: InstallationJobStatus.MEASUREMENT_SCHEDULING,
    scheduled: InstallationJobStatus.MEASUREMENT_SCHEDULED,
    advanced: InstallationJobStatus.QUOTE_DRAFT,
    unpaid: InstallationJobStatus.DEPOSIT_PAYMENT_PENDING,
    paymentMessage:
      'The installation deposit must be paid before scheduling remeasurement.',
  },
];

describe.each(stages)('$type appointment scheduling', (stage) => {
  const { type, scheduling, scheduled, advanced } = stage;
  const admin = { id: 1, role: { name: 'admin' } } as const;
  const owner = { id: 7, role: { name: 'client' } } as const;
  const accept = { response: InstallationAppointmentResponse.ACCEPT };
  const dto = {
    type,
    startsAt: '2026-08-23T13:32:00.000Z',
  };
  const job = {
    id: 15,
    status: scheduling,
    canceledAt: null,
    estimateId: 11,
    estimate: {
      id: 11,
      idUser: owner.id,
      number: '190920',
      status: { name: 'Active' },
    },
    appointments: [],
  };

  const proposal = {
    id: 30,
    startsAt: new Date('2099-03-02T14:00:00Z'),
    type,
    jobId: job.id,
    job,
    proposedById: admin.id,
    status: InstallationAppointmentStatus.PROPOSED,
  };

  function setup(activeStatus?: InstallationAppointmentStatus) {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 11 }]),
      estimate: { findUnique: jest.fn().mockResolvedValue(job.estimate) },
      payment: { findMany: jest.fn().mockResolvedValue([]) },
      installationAppointment: {
        findUnique: jest.fn().mockResolvedValue(proposal),
        findMany: jest
          .fn()
          .mockResolvedValue(
            activeStatus ? [{ id: proposal.id, status: activeStatus, startsAt: proposal.startsAt }] : [],
          ),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 31 }),
      },
      installationJob: {
        findUnique: jest.fn().mockResolvedValue(job),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const prisma = {
      estimate: tx.estimate,
      payment: tx.payment,
      installationAppointment: {
        findUnique: jest.fn().mockResolvedValue(proposal),
      },
      $transaction: jest.fn(
        async (callback: (client: typeof tx) => Promise<unknown>) =>
          callback(tx),
      ),
    };
    const notifications = {
      retireAppointmentProposal: jest.fn().mockResolvedValue(undefined),
      createAndSend: jest.fn().mockResolvedValue({}),
      createAndSendToRoles: jest.fn().mockResolvedValue([]),
    };
    const workflow = new InstallationWorkflowService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      notifications as never,
    );

    jest.spyOn(workflow, 'findJob').mockResolvedValue(job as never);

    function expectLockedRead(read: jest.Mock) {
      const [sql, id] = tx.$queryRaw.mock.calls[0];
      expect(sql.join('')).toMatch(/FROM\s+Estimate\b[\s\S]*FOR UPDATE/i);
      expect(id).toBe(job.estimateId);
      expect(read.mock.invocationCallOrder[0]).toBeGreaterThan(
        tx.$queryRaw.mock.invocationCallOrder[0],
      );
    }

    function expectNoChanges() {
      expect(notifications.retireAppointmentProposal).not.toHaveBeenCalled();
      expect(tx.installationAppointment.update).not.toHaveBeenCalled();
      expect(tx.installationAppointment.updateMany).not.toHaveBeenCalled();
      expect(tx.installationAppointment.create).not.toHaveBeenCalled();
      expect(tx.installationJob.update).not.toHaveBeenCalled();
      expect(notifications.createAndSend).not.toHaveBeenCalled();
      expect(notifications.createAndSendToRoles).not.toHaveBeenCalled();
    }

    return { workflow, tx, notifications, expectLockedRead, expectNoChanges };
  }

  it.each([
    InstallationAppointmentStatus.PROPOSED,
    InstallationAppointmentStatus.ACCEPTED,
  ])(
    'blocks another proposal while the current status is %s',
    async (status) => {
      const { workflow, expectNoChanges } = setup(status);

      await expect(
        workflow.proposeAppointment(job.id, dto, admin),
      ).rejects.toBeInstanceOf(ConflictException);

      expectNoChanges();
    },
  );

  it('allows a new proposal after the project owner requests rescheduling', async () => {
    const { workflow, tx, notifications, expectLockedRead } = setup(
      InstallationAppointmentStatus.RESCHEDULE_REQUESTED,
    );

    await expect(
      workflow.proposeAppointment(job.id, dto, admin),
    ).resolves.toEqual(job);

    expectLockedRead(tx.installationJob.findUnique);
    expect(tx.installationAppointment.updateMany).toHaveBeenCalledWith({
      where: {
        jobId: 15,
        type,
        status: InstallationAppointmentStatus.RESCHEDULE_REQUESTED,
      },
      data: { status: InstallationAppointmentStatus.SUPERSEDED },
    });
    expect(tx.installationAppointment.create).toHaveBeenCalledTimes(1);
    expect(tx.installationJob.update).toHaveBeenCalledTimes(1);
    expect(notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(notifications.createAndSend).toHaveBeenCalledWith(
      expect.objectContaining({ recipientId: owner.id }),
      tx,
    );
  });

  const replacement = {
    type, replaceAppointmentId: proposal.id, startsAt: '2099-03-03T15:00:00Z',
    endsAt: '2099-03-03T16:00:00Z', note: '  New time  ',
  };
  if (type === InstallationAppointmentType.REMEASUREMENT) {
    it('replaces only the identified pending proposal and asks the same owner to confirm a new appointment', async () => {
      const { workflow, tx, notifications, expectLockedRead } = setup(InstallationAppointmentStatus.PROPOSED);
      const pipe = new ValidationPipe({ transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } });
      const body = await pipe.transform(replacement, { type: 'body', metatype: ProposeInstallationAppointmentDto });
      await workflow.proposeAppointment(job.id, body, admin);
      expectLockedRead(tx.installationAppointment.findMany);
      expect(tx.installationAppointment.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.installationAppointment.updateMany).toHaveBeenCalledWith({
        where: { id: proposal.id, jobId: job.id, type, status: 'PROPOSED' },
        data: { status: 'SUPERSEDED' },
      });
      expect(tx.installationAppointment.create).toHaveBeenCalledWith({ data: {
        jobId: job.id, type, startsAt: new Date(replacement.startsAt), endsAt: new Date(replacement.endsAt),
        note: 'New time', proposedById: admin.id,
      } });
      expect(tx.installationJob.update).toHaveBeenCalledWith({
        where: { id: job.id }, data: { status: 'MEASUREMENT_SCHEDULING' },
      });
      expect(notifications.retireAppointmentProposal).toHaveBeenCalledWith(tx, owner.id, job.id, proposal.id);
      expect(notifications.createAndSend).toHaveBeenCalledTimes(1);
      expect(notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
        recipientId: owner.id, actorId: admin.id, actionUrl: '/installations/15',
        dedupeKey: 'installation:15:appointment:31:proposed:owner',
      }), tx);
      expect(notifications.createAndSendToRoles).not.toHaveBeenCalled();
    });

    it.each(['operator', 'client', 'dealer', 'technician'] as const)('forbids replacement by %s', async name => {
      const { workflow, expectNoChanges } = setup(InstallationAppointmentStatus.PROPOSED);
      await expect(workflow.proposeAppointment(job.id, replacement, { id: owner.id, role: { name } }))
        .rejects.toBeInstanceOf(ForbiddenException);
      expectNoChanges();
    });

    it.each([
      [], [{ id: 31, status: 'PROPOSED' }], [{ id: 30, status: 'ACCEPTED' }],
      [{ id: 30, status: 'RESCHEDULE_REQUESTED' }],
      [{ id: 30, status: 'PROPOSED' }, { id: 31, status: 'ACCEPTED' }],
      [{ id: 30, status: 'PROPOSED' }, { id: 31, status: 'PROPOSED' }],
    ].map(active => ({ active })))('does not replace a stale or ambiguous proposal %j', async ({ active }) => {
      const { workflow, tx, expectNoChanges } = setup();
      tx.installationAppointment.findMany.mockResolvedValue(active);
      await expect(workflow.proposeAppointment(job.id, replacement, admin)).rejects.toBeInstanceOf(ConflictException);
      expectNoChanges();
    });

    it.each([proposal.startsAt.toISOString(), '2000-01-01T00:00:00Z'])('preserves the proposal on invalid start %s', async startsAt => {
      const { workflow, expectNoChanges } = setup(InstallationAppointmentStatus.PROPOSED);
      await expect(workflow.proposeAppointment(job.id, { ...replacement, startsAt }, admin)).rejects.toBeInstanceOf(BadRequestException);
      expectNoChanges();
    });

    it('cannot reopen an already scheduled remeasurement', async () => {
      const { workflow, tx, expectNoChanges } = setup(InstallationAppointmentStatus.PROPOSED);
      tx.installationJob.findUnique.mockResolvedValue({ ...job, status: scheduled });
      await expect(workflow.proposeAppointment(job.id, replacement, admin)).rejects.toBeInstanceOf(ConflictException);
      expectNoChanges();
    });

    it('cannot create or notify when the original proposal was answered during the edit', async () => {
      const { workflow, tx, notifications } = setup(InstallationAppointmentStatus.PROPOSED);
      tx.installationAppointment.updateMany.mockResolvedValue({ count: 0 });
      await expect(workflow.proposeAppointment(job.id, replacement, admin)).rejects.toBeInstanceOf(ConflictException);
      expect(tx.installationAppointment.create).not.toHaveBeenCalled();
      expect(tx.installationJob.update).not.toHaveBeenCalled();
      expect(notifications.retireAppointmentProposal).not.toHaveBeenCalled();
      expect(notifications.createAndSend).not.toHaveBeenCalled();
    });
  } else {
    it('does not let an admin replace an installation proposal', async () => {
      const { workflow, expectNoChanges } = setup(InstallationAppointmentStatus.PROPOSED);
      await expect(workflow.proposeAppointment(job.id, replacement, admin)).rejects.toBeInstanceOf(BadRequestException);
      expectNoChanges();
    });
  }

  describe.each([
    {
      reason: 'canceled status',
      change: { status: InstallationJobStatus.CANCELED },
    },
    { reason: 'cancellation timestamp', change: { canceledAt: new Date() } },
    { reason: 'completion timestamp', change: { completedAt: new Date() } },
    { reason: 'installed order', change: { estimate: { ...job.estimate, order: { status: { name: 'Installed' } } } } },
    { reason: 'advanced stage', change: { status: advanced } },
    {
      reason: 'canceled estimate',
      change: { estimate: { ...job.estimate, status: { name: 'Canceled' } } },
    },
  ])('job changed before locking ($reason)', ({ change }) => {
    it('does not create a proposal or reopen scheduling', async () => {
      const { workflow, tx, expectLockedRead, expectNoChanges } = setup();
      tx.installationJob.findUnique.mockResolvedValue({ ...job, ...change });

      await expect(
        workflow.proposeAppointment(job.id, dto, admin),
      ).rejects.toBeInstanceOf(ConflictException);
      expectLockedRead(tx.installationJob.findUnique);
      expectNoChanges();
    });

    it('does not accept a proposal or move the job back to scheduled', async () => {
      const { workflow, tx, expectLockedRead, expectNoChanges } = setup();
      tx.installationAppointment.findUnique.mockResolvedValue({
        ...proposal,
        job: { ...job, ...change },
      });

      await expect(
        workflow.respondAppointment(proposal.id, accept, owner),
      ).rejects.toBeInstanceOf(ConflictException);
      expectLockedRead(tx.installationAppointment.findUnique);
      expectNoChanges();
    });
  });

  it('checks the current owner again before recording a response', async () => {
    const { workflow, tx, expectNoChanges } = setup();
    const estimate = { ...job.estimate, idUser: 8 };
    tx.installationAppointment.findUnique.mockResolvedValue({
      ...proposal,
      job: { ...job, estimate },
    });

    await expect(
      workflow.respondAppointment(proposal.id, accept, owner),
    ).rejects.toBeInstanceOf(NotFoundException);
    expectNoChanges();
  });

  it('preserves the payment requirement for a new date', async () => {
    const { workflow, tx, expectNoChanges } = setup();
    const unpaid = { ...job, status: stage.unpaid };
    jest.mocked(workflow.findJob).mockResolvedValue(unpaid as never);
    tx.installationJob.findUnique.mockResolvedValue(unpaid);

    await expect(
      workflow.proposeAppointment(job.id, dto, admin),
    ).rejects.toThrow(stage.paymentMessage);
    expectNoChanges();
  });

  it('rejects an operator who lost access before saving a proposal', async () => {
    const { workflow, tx, expectLockedRead, expectNoChanges } = setup();
    const operator = { id: owner.id, role: { name: 'operator' } } as const;
    tx.installationJob.findUnique.mockResolvedValue({
      ...job,
      estimate: { ...job.estimate, idUser: 8 },
    });

    await expect(
      workflow.proposeAppointment(job.id, dto, operator),
    ).rejects.toBeInstanceOf(NotFoundException);
    expectLockedRead(tx.installationJob.findUnique);
    expectNoChanges();
  });

  if (type === InstallationAppointmentType.INSTALLATION) {
    it('allows a pending date after payment restored INSTALLATION_PAID', async () => {
      const { workflow, tx } = setup();
      tx.installationAppointment.findUnique.mockResolvedValue({
        ...proposal,
        job: { ...job, status: InstallationJobStatus.INSTALLATION_PAID },
      });
      await workflow.respondAppointment(proposal.id, accept, owner);
      expect(tx.installationJob.update).toHaveBeenCalledWith({
        where: { id: job.id },
        data: { status: scheduled },
      });
    });

    it('rechecks an unpaid delivery override before proposing installation', async () => {
      const { workflow, tx, expectNoChanges } = setup();
      const deliveries = [
        {
          type: 'INSTALLATION_OVERRIDE',
          status: 'PAYMENT_DUE',
          payment: { status: 'PENDING' },
        },
      ];
      tx.installationJob.findUnique.mockResolvedValue({
        ...job,
        estimate: { ...job.estimate, order: { deliveries } },
      });

      await expect(
        workflow.proposeAppointment(job.id, dto, admin),
      ).rejects.toThrow(
        'The delivery charge must be paid before scheduling installation.',
      );
      expectNoChanges();
    });
  }

  it('explains a cancellation that closed both the job and the proposed date', async () => {
    const { workflow, tx, expectNoChanges } = setup();
    tx.installationAppointment.findUnique.mockResolvedValue({
      ...proposal,
      status: InstallationAppointmentStatus.CANCELED,
      job: {
        ...job,
        status: InstallationJobStatus.CANCELED,
        canceledAt: new Date(),
      },
    });

    await expect(
      workflow.respondAppointment(proposal.id, accept, owner),
    ).rejects.toThrow(
      'This appointment is no longer available because the installation was canceled.',
    );
    expectNoChanges();
  });

  it.each([
    InstallationAppointmentStatus.ACCEPTED,
    InstallationAppointmentStatus.RESCHEDULE_REQUESTED,
    InstallationAppointmentStatus.SUPERSEDED,
    InstallationAppointmentStatus.CANCELED,
    InstallationAppointmentStatus.COMPLETED,
  ])(
    'rejects a delayed response after the proposal became %s',
    async (status) => {
      const { workflow, tx, expectNoChanges } = setup();
      tx.installationAppointment.findUnique.mockResolvedValue({
        ...proposal,
        status,
      });

      await expect(
        workflow.respondAppointment(proposal.id, accept, owner),
      ).rejects.toBeInstanceOf(ConflictException);
      expectNoChanges();
    },
  );

  it('does not advance or notify if the conditional response loses the race', async () => {
    const { workflow, tx, notifications } = setup();
    tx.installationAppointment.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      workflow.respondAppointment(proposal.id, accept, owner),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.installationJob.update).not.toHaveBeenCalled();
    expect(notifications.createAndSend).not.toHaveBeenCalled();
    expect(notifications.createAndSendToRoles).not.toHaveBeenCalled();
  });

  it.each([
    {
      response: InstallationAppointmentResponse.ACCEPT,
      status: InstallationAppointmentStatus.ACCEPTED,
      next: scheduled,
    },
    {
      response: InstallationAppointmentResponse.REQUEST_RESCHEDULE,
      status: InstallationAppointmentStatus.RESCHEDULE_REQUESTED,
      next: scheduling,
    },
  ])(
    'records $response once for the current proposal',
    async ({ response, status, next }) => {
      const { workflow, tx, notifications, expectLockedRead } = setup();
      await workflow.respondAppointment(proposal.id, { response }, owner);

      expectLockedRead(tx.installationAppointment.findUnique);
      expect(tx.installationAppointment.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.installationAppointment.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: proposal.id,
          jobId: job.id,
          status: InstallationAppointmentStatus.PROPOSED,
        }),
        data: expect.objectContaining({ status, respondedById: owner.id }),
      });
      expect(tx.installationJob.update).toHaveBeenCalledWith({
        where: { id: job.id },
        data: { status: next },
      });
      expect(notifications.createAndSend).toHaveBeenCalledTimes(1);
      expect(notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
      expect(notifications.createAndSend).toHaveBeenCalledWith(
        expect.objectContaining({ recipientId: admin.id }),
        tx,
      );
      expect(notifications.createAndSendToRoles).toHaveBeenCalledWith(
        ['admin'],
        expect.anything(),
        expect.objectContaining({ db: tx }),
      );
    },
  );
});
