const confirmedAddress = { installationAddress: { street: '123 Example Street', city: 'Miami', state: 'FL', postalCode: '33101' }, installationAddressConfirmed: true };
import { GlobalParameterKey, PaymentType, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { InstallationWorkflowService } from './installation-workflow.service';

const customer = {
  customerFirstName: 'Jane',
  customerLastName: 'Rivera',
  customerEmail: 'jane@example.test',
  customerPhone: '+13055550111',
  customerStreet: '123 Example Street',
  customerCity: 'Miami',
  customerState: 'FL',
  customerPostalCode: '33101',
};

function fixture(role: 'dealer' | 'client' = 'dealer') {
  const estimate: any = {
    id: 1,
    idUser: 7,
    number: '190001',
    status: { name: 'Active' },
    order: null,
    payments: [],
    installationJob: null,
    manualDiscount: null,
    pieces: [
      {
        id: 2,
        qty: 1,
        mark: 'A',
        width: new Prisma.Decimal(48),
        height: new Prisma.Decimal(60),
        prod: { kind: 'GLAZED_UNIT' },
      },
    ],
    ...Object.fromEntries(Object.keys(customer).map((key) => [key, null])),
    user: {
      id: 7,
      role: { name: role },
      dealerMode: 'EXTERNAL',
      firstName: 'Account',
      lastName: 'Owner',
      email: 'owner@example.test',
      phone: '+13055550122',
      street: '456 Account Street',
      city: 'Miami',
      state: 'FL',
      postalCode: '33175',
    },
  };
  const job: any = {
    id: 3,
    estimateId: 1,
    estimate,
    status: 'DEPOSIT_PAYMENT_PENDING',
    depositAmountSnapshot: new Prisma.Decimal(250),
    depositTermsAcceptedAt: null,
    dealerMeasurementsAcceptedAt: null,
    dealerMeasurementsAcceptedById: null,
    permit: null,
    quotes: [
      {
        id: 4,
        version: 1,
        status: 'DRAFT',
        total: new Prisma.Decimal(1000),
        needsRecalculation: false,
        lines: [{ id: 10 }],
      },
    ],
    measurements: [],
    revisions: [],
  };
  const tx: any = {
    estimateFulfillment: { upsert: jest.fn() },
    $queryRaw: jest.fn(),
    estimate: { findUnique: jest.fn().mockResolvedValue(estimate) },
    estimateAgreement: { findMany: jest.fn().mockResolvedValue([]) },
    globalParameter: {
      findUnique: jest.fn(async ({ where }) => ({
        value: new Prisma.Decimal(
          where.key === GlobalParameterKey.INSTALLATION_DEPOSIT ? 250 : 0,
        ),
      })),
    },
    installationJob: {
      create: jest.fn(async ({ data }) => {
        job.measurements = data.measurements.createMany.data.map((m, i) => ({
          ...m,
          id: 20 + i,
          jobId: job.id,
        }));
        job.depositAmountSnapshot = data.depositAmountSnapshot;
        if (data.permit) job.permit = data.permit.create;
        return job;
      }),
      findUnique: jest.fn(async () => job),
      update: jest.fn(async ({ data }) => Object.assign(job, data)),
    },
    installationQuoteLine: { count: jest.fn().mockResolvedValue(1) },
    installationQuote: {
      update: jest.fn(async ({ data }) => Object.assign(job.quotes[0], data)),
    },
    installationMeasurement: {
      updateMany: jest.fn(async ({ data }) =>
        job.measurements.forEach((m) => Object.assign(m, data)),
      ),
    },
    payment: { updateMany: jest.fn() },
    eventLog: { create: jest.fn() },
  };
  const prisma = {
    ...tx,
    $transaction: jest.fn(async (work) => work(tx)),
  };
  const pricing = {
    resolveProfileForUser: jest.fn().mockResolvedValue({
      id: 1,
      name: 'Standard',
      adjustmentPercent: new Decimal(0),
      minimumCharge: new Decimal(0),
    }),
  };
  tx.installationQuoteCoverageSnapshot = { upsert: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) };
  Object.assign(prisma, { installationQuoteCoverageSnapshot: tx.installationQuoteCoverageSnapshot });
  const logs = { log: jest.fn() };
  const notifications = { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() };
  const workflow = new InstallationWorkflowService(
    prisma as never,
    pricing as never,
    logs as never,
    {} as never,
    {} as never,
    notifications as never,
  );
  Object.assign(workflow, { coverage: { prepare: jest.fn().mockResolvedValue({ address: confirmedAddress.installationAddress, snapshot: { schema: 1, revision: 1 } }), assertCurrent: jest.fn() } });
  // Se aísla el cálculo de piezas; la solicitud y la validación del pago son reales.
  jest.spyOn(workflow as any, 'rebuildAutomaticLines').mockResolvedValue(null);
  jest
    .spyOn(workflow as any, 'recalculateQuoteTotals')
    .mockResolvedValue(job.quotes[0]);
  jest.spyOn(workflow, 'findJob').mockResolvedValue(job as never);
  jest
    .spyOn(workflow as any, 'notifyInstallationAdmins')
    .mockResolvedValue(null);
  jest
    .spyOn(workflow as any, 'notifyInstallationOwner')
    .mockResolvedValue(null);
  const actor = { id: 7, role: { name: role } };
  const deposit = (preview = false, accepted = true) => {
    estimate.installationJob = job;
    return workflow.getPaymentContext(
      1,
      PaymentType.INSTALLATION_DEPOSIT,
      undefined,
      accepted,
      actor,
      tx,
      { preview },
    );
  };
  return { estimate, job, tx, workflow, actor, deposit, logs, notifications };
}

describe('Customer details at installation commitment', () => {
  it.each([
    { choice: 'PICKUP', status: 'CANCELED', netPaidBaseAmount: '100.00' },
    { choice: 'DELIVERY', status: 'EXPIRED', _count: { receipts: 1 } },
    { choice: 'PICKUP', status: 'FAILED', refundedAmount: '100.00' },
  ])('cannot create an installation over $choice after a paid installment retry is $status', async ({ choice, ...payment }) => {
    const f = fixture();
    f.estimate.fulfillment = { choice };
    f.estimate.payments.push({ type: 'INSTALLMENT', stripeSessionId: null, paidAt: null, ...payment });
    await expect(f.workflow.requestInstallation(1, { ...confirmedAddress, permitRequested: false }, f.actor))
      .rejects.toThrow('after checkout has started');
    expect(f.tx.installationJob.create).not.toHaveBeenCalled();
    expect(f.tx.estimateFulfillment.upsert).not.toHaveBeenCalled();
  });

  it('allows an installation after a canceled first attempt with no payment or selected method', async () => {
    const f = fixture();
    f.estimate.payments.push({ type: 'INSTALLMENT', status: 'CANCELED', originalBaseAmount: '500.00', _count: { receipts: 0 } });
    await expect(f.workflow.requestInstallation(1, { ...confirmedAddress, permitRequested: false }, f.actor))
      .resolves.toHaveProperty('id', 3);
    expect(f.tx.estimateFulfillment.upsert).toHaveBeenCalledTimes(1);
  });

  it.each(['DELIVERY', 'PICKUP'])('does not overwrite %s selected while the installation request was open', async choice => {
    const f = fixture();
    f.tx.$queryRaw.mockImplementationOnce(() => {
      f.estimate.fulfillment = { choice };
      return [{ id: 1 }];
    });
    await expect(f.workflow.requestInstallation(1, { ...confirmedAddress, permitRequested: false }, f.actor))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'FULFILLMENT_CHANGED' }) });
    expect(f.tx.estimateFulfillment.upsert).not.toHaveBeenCalled();
    expect(f.tx.installationJob.create).not.toHaveBeenCalled();
  });

  it.each(['INTERNAL', 'EXTERNAL'])(
    'lets an %s dealer request installation pricing without customer details',
    async (mode) => {
      const f = fixture();
      f.estimate.user.dealerMode = mode;
      const result = await f.workflow.requestInstallation(
        1,
        { ...confirmedAddress, permitRequested: false, selectedServices: [] },
        f.actor,
      );
      expect(result.id).toBe(3);
      expect(f.tx.estimateFulfillment.upsert).toHaveBeenCalledWith({
        where: { estimateId: 1 },
        create: expect.objectContaining({ estimateId: 1, choice: 'INSTALLATION', acceptedById: f.actor.id }),
        update: expect.objectContaining({ choice: 'INSTALLATION', quote: Prisma.DbNull }),
      });
      expect(f.tx.installationJob.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'DEPOSIT_PAYMENT_PENDING' }),
        }),
      );
      expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    },
  );

  it.each(['INTERNAL', 'EXTERNAL'])(
    'automatically advances new %s requests with No installation deposit and no customer data',
    async (mode) => {
      const f = fixture();
      f.estimate.user.dealerMode = mode;
      (f.estimate.user as any).noInstallationDeposit = true;
      await f.workflow.requestInstallation(
        1,
        { ...confirmedAddress, permitRequested: false },
        f.actor,
      );
      expect(f.job.status).toBe('MATERIAL_PAYMENT_PENDING');
      expect(f.job.quotes[0].status).toBe('APPROVED');
      expect(f.job.quotes[0].total.toString()).toBe('1000');
      expect(f.job.dealerMeasurementsAcceptedAt).toBeInstanceOf(Date);
      expect(f.job.dealerMeasurementsAcceptedById).toBeNull();
      expect(f.job.measurements[0]).toMatchObject({
        status: 'COMPLETED',
        measuredAt: null,
        measuredById: null,
      });
      expect((f.workflow as any).notifyInstallationOwner).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'keeps admin pricing requests quiet with no-deposit exemption %s while retaining the audit',
    async (noInstallationDeposit) => {
      const f = fixture();
      const admin = { id: 1, role: { name: 'admin' as const } };
      f.estimate.user.noInstallationDeposit = noInstallationDeposit;
      // Leave notification routing real; only the transport-facing service is mocked.
      (f.workflow as any).notifyInstallationOwner.mockRestore();
      (f.workflow as any).notifyInstallationAdmins.mockRestore();

      const result = await f.workflow.requestInstallation(
        1,
        { ...confirmedAddress, permitRequested: false },
        admin,
      );

      expect(result).toHaveProperty('id', f.job.id);
      expect(f.tx.installationJob.create).toHaveBeenCalledTimes(1);
      expect(f.job.status).toBe(noInstallationDeposit ? 'MATERIAL_PAYMENT_PENDING' : 'DEPOSIT_PAYMENT_PENDING');
      expect(f.notifications.createAndSend).not.toHaveBeenCalled();
      expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
      expect(f.logs.log).toHaveBeenCalledWith(expect.objectContaining({
        action: 'CREATE', entityType: 'InstallationJob', entityId: f.job.id, userId: admin.id,
      }));
    },
  );

  it('allows exempt requests when the unused deposit is larger than the installation total', async () => {
    const f = fixture();
    (f.estimate.user as any).noInstallationDeposit = true;
    f.job.quotes[0].total = new Prisma.Decimal(100);
    await f.workflow.requestInstallation(
      1,
      { ...confirmedAddress, permitRequested: false },
      f.actor,
    );
    expect(f.job.status).toBe('MATERIAL_PAYMENT_PENDING');
    expect(f.job.quotes[0].total.toString()).toBe('100');
  });

  it('moves an exempt request directly to its permit payment', async () => {
    const f = fixture();
    (f.estimate.user as any).noInstallationDeposit = true;
    f.tx.globalParameter.findUnique.mockResolvedValue({
      value: new Prisma.Decimal(250),
    });
    await f.workflow.requestInstallation(1, { ...confirmedAddress, permitRequested: true }, f.actor);
    expect(f.job.status).toBe('PERMIT_PAYMENT_PENDING');
    expect(f.job.permit.status).toBe('PAYMENT_PENDING');
  });

  it('does not apply an exemption to a direct client even if old data contains the flag', async () => {
    const f = fixture('client');
    (f.estimate.user as any).noInstallationDeposit = true;
    await f.workflow.requestInstallation(
      1,
      { ...confirmedAddress, permitRequested: false },
      f.actor,
    );
    expect(f.job.status).toBe('DEPOSIT_PAYMENT_PENDING');
    expect(f.job.dealerMeasurementsAcceptedAt).toBeNull();
  });

  it('lets a client request pricing before completing the profile address', async () => {
    const f = fixture('client');
    f.estimate.user.street = null;
    await expect(
      f.workflow.requestInstallation(
        1,
        { ...confirmedAddress, permitRequested: false, selectedServices: [] },
        f.actor,
      ),
    ).resolves.toHaveProperty('id', 3);
  });

  it('shows the deposit amount with no customer details and without recording acceptance', async () => {
    const f = fixture();
    const preview = await f.deposit(true, false);
    expect(preview.baseAmount.toFixed(2)).toBe('250.00');
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    await expect(f.deposit()).rejects.toThrow(
      'Complete the customer details in the estimate before paying the installation deposit.',
    );
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
  });

  it.each(Object.keys(customer))(
    'blocks the deposit when %s is blank even if the dealer profile is complete',
    async (key) => {
      const f = fixture();
      Object.assign(f.estimate, customer, { [key]: '   ' });
      await expect(f.deposit()).rejects.toThrow('Missing:');
      expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    },
  );

  it.each(['INTERNAL', 'EXTERNAL'])(
    'allows the %s dealer deposit after the estimate customer is complete',
    async (mode) => {
      const f = fixture();
      f.estimate.user.dealerMode = mode;
      f.estimate.user.street = null;
      Object.assign(f.estimate, customer);
      await expect(f.deposit(false, false)).rejects.toThrow(
        'Accept the non-refundable',
      );
      expect(f.tx.installationJob.update).not.toHaveBeenCalled();
      const context = await f.deposit();
      expect(context.totalAmount.toFixed(2)).toBe('250.00');
      expect(f.tx.installationJob.update).toHaveBeenCalledWith({
        where: { id: 3 },
        data: { depositTermsAcceptedAt: expect.any(Date) },
      });
    },
  );

  it('requires the direct client profile address and does not use estimate customer fields', async () => {
    const f = fixture('client');
    Object.assign(f.estimate, customer);
    f.estimate.user.street = null;
    await expect(f.deposit()).rejects.toThrow(
      'Complete your profile details before paying the installation deposit. Missing: Street address.',
    );
    expect(f.tx.installationJob.update).not.toHaveBeenCalled();
    f.estimate.user.street = '456 Account Street';
    for (const key of Object.keys(customer)) f.estimate[key] = null;
    expect((await f.deposit()).baseAmount.toFixed(2)).toBe('250.00');
  });
});


describe('Installation address commitment', () => {
  it('stores the confirmed work address without rewriting customer or profile data', async () => {
    const f = fixture();
    const profile = { ...f.estimate.user };
    await f.workflow.requestInstallation(1, { ...confirmedAddress, permitRequested: false }, f.actor);
    expect(f.tx.installationJob.create.mock.calls[0][0].data).toMatchObject({ installationAddress: confirmedAddress.installationAddress, installationAddressConfirmedAt: expect.any(Date), quotes: { create: { coverageSnapshot: { create: { data: { schema: 1, revision: 1 } } } } } });
    expect(f.estimate.user).toEqual(profile);
    expect(f.estimate.customerStreet).toBeNull();
  });
  it.each([false, true])('blocks all installation creation outside coverage, including deposit exemption %s', async exempt => {
    const f = fixture();
    f.estimate.user.noInstallationDeposit = exempt;
    (f.workflow as any).coverage.prepare.mockRejectedValue(new Error('Installation is not available at this address.'));
    await expect(f.workflow.requestInstallation(1, { ...confirmedAddress, permitRequested: false }, f.actor)).rejects.toThrow('not available');
    expect(f.tx.installationJob.create).not.toHaveBeenCalled();
  });
  it('requires the explicit confirmation even for service calls', async () => {
    const f = fixture();
    await expect(f.workflow.requestInstallation(1, { ...confirmedAddress, installationAddressConfirmed: false, permitRequested: false }, f.actor)).rejects.toThrow('Confirm the installation address');
    expect((f.workflow as any).coverage.prepare).not.toHaveBeenCalled();
    expect(f.tx.installationJob.create).not.toHaveBeenCalled();
  });
});


describe('Pre-existing preliminary installation coverage', () => {
  it('blocks an unpaid legacy deposit until its address is confirmed', async () => {
    const f = fixture();
    Object.assign(f.estimate, customer);
    f.job.installationAddressConfirmedAt = null;
    await expect(f.deposit()).rejects.toThrow('confirm its address before paying');
    f.job.installationAddressConfirmedAt = new Date();
    expect((await f.deposit()).baseAmount.toFixed(2)).toBe('250.00');
  });
});
