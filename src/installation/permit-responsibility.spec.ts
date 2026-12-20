import { ValidationPipe } from '@nestjs/common';
import { GlobalParameterKey, Prisma } from '@prisma/client';
import { ROLES_KEY } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { buildChangeOrder, loadAgreementContent } from '@/contracts/agreement-content';
import { buildPaymentSchedule, installmentContext } from '@/payment-plans/payment-schedule';
import { ChangePermitResponsibilityDto } from './dto/installation-workflow.dto';
import { InstallationWorkflowController } from './installation-workflow.controller';
import { InstallationWorkflowService } from './installation-workflow.service';

const admin: AuthUser = { id: 1, role: { name: 'admin' } };
const owner: AuthUser = { id: 9, role: { name: 'dealer' } };
const reason = 'Customer confirmed a change of permit coordinator.';
const approvedAt = new Date('2026-08-14T12:00:00Z');

// Real controller, agreement transaction, checkout schedule and job presentation.
// Only the database and external notifications are simulated.
function fixture(company = true, planned = true) {
  const deposit = {
    id: 17, idEst: 7, installationJobId: 3, type: 'INSTALLATION_DEPOSIT', status: 'PAID',
    sequence: 1, baseAmount: '250.00', netPaidBaseAmount: '250.00', originalBaseAmount: '250.00',
    paidAt: new Date('2026-08-11T12:00:00Z'), stripeSessionId: 'cs_paid', stripePaymentIntentId: 'pi_paid',
    refundReviewPending: false, refundedAmount: '0.00', refundCreditAmount: '0.00',
  };
  const job: any = {
    id: 3, estimateId: 7, status: !planned && company ? 'PERMIT_PAYMENT_PENDING' : 'MATERIAL_PAYMENT_PENDING',
    dealerMeasurementsAcceptedAt: null, canceledAt: null, completedAt: null,
    depositAmountSnapshot: '250.00', depositTermsAcceptedAt: deposit.paidAt, depositTermsSnapshot: 'Accepted terms',
    permit: company ? {
      id: 8, jobId: 3, status: 'PAYMENT_PENDING', permitFeeSnapshot: new Prisma.Decimal(1500),
      cityFee: null, notes: null, paidAt: null, submittedAt: null, approvedAt: null,
    } : null,
    measurements: [{ id: 6, pieceId: 10, status: 'COMPLETED', widthIn: '35.75', heightIn: '48.00', measuredAt: approvedAt }],
    quotes: [{
      id: 12, jobId: 3, version: 2, status: 'APPROVED', approvalReason: 'REMEASUREMENT', approvedAt, needsRecalculation: false,
      total: '2000.00', lines: [{ serviceId: 2, origin: 'AUTO', adjustedAmount: '2000.00' }],
      approvals: [{ stage: 'ADMIN', decision: 'APPROVED' }, { stage: 'CUSTOMER', decision: 'APPROVED' }],
    }],
    revisions: [{ id: 4, installationJobId: 3, quoteId: 12, status: 'APPROVED', items: [] }], appointments: [], payments: [deposit],
  };
  const estimate: any = {
    id: 7, number: 'TEST-7', idUser: owner.id, user: { ...owner, dealerMode: 'INTERNAL' },
    dealerModeSnapshot: 'INTERNAL', status: { name: 'Active' }, units: 1, order: null,
    priceT: '7000.00', totalPayable: '7000.00', customerPriceT: '8000.00', customerTotalPayable: '8000.00',
    customerTaxRate: '0', customerTaxAmount: '0.00', customerCharges: [], materialRevisions: [],
    pieces: [{ id: 10, qty: 1, width: '35.75', height: '48.00', customerPrice: '8000.00', customerSubtotal: '8000.00' }],
    payments: [deposit], installationJob: job,
    paymentPlanSnapshot: planned ? { version: 1, name: '50/40/10', planId: 2, definition: {
      withInstallation: [
        { milestone: 'ORDER', basis: 'PROJECT', percent: 50 },
        { milestone: 'RELEASE', basis: 'PROJECT', percent: 40 },
        { milestone: 'COMPLETE', basis: 'PROJECT', percent: 10 },
      ],
      withoutInstallation: [{ milestone: 'ORDER', basis: 'MATERIAL', percent: 100 }],
    } } : null,
  };
  const agreements: any[] = [];
  const db = {
    $transaction: jest.fn(async work => work(db)),
    $queryRaw: jest.fn(async () => [{ id: estimate.id, paymentPlanSnapshot: estimate.paymentPlanSnapshot }]),
    estimate: {
      findUnique: jest.fn(async ({ select }) => {
        if (select?.payments?.select?._count) {
          return {
            materialRevisions: estimate.materialRevisions,
            payments: estimate.payments.filter(p => p.type !== select.payments.where.type.not).map(p => ({
              _count: p._count ?? { receipts: 0 },
            })),
          };
        }
        return estimate;
      }),
      findUniqueOrThrow: jest.fn(async () => estimate),
      update: jest.fn(async ({ data }) => Object.assign(estimate, data)),
    },
    installationJob: {
      findUnique: jest.fn(async () => {
        const { materialRevisions, payments, ...detail } = estimate;
        return { ...job, estimate: { ...detail, payments: payments.map(({ _count, ...p }) => p) } };
      }),
      update: jest.fn(async ({ data }) => Object.assign(job, data)),
    },
    installationQuote: {
      findFirst: jest.fn(async () => job.quotes[0]),
      update: jest.fn(async ({ data }) => Object.assign(job.quotes[0], data)),
    },
    materialRevision: { findFirst: jest.fn().mockResolvedValue(null) },
    installationPermit: {
      delete: jest.fn(async ({ where }) => {
        expect(where.jobId).toBe(job.id);
        const old = job.permit;
        job.permit = null;
        return old;
      }),
      create: jest.fn(async ({ data }) => {
        expect(data.jobId).toBe(job.id);
        job.permit = { id: 11, cityFee: null, notes: null, paidAt: null, submittedAt: null, approvedAt: null, ...data };
        return job.permit;
      }),
    },
    globalParameter: { findUnique: jest.fn().mockResolvedValue({ value: new Prisma.Decimal(1600) }) },
    eventLog: { create: jest.fn() },
    estimateAgreement: {
      findMany: jest.fn(async () => agreements.filter(a => !a.invalidatedAt)),
      findUnique: jest.fn(async ({ where }) => agreements.find(a => a.id === where.id)),
      updateMany: jest.fn(async ({ where, data }) => {
        for (const a of agreements) if (where.id.in.includes(a.id)) Object.assign(a, data);
      }),
    },
  };
  const workflow = new InstallationWorkflowService(
    db as never, {} as never, {} as never, {} as never, {} as never,
    { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() } as never,
  );
  const controller = new InstallationWorkflowController(workflow);
  const change = (permitRequested: boolean, user = admin, expectedQuoteId = 12) =>
    controller.changePermitResponsibility(job.id, { permitRequested, expectedQuoteId, reason }, { user } as never);
  const content = async () => (await loadAgreementContent(db as never, estimate.id, 'detailed'))!;
  const preserved = () => JSON.stringify({
    appointments: job.appointments, measurements: job.measurements, revisions: job.revisions, quotes: job.quotes, pieces: estimate.pieces,
    payments: estimate.payments, plan: estimate.paymentPlanSnapshot, status: estimate.status,
    depositAmount: job.depositAmountSnapshot, terms: job.depositTermsSnapshot, accepted: job.depositTermsAcceptedAt,
  });
  return { job, estimate, db, deposit, agreements, controller, workflow, change, content, preserved };
}

function duringVisit(status: string, quoteStatus: string, planned = true) {
  const f = fixture(true, planned);
  const { job } = f;
  job.status = status;
  const appointment = {
    MEASUREMENT_SCHEDULING: 'PROPOSED', MEASUREMENT_SCHEDULED: 'ACCEPTED', MEASUREMENT_PENDING: 'ACCEPTED',
  }[status] ?? 'COMPLETED';
  job.appointments = [{ id: 42, type: 'REMEASUREMENT', startsAt: new Date('2099-01-10T14:00:00Z'), status: appointment }];
  if (appointment !== 'COMPLETED') Object.assign(job.measurements[0], { status: 'PENDING', measuredAt: null });
  const preliminary = quoteStatus === 'SUPERSEDED';
  Object.assign(job.quotes[0], {
    version: preliminary ? 1 : 2, status: quoteStatus, approvedAt: null, needsRecalculation: quoteStatus === 'DRAFT',
    submittedAt: preliminary || quoteStatus === 'DRAFT' ? null : approvedAt,
    approvals: quoteStatus === 'PENDING_CUSTOMER_APPROVAL' ? [{ stage: 'ADMIN', decision: 'APPROVED' }] : [],
  });
  if (preliminary) job.revisions = [];
  else Object.assign(job.revisions[0], { version: 2, status: quoteStatus });
  return f;
}

describe('Permit responsibility after the installation deposit', () => {
  it('enables only the admin immediately after the deposit freezes the preliminary quote', async () => {
    const f = duringVisit('DEPOSIT_PAYMENT_PENDING', 'SUPERSEDED');
    f.job.quotes[0].status = 'DRAFT';
    f.job.appointments = [];
    expect((await f.workflow.findJob(3, admin)).canChangePermitResponsibility).toBe(false);
    await f.workflow.markPaymentPaid(f.db as never, {
      type: 'INSTALLATION_DEPOSIT', installationJobId: 3, extraChargeId: null,
    });
    expect(await f.controller.findOne(3, { user: admin } as never)).toMatchObject({
      status: 'MEASUREMENT_SCHEDULING', canChangePermitResponsibility: true, quotes: [{ status: 'SUPERSEDED' }],
    });
    expect((await f.workflow.findJob(3, owner)).canChangePermitResponsibility).toBe(false);
    await expect(f.change(false, owner)).rejects.toMatchObject({ status: 403 });
    const before = f.preserved();
    expect(await f.change(false)).toMatchObject({ status: 'MEASUREMENT_SCHEDULING', permit: null });
    expect(f.preserved()).toBe(before);
    await expect(f.workflow.submitQuote(3, {}, admin)).rejects.toThrow('completed remeasurement');
  });

  it.each([
    ['MEASUREMENT_SCHEDULING', 'SUPERSEDED'], ['MEASUREMENT_SCHEDULED', 'SUPERSEDED'],
    ['MEASUREMENT_PENDING', 'SUPERSEDED'], ['QUOTE_DRAFT', 'SUPERSEDED'],
    ['MEASUREMENT_SCHEDULING', 'DRAFT'], ['MEASUREMENT_SCHEDULED', 'DRAFT'],
    ['MEASUREMENT_PENDING', 'DRAFT'], ['QUOTE_DRAFT', 'DRAFT'], ['QUOTE_DRAFT', 'REJECTED'],
    ['ADMIN_APPROVAL_PENDING', 'PENDING_ADMIN_APPROVAL'], ['CUSTOMER_APPROVAL_PENDING', 'PENDING_CUSTOMER_APPROVAL'],
  ])('keeps %s and its %s quote intact in both directions, with and without a payment plan', async (status, quoteStatus) => {
    for (const planned of [true, false]) {
      const f = duringVisit(status, quoteStatus, planned);
      const before = f.preserved();
      expect((await f.workflow.findJob(3, admin)).canChangePermitResponsibility).toBe(true);
      const removed = await f.change(false);
      expect(removed).toMatchObject({ status, permit: null, canChangePermitResponsibility: true });
      if (planned) expect(removed.paymentSchedule).toMatchObject({
        total: '10000.00', depositPaid: '250.00', next: null, fullBalance: null, provisional: true, cityFeePending: false,
      });
      else expect(removed.paymentSchedule).toBeNull();
      if (planned) await expect(installmentContext(f.db as never, 7, 1)).rejects.toMatchObject({ status: 409 });
      expect(f.preserved()).toBe(before);
      const restored = await f.change(true);
      expect(restored).toMatchObject({ status, permit: { status: 'PAYMENT_PENDING' }, canChangePermitResponsibility: true });
      if (planned) expect(restored.paymentSchedule).toMatchObject({
        total: '11600.00', depositPaid: '250.00', next: null, fullBalance: null, provisional: true, cityFeePending: true,
      });
      else expect(restored.paymentSchedule).toBeNull();
      expect(f.preserved()).toBe(before);
      expect(f.db.installationJob.update).not.toHaveBeenCalled();
      expect(f.db.installationQuote.update).not.toHaveBeenCalled();
      expect(f.db.eventLog.create).toHaveBeenCalledTimes(2);
    }
  });

  it.each([admin, owner])('requires the current permit and prices for a pending approval by $role.name', async actor => {
    const f = actor === admin
      ? duringVisit('ADMIN_APPROVAL_PENDING', 'PENDING_ADMIN_APPROVAL')
      : duringVisit('CUSTOMER_APPROVAL_PENDING', 'PENDING_CUSTOMER_APPROVAL');
    const totals = { priceT: '7000.00', totalPayable: '7000.00', customerPriceT: '8000.00', customerTotalPayable: '8000.00' };
    Object.assign(f.job.revisions[0], { originalTotals: totals, revisedTotals: totals });
    const previous = await f.workflow.findJob(3, actor);
    expect(previous.revisionComparison?.includesPermit).toBe(true);
    await f.change(false);
    const updated = await f.workflow.findJob(3, actor);
    expect(updated.revisionComparison?.includesPermit).toBe(false);
    expect(updated.quoteReviewToken).toBeTruthy();
    expect(updated.quoteReviewToken).not.toBe(previous.quoteReviewToken);
    const decision = { decision: 'APPROVED' as const, reviewToken: previous.quoteReviewToken! };
    await expect(actor === admin
      ? f.workflow.adminDecision(3, decision, admin)
      : f.workflow.customerDecision(3, decision, owner)).rejects.toMatchObject({ status: 409 });
    expect(f.db.installationQuote.update).not.toHaveBeenCalled();
  });

  it('drops a canceled checkout calculation when permit management changes on a reopened draft', async () => {
    const f = fixture();
    const plan = structuredClone(f.estimate.paymentPlanSnapshot);
    const opened = await installmentContext(f.db as never, f.estimate.id, 1);
    f.estimate.payments.push({
      type: 'INSTALLMENT', status: 'CANCELED', sequence: 1, baseAmount: opened.row.balance,
      stripeSessionId: null, stripePaymentIntentId: null, netPaidBaseAmount: null, paidAt: null,
    });
    f.job.status = 'QUOTE_DRAFT';
    f.job.quotes.unshift({ ...f.job.quotes[0], id: 13, version: 3, approvedAt: null, approvals: [], status: 'DRAFT' });
    const result = await f.change(false, admin, 13);
    expect(result.paymentSchedule).toMatchObject({
      total: '10000.00', depositPaid: '250.00', next: null, fullBalance: null, provisional: true,
    });
    expect(f.estimate.paymentPlanSnapshot).toEqual(plan);
    expect(f.job.status).toBe('QUOTE_DRAFT');
  });

  it('keeps the original signed amounts and rechecks the agreement while the appointment is pending', async () => {
    const f = duringVisit('MEASUREMENT_SCHEDULING', 'SUPERSEDED');
    const signed = await f.content();
    f.agreements.push({
      id: 'signed', revision: 1, signedAt: approvedAt, materialHash: signed.materialHash,
      chargesSnapshot: signed.charges, contentHash: signed.contentHash,
    });
    await f.change(false);
    expect(f.agreements[0].invalidatedAt).toBeInstanceOf(Date);
    const current = await f.content();
    expect(current.materialHash).toBe(signed.materialHash);
    expect(buildChangeOrder(f.agreements[0], f.agreements[0].chargesSnapshot, current.charges, 1, 'detailed'))
      .toMatchObject({ previousTotal: '11500.00', newTotal: '10000.00', difference: '-1500.00' });
  });

  it.each([
    ['MEASUREMENT_SCHEDULING', 'APPROVED'], ['MEASUREMENT_SCHEDULED', 'PENDING_ADMIN_APPROVAL'],
    ['ADMIN_APPROVAL_PENDING', 'DRAFT'], ['CUSTOMER_APPROVAL_PENDING', 'PENDING_ADMIN_APPROVAL'],
    ['DEPOSIT_PAYMENT_PENDING', 'DRAFT'], ['INSTALLATION_PAID', 'DRAFT'],
  ])('rejects an invalid stage %s with quote %s', async (status, quoteStatus) => {
    const f = duringVisit(status, quoteStatus);
    await expect(f.change(false)).rejects.toMatchObject({ status: 409 });
    expect(f.db.installationPermit.delete).not.toHaveBeenCalled();
  });

  it('removes only permit management and its City Fee, keeping the accepted work, deposit and original signed amounts', async () => {
    const f = fixture();
    f.job.permit.notes = 'Customer provided site plan';
    const before = f.preserved();
    const signed = await f.content();
    f.agreements.push({
      id: 'signed', revision: 1, signedAt: approvedAt, materialHash: signed.materialHash,
      chargesSnapshot: signed.charges, contentHash: signed.contentHash,
    });
    expect(await f.workflow.findJob(3, admin)).toMatchObject({
      canChangePermitResponsibility: true,
      paymentSchedule: { total: '11500.00', cityFeePending: true, next: { balance: '5500.00' } },
    });
    const result = await f.change(false);
    expect(result).toMatchObject({
      status: 'MATERIAL_PAYMENT_PENDING', permit: null,
      paymentSchedule: {
        total: '10000.00', depositPaid: '250.00', paid: '250.00', balance: '9750.00',
        cityFeePending: false, provisional: false, next: { balance: '4750.00' },
      },
    });
    expect(f.preserved()).toBe(before);
    expect(f.db.installationPermit.delete).toHaveBeenCalledTimes(1);
    expect(f.db.globalParameter.findUnique).not.toHaveBeenCalled();
    expect(f.db.eventLog.create).toHaveBeenCalledTimes(1);
    expect(f.db.eventLog.create.mock.calls[0][0].data).toMatchObject({
      entityType: 'InstallationJob', entityId: 3, userId: admin.id, message: expect.stringContaining(reason),
      tempLog: { create: {
        before: { permitFee: '1500', notes: 'Customer provided site plan' }, after: { permitFee: null },
        meta: { quoteId: 12 },
      } },
    });
    const after = await f.content();
    expect(after.materialHash).toBe(signed.materialHash);
    expect(f.agreements[0].invalidatedAt).toBeInstanceOf(Date);
    expect(buildChangeOrder(f.agreements[0], f.agreements[0].chargesSnapshot, after.charges, 1, 'detailed'))
      .toMatchObject({
        previousTotal: '11500.00', newTotal: '10000.00', difference: '-1500.00',
        previousIncomplete: true, newIncomplete: false, changedCharges: ['City Fee', 'Permit Fee'],
      });
  });

  it('removes the internal dealer permit markup while preserving unrelated charges', async () => {
    const f = fixture();
    f.estimate.customerCharges = [
      { id: 1, origin: 'SYSTEM', source: 'PERMIT', sourceKey: 'PERMIT', description: 'Permit Fee',
        pricingMode: 'PERCENTAGE', pricingValue: '10', usedInCustomerQuote: true, systemAmountSnapshot: '1500.00', sortOrder: 900 },
      { id: 2, origin: 'DEALER', source: 'CUSTOM', description: 'Site preparation',
        pricingMode: 'FINAL', pricingValue: '125', usedInCustomerQuote: true, sortOrder: 1000 },
    ];
    expect(buildPaymentSchedule(f.estimate)?.total).toBe('11775.00');
    const result = await f.change(false);
    expect(result.paymentSchedule).toMatchObject({ total: '10125.00', next: { balance: '4812.50' } });
    expect((await f.content()).charges.lines.map(line => line.description)).toEqual(['Installation', 'Site preparation']);
  });

  it('adds the current company fee once and leaves the municipal fee pending', async () => {
    const f = fixture(false);
    const before = f.preserved();
    const result = await f.change(true);
    expect(f.db.globalParameter.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: GlobalParameterKey.INSTALLATION_PERMIT_FEE },
    }));
    expect(String(result.permit?.permitFeeSnapshot)).toBe('1600');
    expect(result).toMatchObject({
      status: 'MATERIAL_PAYMENT_PENDING', permit: { status: 'PAYMENT_PENDING', cityFee: null },
      paymentSchedule: { total: '11600.00', balance: '11350.00', cityFeePending: true, next: { balance: '5550.00' } },
    });
    expect(f.preserved()).toBe(before);
    await expect(f.change(true)).rejects.toMatchObject({ status: 409 });
    expect(f.db.installationPermit.create).toHaveBeenCalledTimes(1);
    expect(f.db.eventLog.create).toHaveBeenCalledTimes(1);
  });

  it('switches the next payment in both directions for estimates without an installment plan', async () => {
    const f = fixture(true, false);
    const before = f.preserved();
    expect(await f.change(false)).toMatchObject({ status: 'MATERIAL_PAYMENT_PENDING', permit: null, paymentSchedule: null });
    expect(await f.change(true)).toMatchObject({ status: 'PERMIT_PAYMENT_PENDING', permit: { status: 'PAYMENT_PENDING' } });
    expect(f.preserved()).toBe(before);
  });

  it('discards the unpaid checkout calculation after cancellation and retains the original plan terms', async () => {
    const f = fixture();
    const originalPlan = structuredClone(f.estimate.paymentPlanSnapshot);
    const opened = await installmentContext(f.db as never, f.estimate.id, 1);
    expect(opened.snapshot.locked?.amounts.permit).toBe('1500.00');
    f.estimate.payments.push({
      type: 'INSTALLMENT', status: 'CANCELED', sequence: 1, baseAmount: opened.row.balance,
      stripeSessionId: null, stripePaymentIntentId: null, netPaidBaseAmount: null, paidAt: null,
    });
    f.db.estimate.update.mockClear();
    const result = await f.change(false);
    expect(f.db.estimate.update).toHaveBeenCalledWith({
      where: { id: f.estimate.id }, data: { paymentPlanSnapshot: originalPlan },
    });
    expect(f.estimate.paymentPlanSnapshot).toEqual(originalPlan);
    expect(result.paymentSchedule).toMatchObject({ paid: '250.00', next: { balance: '4750.00' } });
    expect((await installmentContext(f.db as never, f.estimate.id, 1)).snapshot.locked?.amounts.permit).toBe('0.00');
  });

  it('refuses to add company management if the fee is not configured', async () => {
    const f = fixture(false);
    f.db.globalParameter.findUnique.mockResolvedValue(null);
    await expect(f.change(true)).rejects.toMatchObject({ status: 400 });
    expect(f.db.installationPermit.create).not.toHaveBeenCalled();
    expect(f.db.eventLog.create).not.toHaveBeenCalled();
  });

  it('requires admin rights on both the route and service, including for the dealer that owns the estimate', async () => {
    const f = fixture();
    expect(Reflect.getMetadata(ROLES_KEY, f.controller.changePermitResponsibility)).toEqual(['admin']);
    f.estimate.payments[0]._count = { receipts: 1 };
    const detail = await f.workflow.findJob(3, owner);
    expect(detail.canChangePermitResponsibility).toBe(false);
    expect(detail.estimate.payments[0]).not.toHaveProperty('_count');
    expect(detail.estimate).not.toHaveProperty('materialRevisions');
    for (const name of ['dealer', 'operator', 'client', 'technician'] as const) {
      await expect(f.change(false, { id: owner.id, role: { name } })).rejects.toMatchObject({ status: 403 });
    }
    expect(f.db.installationPermit.delete).not.toHaveBeenCalled();
  });

  it('validates the choice, quote ID and audit reason at the API boundary', async () => {
    const pipe = new ValidationPipe({
      transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true },
    });
    const validate = (data: unknown) =>
      pipe.transform(data, { type: 'body', metatype: ChangePermitResponsibilityDto });
    const input = { permitRequested: false, expectedQuoteId: 12, reason };
    await expect(validate({ ...input, permitFeeSnapshot: 1 })).resolves.toEqual(input);
    for (const invalid of [
      { permitRequested: undefined }, { permitRequested: 'false' }, { permitRequested: 1 },
      { expectedQuoteId: 0 }, { expectedQuoteId: '12' }, { reason: 123 }, { reason: '  ' }, { reason: 'x'.repeat(121) },
    ]) {
      await expect(validate({ ...input, ...invalid })).rejects.toMatchObject({ status: 400 });
    }
  });

  it('rechecks the current quote and any payments that started while the administrator was confirming', async () => {
    const f = fixture();
    await expect(f.change(false, admin, 11)).rejects.toMatchObject({ status: 409 });
    f.db.$queryRaw.mockImplementationOnce(async () => {
      f.estimate.payments.push({ type: 'INSTALLMENT', status: 'PENDING', stripeSessionId: 'cs_open' });
      return [{ id: 7, paymentPlanSnapshot: f.estimate.paymentPlanSnapshot }];
    });
    await expect(f.change(false)).rejects.toMatchObject({ status: 409 });
    expect(f.db.installationPermit.delete).not.toHaveBeenCalled();
    expect(f.db.eventLog.create).not.toHaveBeenCalled();
  });

  it.each(['PAID', 'SUBMITTED', 'CHANGES_REQUIRED', 'REJECTED', 'APPROVED'])(
    'protects the history of a %s permit', async status => {
      const f = fixture();
      f.job.permit.status = status;
      await expect(f.change(false)).rejects.toMatchObject({ status: 409 });
      expect(f.db.installationPermit.delete).not.toHaveBeenCalled();
    },
  );

  function addHistoricalProposal(f: ReturnType<typeof fixture>, status = 'PENDING_CUSTOMER_APPROVAL') {
    const quote = { ...f.job.quotes[0], id: 11, version: 1, status: 'SUPERSEDED' };
    const revision = { ...f.job.revisions[0], id: 3, quoteId: quote.id, status };
    f.job.quotes.push(quote);
    f.job.revisions.push(revision);
    return { quote, revision };
  }

  it.each(['PENDING_ADMIN_APPROVAL', 'PENDING_CUSTOMER_APPROVAL'])(
    'allows a permit change with a historical %s revision tied to a superseded quote', async status => {
      const f = fixture();
      addHistoricalProposal(f, status);
      const before = f.preserved();
      expect((await f.workflow.findJob(3, admin)).canChangePermitResponsibility).toBe(true);
      expect((await f.change(false)).permit).toBeNull();
      expect(f.preserved()).toBe(before);
    },
  );

  const blocked: Array<[string, (state: ReturnType<typeof fixture>) => void]> = [
    ['an existing order', f => { f.estimate.order = { id: 15, status: { name: 'Pending' } }; }],
    ['a job that was canceled', f => { f.job.canceledAt = approvedAt; }],
    ['pending order review', f => { f.estimate.status.name = 'Pending order review'; }],
    ['a pending quote at the payment stage', f => { f.job.quotes[0].status = 'PENDING_CUSTOMER_APPROVAL'; }],
    ['a quote awaiting recalculation', f => { f.job.quotes[0].needsRecalculation = true; }],
    ['a pending installation revision', f => { f.job.revisions[0].status = 'DRAFT'; }],
    ['a draft linked to a superseded quote', f => { addHistoricalProposal(f, 'DRAFT'); }],
    ['a pending revision without its own quote', f => { addHistoricalProposal(f).revision.quoteId = 99; }],
    ['a pending revision from another job', f => { addHistoricalProposal(f).revision.installationJobId = 99; }],
    ['a superseded quote from another job', f => { addHistoricalProposal(f).quote.jobId = 99; }],
    ['an older quote still awaiting approval', f => { addHistoricalProposal(f).quote.status = 'PENDING_CUSTOMER_APPROVAL'; }],
    ['a current pending revision alongside a superseded quote', f => {
      addHistoricalProposal(f);
      f.job.revisions[0].status = 'PENDING_ADMIN_APPROVAL';
    }],
    ['an unfinished remeasurement', f => { f.job.measurements[0].status = 'PENDING'; }],
    ['a material revision in progress', f => { f.estimate.materialRevisions = [{ id: 7, activeSlot: 1 }]; }],
    ['a submitted permit even if its status is stale', f => { f.job.permit.submittedAt = approvedAt; }],
    ['a permit with a recorded municipal fee', f => { f.job.permit.cityFee = new Prisma.Decimal(0); }],
    ['a deposit for another job', f => { f.deposit.installationJobId = 99; }],
    ['no confirmed deposit', f => { f.job.payments = f.estimate.payments = []; }],
    ['a refunded deposit', f => { f.deposit.status = 'REFUNDED'; }],
    ['a partially refunded deposit', f => { f.deposit.refundedAmount = '15.00'; }],
    ['a partial deposit', f => { f.deposit.netPaidBaseAmount = '200.00'; }],
    ['a refund under review', f => { f.deposit.refundReviewPending = true; }],
    ['a payment awaiting reconciliation', f => { f.estimate.payments.push({ type: 'INSTALLMENT', status: 'PENDING', stripePaymentIntentId: 'pi_pending' }); }],
    ['a paid installment', f => { f.estimate.payments.push({ type: 'INSTALLMENT', status: 'PAID', sequence: 1, baseAmount: '10.00' }); }],
    ['a canceled retry with money collected', f => { f.estimate.payments.push({ type: 'INSTALLMENT', status: 'CANCELED', sequence: 1, netPaidBaseAmount: '25.00' }); }],
    ['a canceled retry with an earlier receipt', f => { f.estimate.payments.push({ type: 'INSTALLMENT', status: 'CANCELED', sequence: 1, _count: { receipts: 1 } }); }],
    ['a permit payment', f => { f.estimate.payments.push({ type: 'PERMIT', status: 'PAID', baseAmount: '1500.00' }); }],
  ];

  it.each(blocked)('does not allow the change with %s', async (_, prepare) => {
    const f = fixture();
    prepare(f);
    const before = buildPaymentSchedule(f.estimate);
    expect((await f.workflow.findJob(3, admin)).canChangePermitResponsibility).toBe(false);
    await expect(f.change(false)).rejects.toMatchObject({ status: 409 });
    expect(buildPaymentSchedule(f.estimate)).toEqual(before);
    expect(f.db.installationPermit.delete).not.toHaveBeenCalled();
    expect(f.db.eventLog.create).not.toHaveBeenCalled();
  });

  const blockedDuringVisit: typeof blocked = [
    ['unpaid deposit', f => { f.deposit.status = 'PENDING'; }],
    ['waived deposit', f => { f.job.dealerMeasurementsAcceptedAt = approvedAt; }],
    ['open checkout', f => { f.estimate.payments.push({ type: 'INSTALLMENT', status: 'PENDING', stripeSessionId: 'open' }); }],
    ['other payment', f => { f.estimate.payments.push({ type: 'MATERIAL', status: 'PAID' }); }],
    ['order', f => { f.estimate.order = { id: 1 }; }],
    ['submitted permit', f => { f.job.permit.submittedAt = approvedAt; }],
    ['active material revision', f => { f.estimate.materialRevisions = [{ activeSlot: 1 }]; }],
    ['another draft', f => { addHistoricalProposal(f, 'DRAFT'); }],
    ['unrelated revision', f => { f.job.revisions[0].installationJobId++; }],
    ['different revision stage', f => { f.job.revisions[0].status = 'PENDING_ADMIN_APPROVAL'; }],
  ];
  it.each(blockedDuringVisit)('rechecks %s before altering the permit during remeasurement', async (_, prepare) => {
    const f = duringVisit('MEASUREMENT_PENDING', 'DRAFT');
    expect((await f.workflow.findJob(3, admin)).canChangePermitResponsibility).toBe(true);
    prepare(f);
    await expect(f.change(false)).rejects.toMatchObject({ status: 409 });
    expect(f.db.installationPermit.delete).not.toHaveBeenCalled();
    expect(f.db.eventLog.create).not.toHaveBeenCalled();
  });
});
