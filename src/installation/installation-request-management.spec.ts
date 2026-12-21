import { ConflictException, HttpException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { CancelInstallationDto } from './dto/installation-workflow.dto';
import { InstallationPricingService } from './installation-pricing.service';
import { InstallationWorkflowController } from './installation-workflow.controller';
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

  it('does not delete an unpaid request if the locked record has a completion date', async () => {
    const f = fixture();
    f.tx.$queryRaw.mockImplementationOnce(async () => {
      f.job.completedAt = new Date();
      return [{ id: f.estimate.id }];
    });
    await expect(f.workflow.cancelInstallation(f.job.id, {}, admin))
      .rejects.toMatchObject({ status: 409, response: { code: 'INSTALLATION_CLOSED' } });
    expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
    expect(f.tx.estimateFulfillment.delete).not.toHaveBeenCalled();
    expect(f.logs.log).not.toHaveBeenCalled();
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

  it.each([
    ['IN_PROGRESS', 'Installation in progress'],
    ['COMPLETED', 'Installed'],
  ])('preserves the original cancellation error before locking a %s job with a payment plan', async (status, stage) => {
    const f = paidFixture();
    f.job.status = status;
    if (status === 'COMPLETED') f.job.completedAt = new Date();
    f.quote.status = 'APPROVED';
    f.estimate.status.name = 'Ordered';
    f.estimate.order = { id: 10, status: { name: stage }, deliveries: [] };
    await expect(f.workflow.findJob(f.job.id, admin)).resolves.toMatchObject({
      canCancelPaidInstallation: false, paidInstallationCancellationBlock: status,
    });
    await expect(f.workflow.cancelInstallation(f.job.id, {}, admin)).rejects.toMatchObject({
      status: 400, message: 'An installation in progress or completed cannot be canceled.',
    });
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
  });

  describe('delivery with installation on an existing order', () => {
    const confirmation = { deliveryId: 8, amount: '120.00', updatedAt: '2026-12-10T18:00:00.000Z' };
    const confirmed = { reason: 'Materials only', installationDeliveryCancellation: confirmation };
    const req = { user: admin } as never;

    function legacy(stage = 'Preparing for pickup') {
      const f = paidFixture();
      f.quote.status = 'APPROVED';
      f.job.status = 'INSTALLATION_PAYMENT_PENDING';
      f.estimate.status.name = 'Ordered';
      f.estimate.paymentPlanSnapshot = null;
      f.job.payments[0].installationJobId = f.job.id;
      f.estimate.payments.push({ id: 52, type: 'MATERIAL', status: 'PAID', baseAmount: dec(1000) });
      const delivery = {
        id: 8, orderId: 10, sequence: 2, type: 'INSTALLATION_OVERRIDE', status: 'PAYMENT_DUE',
        total: dec(120), updatedAt: new Date(confirmation.updatedAt), scheduledFor: null,
        paidAt: null, completedAt: null, canceledAt: null, payment: null, internalReason: 'Internal only',
      };
      const order = {
        id: 10, idEst: f.estimate.id, status: { name: stage }, number: 'ORD-10',
        fulfillmentMethod: 'INSTALLATION_DELIVERY', fulfillmentSelectedAt: new Date(0),
        pickupCompletedAt: null, deliveries: [delivery], extraCharges: [],
      };
      f.estimate.order = order;
      f.tx.globalParameter = { findUnique: jest.fn(async () => null) };
      f.tx.order = {
        updateMany: jest.fn(async ({ data }) => { Object.assign(order, data); return { count: 1 }; }),
      };
      f.tx.orderDelivery = {
        findFirst: jest.fn(async ({ where }) => order.deliveries.find(d => d.sequence === where.sequence)),
        updateMany: jest.fn(async ({ where, data }) => {
          const target = order.deliveries.find(d => d.id === where.id && d.status === where.status);
          if (!target) return { count: 0 };
          Object.assign(target, data);
          return { count: 1 };
        }),
      };
      const controller = new InstallationWorkflowController(f.workflow);
      const cancel = (dto: CancelInstallationDto = confirmed) => controller.cancelInstallation(f.job.id, dto, req);
      return { ...f, delivery, order, controller, cancel };
    }

    function expectNoCancellation(f: ReturnType<typeof legacy>) {
      expect(f.tx.orderDelivery.updateMany).not.toHaveBeenCalled();
      expect(f.tx.order.updateMany).not.toHaveBeenCalled();
      expect(f.tx.installationJob.update).not.toHaveBeenCalled();
      expect(f.tx.installationJob.delete).not.toHaveBeenCalled();
      expect(f.tx.installationAppointment.updateMany).not.toHaveBeenCalled();
      expect(f.tx.installationQuote.updateMany).not.toHaveBeenCalled();
      expect(f.tx.estimateRevision.updateMany).not.toHaveBeenCalled();
      expect(f.logs.log).not.toHaveBeenCalled();
      expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    }

    it.each(['completedAt', 'Installed'])('blocks a legacy draft with only %s as proof of completion', async marker => {
      const f = legacy('Delivered');
      f.order.deliveries = [];
      f.job.status = 'QUOTE_DRAFT';
      f.quote.status = 'DRAFT';
      f.quote.total = dec(250);
      const payments = f.estimate.payments.map(payment => ({ ...payment }));
      f.tx.installationJob.findUnique.mockImplementation(async () => ({
        ...f.job, estimate: { ...f.estimate, order: { ...f.order, status: { ...f.order.status } } },
      }));
      await expect(f.controller.findOne(f.job.id, req)).resolves.toMatchObject(available);

      // The original deposit covers installation. There is no separate balance payment to block cancellation.
      f.tx.$queryRaw.mockImplementationOnce(async () => {
        if (marker === 'completedAt') f.job.completedAt = new Date();
        else f.order.status.name = 'Installed';
        return [{ id: f.estimate.id }];
      });
      await expect(f.cancel({})).rejects.toMatchObject({ status: 409, response: { code: 'INSTALLATION_CLOSED' } });
      const blocked = { canCancelPaidInstallation: false, paidInstallationCancellationBlock: 'COMPLETED' };
      await expect(f.controller.findOne(f.job.id, req)).resolves.toMatchObject(blocked);
      await expect(f.controller.findByEstimate(f.estimate.id, req)).resolves.toMatchObject(blocked);
      expect(f.tx.$queryRaw.mock.calls[0][0].join('')).toMatch(/FROM Estimate .*FOR UPDATE/);
      f.prisma.$transaction.mockClear();
      await expect(f.cancel({})).rejects.toBeInstanceOf(HttpException);
      expect(f.prisma.$transaction).not.toHaveBeenCalled();
      expect(f.estimate.payments).toEqual(payments);
      expectNoCancellation(f);
    });

    it('accepts the displayed confirmation through the API and rejects malformed references', async () => {
      const pipe = new ValidationPipe({
        transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true },
      });
      const validate = (data: unknown) => pipe.transform(data, { type: 'body', metatype: CancelInstallationDto });
      await expect(validate(confirmed)).resolves.toEqual(confirmed);
      await expect(validate({ reason: 'Materials only' })).resolves.toEqual({ reason: 'Materials only' });
      for (const invalid of [{ deliveryId: 0 }, { amount: 'abc' }, { updatedAt: 'invalid' }]) {
        await expect(validate({ installationDeliveryCancellation: { ...confirmation, ...invalid } }))
          .rejects.toMatchObject({ status: 400 });
      }
    });

    it.each(['Preparing for pickup', 'Ready to pick up'])('closes only the reviewed override in %s', async stage => {
      const f = legacy(stage);
      const prior = { ...f.delivery, id: 6, sequence: 1, status: 'CANCELED', canceledAt: new Date(0) };
      f.order.deliveries.unshift(prior);
      const expected = { ...available, installationDeliveryCancellation: confirmation };
      await expect(f.controller.findOne(f.job.id, req)).resolves.toMatchObject(expected);
      await expect(f.controller.findByEstimate(f.estimate.id, req)).resolves.toMatchObject(expected);
      await expect(f.cancel()).resolves.toMatchObject({ status: 'CANCELED' });
      expect(f.order).toMatchObject({
        status: { name: stage }, fulfillmentMethod: 'UNDECIDED', fulfillmentSelectedAt: null,
      });
      expect(f.delivery).toMatchObject({ status: 'CANCELED', canceledAt: expect.any(Date), total: dec(120) });
      expect(prior.canceledAt).toEqual(new Date(0));
      expect(f.job.payments).toMatchObject([{ type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: dec(250) }]);
      expect(f.estimate.totalPayable).toEqual(dec(1000));
      expect(f.estimate.payments[1]).toMatchObject({ type: 'MATERIAL', status: 'PAID', baseAmount: dec(1000) });
      expect(f.tx.estimateFulfillment.delete).not.toHaveBeenCalled();
      const locks = f.tx.$queryRaw.mock.calls.map(([sql]) => sql.join(''));
      expect(locks[0]).toMatch(/FROM Estimate .*FOR UPDATE/);
      expect(locks[1]).toMatch(/FROM `Order` .*FOR UPDATE/);
      expect(f.logs.log).toHaveBeenCalledWith(expect.objectContaining({
        entityType: 'Order', entityId: f.order.id, userId: admin.id,
        before: expect.objectContaining({ deliveryId: 8, deliveryStatus: 'PAYMENT_DUE', amount: '120.00' }),
        after: expect.objectContaining({ deliveryId: 8, deliveryStatus: 'CANCELED', fulfillmentMethod: 'UNDECIDED' }),
      }), f.tx);
      expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
        recipientId: owner.id, actionUrl: `/orders/${f.order.id}`, message: expect.stringContaining('$120.00'),
      }));
      expect(f.notifications.createAndSend.mock.calls[0][0].message).not.toContain('Internal only');
      await f.cancel();
      expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
      expect(f.tx.orderDelivery.updateMany).toHaveBeenCalledTimes(1);
      expect(f.tx.order.updateMany).toHaveBeenCalledTimes(1);
    });

    it('clears the included delivery even without a separate charge, retaining the order status', async () => {
      const f = legacy();
      f.order.deliveries = [];
      await expect(f.cancel({})).resolves.toMatchObject({ status: 'CANCELED' });
      expect(f.order).toMatchObject({
        status: { name: 'Preparing for pickup' }, fulfillmentMethod: 'UNDECIDED', fulfillmentSelectedAt: null,
      });
      expect(f.tx.orderDelivery.updateMany).not.toHaveBeenCalled();
    });

    it('preserves a separate redelivery when the reviewed override is canceled', async () => {
      const f = legacy();
      const redelivery = { ...f.delivery, id: 9, sequence: 3, type: 'REDELIVERY' };
      f.order.deliveries.push(redelivery);
      await expect(f.cancel()).resolves.toMatchObject({ status: 'CANCELED' });
      expect(f.delivery.status).toBe('CANCELED');
      expect(redelivery.status).toBe('PAYMENT_DUE');
      expect(f.tx.orderDelivery.updateMany).toHaveBeenCalledTimes(1);
    });

    it.each(['PRE_DELIVERY', 'STANDARD', 'REDELIVERY'])('preserves independent %s deliveries', async type => {
      const f = legacy(type === 'REDELIVERY' ? 'Delivered' : 'Ready to pick up');
      f.delivery.type = type;
      f.order.fulfillmentMethod = 'COMPANY_DELIVERY';
      await expect(f.cancel({})).resolves.toMatchObject({ status: 'CANCELED' });
      expect(f.tx.orderDelivery.updateMany).not.toHaveBeenCalled();
      expect(f.tx.order.updateMany).not.toHaveBeenCalled();
    });

    it.each(['PRE_DELIVERY', 'STANDARD'])('preserves an active %s and flags competing primary charges', async type => {
      const f = legacy();
      const independent = { ...f.delivery, id: 9, sequence: 3, type };
      f.order.deliveries.push(independent);
      await expect(f.controller.findOne(f.job.id, req)).resolves.toMatchObject({
        canCancelPaidInstallation: false, paidInstallationCancellationBlock: 'INSTALLATION_DELIVERY_REVIEW',
      });
      await expect(f.cancel()).rejects.toBeInstanceOf(ConflictException);
      expectNoCancellation(f);
      f.order.deliveries = [independent];
      await expect(f.cancel({})).resolves.toMatchObject({ status: 'CANCELED' });
      expect(f.tx.order.updateMany).not.toHaveBeenCalled();
      expect(f.tx.orderDelivery.updateMany).not.toHaveBeenCalled();
    });

    it('keeps existing order plans and the owner restriction ahead of any delivery confirmation', async () => {
      const f = legacy();
      await expect(f.workflow.findJob(f.job.id, owner)).resolves.toMatchObject({
        ...unavailable, installationDeliveryCancellation: null,
      });
      await expect(f.workflow.cancelInstallation(f.job.id, confirmed, owner)).rejects.toThrow('only company staff');
      f.estimate.paymentPlanSnapshot = { version: 1, name: 'Default', planId: 1, definition: defaultPlan };
      await expect(f.controller.findOne(f.job.id, req)).resolves.toMatchObject({
        canCancelPaidInstallation: false, paidInstallationCancellationBlock: 'ORDER_WITH_PLAN',
      });
      await expect(f.cancel()).rejects.toThrow('payment plan');
      expectNoCancellation(f);
    });

    it('lets the operator who owns the order confirm the charge displayed to them', async () => {
      const f = legacy();
      const operator = { id: owner.id, role: { name: 'operator' } };
      f.estimate.user.role = operator.role;
      const request = { user: operator } as never;
      await expect(f.controller.findOne(f.job.id, request)).resolves.toMatchObject({
        ...available, installationDeliveryCancellation: confirmation,
      });
      await expect(f.controller.cancelInstallation(f.job.id, confirmed, request)).resolves.toMatchObject({
        status: 'CANCELED',
      });
      expect(f.delivery.status).toBe('CANCELED');
    });

    it('preserves the open checkout restriction for delivery payments', async () => {
      const f = legacy();
      f.delivery.payment = { type: 'DELIVERY', status: 'PENDING', stripeSessionId: 'cs_active' };
      f.estimate.payments.push(f.delivery.payment);
      await expect(f.controller.findOne(f.job.id, req)).resolves.toMatchObject({
        canCancelPaidInstallation: false, paidInstallationCancellationBlock: 'OPEN_CHECKOUT',
      });
      await expect(f.cancel()).rejects.toMatchObject({ status: 400 });
      expectNoCancellation(f);
    });

    it.each(['CANCELED', 'EXPIRED', 'FAILED'])('accepts an unused %s payment attempt', async status => {
      const f = legacy();
      f.delivery.payment = { type: 'DELIVERY', status, stripeSessionId: 'cs_closed', _count: { receipts: 0 } };
      f.estimate.payments.push(f.delivery.payment);
      await expect(f.cancel()).resolves.toMatchObject({ status: 'CANCELED' });
      expect(f.delivery.status).toBe('CANCELED');
    });

    it.each([
      ['paid', { status: 'READY_TO_SCHEDULE', paidAt: new Date(0), payment: { status: 'PAID' } }],
      ['scheduled', { status: 'SCHEDULED', scheduledFor: new Date(0) }],
      ['date reserved', { scheduledFor: new Date(0) }],
      ['completed', { status: 'COMPLETED', completedAt: new Date(0) }],
      ['pending payment without a session', { payment: { status: 'PENDING' } }],
      ['partial payment', { payment: { status: 'FAILED', netPaidBaseAmount: dec(30) } }],
      ['credit', { payment: { status: 'EXPIRED', refundCreditAmount: dec(40) } }],
      ['refund', { payment: { status: 'REFUNDED', refundedAmount: dec(120) } }],
      ['refund review', { payment: { status: 'FAILED', refundReviewPending: true } }],
      ['earlier receipt', { payment: { status: 'CANCELED', _count: { receipts: 1 } } }],
    ] as const)('requires review before cancellation with %s', async (_, fields) => {
      const f = legacy();
      Object.assign(f.delivery, fields);
      if (f.delivery.payment) f.estimate.payments.push({ type: 'DELIVERY', ...f.delivery.payment });
      const blocked = { canCancelPaidInstallation: false, paidInstallationCancellationBlock: 'INSTALLATION_DELIVERY_REVIEW' };
      await expect(f.controller.findOne(f.job.id, req)).resolves.toMatchObject(blocked);
      await expect(f.controller.findByEstimate(f.estimate.id, req)).resolves.toMatchObject(blocked);
      await expect(f.cancel()).rejects.toBeInstanceOf(ConflictException);
      expectNoCancellation(f);
    });

    it('requires review when a payment matches the delivery by sequence but has lost its link', async () => {
      const f = legacy();
      f.estimate.payments.push({
        type: 'DELIVERY', sequence: f.delivery.sequence, deliveryId: null, status: 'REFUNDED', refundedAmount: dec(120),
      });
      await expect(f.controller.findOne(f.job.id, req)).resolves.toMatchObject({
        canCancelPaidInstallation: false, paidInstallationCancellationBlock: 'INSTALLATION_DELIVERY_REVIEW',
      });
      await expect(f.cancel()).rejects.toBeInstanceOf(ConflictException);
      expectNoCancellation(f);
    });

    it('keeps the original order selection when its conditional reset loses', async () => {
      const f = legacy();
      f.order.deliveries = [];
      f.tx.order.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(f.cancel({})).rejects.toBeInstanceOf(ConflictException);
      expect(f.tx.installationJob.update).not.toHaveBeenCalled();
      expect(f.logs.log).not.toHaveBeenCalled();
      expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    });

    it('requires confirmation and rejects a new charge appearing after the last read', async () => {
      const f = legacy();
      await expect(f.cancel({})).rejects.toBeInstanceOf(ConflictException);
      f.order.deliveries = [];
      f.prisma.$transaction.mockImplementationOnce(async work => {
        f.order.deliveries.push(f.delivery);
        return work(f.tx);
      });
      await expect(f.cancel({})).rejects.toBeInstanceOf(ConflictException);
      expectNoCancellation(f);
    });

    it('aborts the cancellation when the conditional delivery update fails', async () => {
      const f = legacy();
      f.tx.orderDelivery.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(f.cancel()).rejects.toBeInstanceOf(ConflictException);
      expect(f.tx.installationJob.update).not.toHaveBeenCalled();
      expect(f.logs.log).not.toHaveBeenCalled();
      expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    });

    it.each(['amount', 'version', 'replacement', 'removal', 'payment', 'checkout'])(
      'checks for a concurrent %s before any mutation', async change => {
        const f = legacy();
        f.prisma.$transaction.mockImplementationOnce(async work => {
          if (change === 'amount') f.delivery.total = dec(121);
          if (change === 'version') f.delivery.updatedAt = new Date(0);
          if (change === 'replacement') f.delivery.id++;
          if (change === 'removal') f.order.deliveries = [];
          if (change === 'payment') f.delivery.paidAt = new Date(0);
          if (change === 'checkout') {
            f.delivery.payment = { type: 'DELIVERY', status: 'PENDING', stripeSessionId: 'cs_active' };
            f.estimate.payments.push(f.delivery.payment);
          }
          return work(f.tx);
        });
        await expect(f.cancel()).rejects.toMatchObject({ status: change === 'checkout' ? 400 : 409 });
        expectNoCancellation(f);
      },
    );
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
