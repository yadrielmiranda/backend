import { strict as assert } from 'node:assert';
import { ValidationPipe } from '@nestjs/common';
import Decimal from 'decimal.js';
import { ProposeInstallationMeasurementPieceDto } from './dto/installation-workflow.dto';
import { InstallationWorkflowService } from './installation-workflow.service';
import { InstallationWorkflowController } from './installation-workflow.controller';
import { InstallationPricingService } from './installation-pricing.service';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { EstimatePieceCalculatorService } from '@/estimates/calculation/estimate-piece-calculator.service';
import { MaterialRevisionsService } from '@/estimates/material-revisions/material-revisions.service';
import type { AuthUser } from '@/auth/types/auth-user.type';
import type { CreatePieceDto } from '@/pieces/dto/create-piece.dto';
import { resolvePieceDesign } from '@/pieces/piece-design';

const admin: AuthUser = { id: 1, role: { name: 'admin' } };
const owner: AuthUser = { id: 7, role: { name: 'dealer' } };
const d = (value: any) => new Decimal(String(value ?? 0));
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const newPiece = (overrides: Partial<CreatePieceDto> = {}): CreatePieceDto => ({
  mark: 'NEW', idProd: 1, idBrand: 1, idSyst: 1, idConf: 1, idFC: 1,
  idCryst: 1, idTint: 1, idCoat: 1, idPrivacy: 1,
  width: '30', height: '40', panelCount: 1, qty: 1, dealerMarkup: 25,
  ...overrides,
});

// Persistencia y catálogo simulados; se ejecutan los métodos reales de revisión,
// medición, agrupación, totales y creación de líneas automáticas.
function fixture({ useAgreementTransaction = false } = {}) {
  let nextId = 100;
  const calls: any[] = [];
  const state: any = {
    factor: 1,
    estimate: { id: 35, number: 'EST-35', idUser: 7, units: 1, status: { name: 'Active' }, order: null,
      user: { id: 7, role: { name: 'dealer' } }, ownerMarkupSnapshot: '0.5', dealerModeSnapshot: 'EXTERNAL',
      dealerEarningsPlanSnapshot: { percent: '50' }, paymentPlanSnapshot: null, promotionLockedAt: new Date(),
      taxRate: '0.07', customerTaxRate: '0.07', manualDiscount: null },
    pieces: [{ id: 10, idEst: 35, ...newPiece({ mark: 'ORIGINAL', width: '40', height: '50' }),
      rate: '200', price: '300', customerPrice: '375', regularPrice: '300', regularCustomerPrice: '375',
      markup: '0.5', dealerMarkup: '0.25', subtotal: '300', customerSubtotal: '375',
      netProfit: '100', netProfitD: '75', promotionSnapshot: null, dpPosPsf: '60', dpNegPsf: '70',
      screen: false, highBottom: false, highBottomPercent: null, pieceMuntin: null }],
    job: { id: 40, estimateId: 35, status: 'MEASUREMENT_PENDING', depositAmountSnapshot: '250',
      dealerMeasurementsAcceptedAt: null, completedAt: null, permitRequested: false },
    measurements: [{ id: 20, jobId: 40, pieceId: 10, unitIndex: 1, label: 'ORIGINAL', isManual: false,
      status: 'PENDING', widthIn: '40', heightIn: '50', panelCount: 1, measuredAt: null,
      heightLeftIn: null, heightRightIn: null, legHeightIn: null, sashHeightIn: null, windowHeightIn: null,
      doorWidthIn: null, doorHeightIn: null, leftSideliteWidthIn: null, rightSideliteWidthIn: null,
      leftPanels: null, rightPanels: null, horizontalHeights: null, lengthIn: null }],
    quotes: [{ id: 50, jobId: 40, version: 1, status: 'DRAFT', approvalReason: 'REMEASUREMENT',
      profileId: null, profileNameSnapshot: 'Original', profileAdjustmentPercent: '0', profileMinimumSnapshot: '0',
      baseSubtotal: '125', adjustedSubtotal: '125', total: '125', needsRecalculation: false,
      serviceMinimumsSnapshot: [], minimumAdjustment: '0', serviceMinimumAdjustment: '0', installationSurcharge: '0',
      submittedAt: null, approvedAt: null, coverageSnapshot: null }],
    lines: [{ id: 60, quoteId: 50, measurementId: 20, serviceId: 1, origin: 'AUTO', baseAmount: '100', adjustedAmount: '100' },
      { id: 61, quoteId: 50, measurementId: null, serviceId: 2, origin: 'USER_SELECTED', baseAmount: '25', adjustedAmount: '25' }],
    payments: [{ id: 70, installationJobId: 40, type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250', stripeSessionId: null }],
    appointments: [{ id: 80, jobId: 40, type: 'REMEASUREMENT', status: 'ACCEPTED' }],
    revisions: [], items: [], approvals: [], logs: [], materialRevisions: [],
  };
  const matches = (row: any, where: any): boolean => !where || Object.entries(where).every(([key, value]: [string, any]) => {
    if (key === 'OR') return value.some((part: any) => matches(row, part));
    if (key === 'AND') return (Array.isArray(value) ? value : [value]).every((part: any) => matches(row, part));
    if (key === 'revisionItems') return state.items.some((item: any) => item.measurementId === row.id && matches(item, value.some));
    if (key === 'revision') return matches(state.revisions.find((revision: any) => revision.id === row.revisionId), value);
    if (key === 'piece') return matches(state.pieces.find((piece: any) => piece.id === row.pieceId), value);
    if (!row) return false;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if ('in' in value) return value.in.includes(row[key]);
      if (Array.isArray(value.not)) return JSON.stringify(row[key]) !== JSON.stringify(value.not);
      if ('not' in value) return row[key] !== value.not;
      if (key === 'appliedAt' && 'gte' in value) return new Date(row[key]) >= new Date(value.gte);
      if ('lt' in value) return row[key] < value.lt;
      if ('gt' in value) return row[key] > value.gt;
      return matches(row[key], value);
    }
    return row[key] === value;
  });
  const relations = (piece: any) => piece && ({ ...piece,
    prod: { id: piece.idProd, name: 'Window', kind: piece.idProd === 2 ? 'LINEAR_MATERIAL' : 'GLAZED_UNIT' },
    bran: { name: 'Brand' }, syst: { name: 'System' }, conf: { conf: 'OX', fixedPanelCount: 1 },
    fColor: { color: 'White' }, cryst: { glass: 'Clear' }, pieceMuntin: null });
  const estimate = () => ({ ...state.estimate, pieces: state.pieces.map(relations), payments: state.payments,
    materialRevisions: state.materialRevisions });
  const quote = (row: any) => row && ({ ...row, lines: state.lines.filter((line: any) => line.quoteId === row.id),
    approvals: state.approvals.filter((approval: any) => approval.quoteId === row.id), coverageSnapshot: null });
  const revision = (row: any) => row && ({ ...row,
    items: state.items.filter((item: any) => item.revisionId === row.id).map((item: any) => ({ ...item,
      measurement: state.measurements.find((measurement: any) => measurement.id === item.measurementId) })),
    estimate: estimate(), installationJob: { measurements: state.measurements.filter((m: any) => m.pieceId != null && !m.isManual) } });
  const job = () => ({ ...state.job, estimate: estimate(), measurements: state.measurements,
    quotes: [...state.quotes].sort((a: any, b: any) => b.version - a.version).map(quote),
    revisions: [...state.revisions].sort((a: any, b: any) => b.version - a.version).map(revision),
    payments: state.payments, appointments: state.appointments, permit: state.job.permit ?? null });
  const collection = (key: string, present: (row: any) => any = (row) => row) => ({
    findMany: async ({ where } = {} as any) => state[key].filter((row: any) => matches(row, where)).map(present),
    findFirst: async ({ where, orderBy, include } = {} as any) => {
      const rows = state[key].filter((row: any) => matches(row, where));
      if (orderBy?.version === 'desc') rows.sort((a: any, b: any) => b.version - a.version);
      const result = present(rows[0]) ?? null;
      if (key === 'quotes' && result) {
        // A copied line gets new IDs from its new quote, never from the source.
        const select = include?.lines?.select;
        if (select) result.lines = result.lines.map((line: any) =>
          Object.fromEntries(Object.entries(line).filter(([field]) => select[field])));
        if (include?.revision) result.revision = revision(state.revisions.find((r: any) => r.quoteId === result.id)) ?? null;
      }
      return result;
    },
    findUnique: async ({ where }: any) => present(state[key].find((row: any) => matches(row, where))) ?? null,
    findUniqueOrThrow: async ({ where }: any) => {
      const row = state[key].find((row: any) => matches(row, where));
      if (!row) throw new Error(`Missing ${key}`); return present(row);
    },
    create: async ({ data }: any) => {
      const { items, lines, ...fields } = data;
      const row = { id: nextId++, ...copy(fields), createdAt: new Date(), updatedAt: new Date() };
      if (key === 'quotes') row.needsRecalculation ??= false;
      state[key].push(row);
      if (items?.create) for (const item of items.create) state.items.push({ id: nextId++, revisionId: row.id, ...copy(item) });
      for (const line of lines?.createMany?.data ?? lines?.create ?? []) {
        state.lines.push({ id: nextId++, quoteId: row.id, ...copy(line) });
      }
      return present(row);
    },
    createMany: async ({ data }: any) => {
      for (const fields of data) state[key].push({ id: nextId++, ...copy(fields), createdAt: new Date(), updatedAt: new Date() });
      return { count: data.length };
    },
    update: async ({ where, data }: any) => {
      const row = state[key].find((row: any) => matches(row, where));
      if (!row) throw new Error(`Missing ${key} for update`);
      Object.assign(row, copy(data), { updatedAt: new Date() }); return present(row);
    },
    updateMany: async ({ where, data }: any) => {
      const rows = state[key].filter((row: any) => matches(row, where));
      rows.forEach((row: any) => Object.assign(row, copy(data))); return { count: rows.length };
    },
    delete: async ({ where }: any) => {
      const index = state[key].findIndex((row: any) => matches(row, where));
      if (index < 0) throw new Error(`Missing ${key} for deletion`);
      return state[key].splice(index, 1)[0];
    },
    deleteMany: async ({ where }: any) => {
      const rows = state[key].filter((row: any) => matches(row, where));
      state[key] = state[key].filter((row: any) => !matches(row, where)); return { count: rows.length };
    },
    count: async ({ where } = {} as any) => state[key].filter((row: any) => matches(row, where)).length,
  });
  const db: any = {
    stripeProcessingCost: { findMany: async () => [] },
    energyRating: { findMany: jest.fn(async () => []) },
    estimate: { findUnique: async ({ select }: any) => {
        const result = estimate();
        const filter = select?.materialRevisions?.where;
        if (filter) result.materialRevisions = result.materialRevisions.filter((row: any) => matches(row, filter));
        return result;
      }, findUniqueOrThrow: async () => estimate(), findFirst: async () => estimate(),
      update: async ({ data }: any) => Object.assign(state.estimate, copy(data)) },
    installationJob: { findUnique: async ({ where, select }: any) => {
      if (where.id && where.id !== state.job.id) return null;
      const value = job();
      if (select?.quotes?.take) value.quotes = value.quotes.slice(0, select.quotes.take);
      if (select?.revisions?.take) value.revisions = value.revisions.slice(0, select.revisions.take);
      const items = select?.revisions?.include?.items;
      if (items?.where) for (const rev of value.revisions) rev.items = rev.items.filter((item: any) => matches(item, items.where));
      if (select?.payments?.where) value.payments = state.payments.filter((row: any) => matches(row, select.payments.where));
      if (select?.appointments?.where) value.appointments = state.appointments.filter((row: any) => matches(row, select.appointments.where));
      return value;
    }, update: async ({ data }: any) => Object.assign(state.job, copy(data)) },
    piece: collection('pieces', relations), installationQuote: collection('quotes', quote),
    estimateRevision: collection('revisions', revision), estimateRevisionItem: collection('items'),
    installationMeasurement: collection('measurements', (row) => row && ({ ...row, piece: relations(state.pieces.find((p: any) => p.id === row.pieceId)) })),
    installationQuoteLine: collection('lines'), installationQuoteApproval: collection('approvals'),
    installationAppointment: collection('appointments'), payment: collection('payments'), eventLog: collection('logs'),
    materialRevision: collection('materialRevisions'),
    installationPermit: {
      findUnique: async () => state.job.permit ?? null,
      update: async ({ data }: any) => Object.assign(state.job.permit, copy(data), { updatedAt: new Date() }),
    },
    estimateAgreement: { findMany: async () => [], findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
    product: { findUnique: async ({ where }: any) => ({ id: where.id, name: 'Window', kind: where.id === 2 ? 'LINEAR_MATERIAL' : 'GLAZED_UNIT' }) },
    brand: { findUnique: async () => ({ name: 'Brand' }) }, system: { findUnique: async () => ({ name: 'System' }) },
    config: { findUnique: async () => ({ conf: 'OX', fixedPanelCount: 1 }) }, crystal: { findUnique: async () => ({ glass: 'Clear' }) },
    sysConf: { findUnique: async () => ({ config: { conf: 'OX', fixedPanelCount: 1 }, dimensionMode: 'STANDARD', pricingComponents: [],
      installationServices: [{ service: { id: 1, name: 'Install', isActive: true, rules: [] } }] }) },
    pieceMuntin: { deleteMany: async () => ({ count: 0 }) }, $queryRaw: async () => [{ id: 35 }],
  };
  db.estimateRevisionItem.upsert = async ({ where, create, update }: any) => {
    const row = state.items.find((item: any) => matches(item, where.revisionId_measurementId));
    return row ? db.estimateRevisionItem.update({ where: { id: row.id }, data: update }) : db.estimateRevisionItem.create({ data: create });
  };
  db.$transaction = async (work: any) => {
    const before = copy(state);
    try { return await work(db); } catch (error) { Object.assign(state, before); throw error; }
  };
  const calculator = new EstimatePieceCalculatorService({} as never, {} as never);
  calculator.calculatePieceMetrics = async (input: any, markup: any, _db: any, cache: any) => {
    calls.push({ input: copy(input), markup: String(markup), promotions: copy(cache.promotions ?? []) });
    if (Number(input.width) <= 0) throw new Error('Invalid width');
    const rate = d(input.width).mul(5).mul(state.factor), price = rate.mul(d(1).add(markup));
    const customerPrice = price.mul(d(1).add(d(input.dealerMarkup).div(100)));
    return { ...input, screen: Boolean(input.screen), panelCount: 1, highBottom: Boolean(input.highBottom),
      highBottomPercent: null, rate, price, regularPrice: price, regularCustomerPrice: customerPrice, customerPrice,
      markup: d(markup), dealerMarkupDecimal: d(input.dealerMarkup).div(100), netProfit: price.sub(rate),
      subtotal: price.mul(input.qty), customerSubtotal: customerPrice.mul(input.qty), netProfitD: customerPrice.sub(price).mul(input.qty),
      dpPosPsf: d(60), dpNegPsf: d(70), promotionSnapshot: cache.promotions?.[0] ?? null };
  };
  const pricing: any = { calculateLine: (input: any) => ({ serviceId: 1, measurementId: input.measurementId,
    origin: 'AUTO', sourceSystemId: input.sourceSystemId, sourceConfigId: input.sourceConfigId,
    baseAmount: String(100 + Number(input.dimensions.widthIn ?? 0)), adjustedAmount: String(100 + Number(input.dimensions.widthIn ?? 0)) }) };
  const notifications: any = { createAndSend: async () => null, createAndSendToRoles: async () => null };
  const workflow = new InstallationWorkflowService(db, pricing, {} as never, calculator,
    { buildPieceMuntinCreateInput: () => null } as never, notifications);
  const engine = workflow as any;
  engine.promotions = { eligible: async (ownerId: number) => { assert.equal(ownerId, 7); return []; } };
  engine.recalculateQuoteTotals = async (id: number) => {
    const total = state.lines.filter((line: any) => line.quoteId === id).reduce((sum: Decimal, line: any) => sum.add(line.adjustedAmount), d(0));
    await db.installationQuote.update({ where: { id }, data: { total: total.toFixed(2) } });
  };
  engine.rebuildManualLines = async () => {};
  if (!useAgreementTransaction) engine.withAgreementJobTransaction = async (_id: number, work: any) => db.$transaction(work);
  Object.assign(state.estimate, calculator.calculateEstimateTotalsFromPersistedPieces(state.pieces, d('.07') as never, d('.07') as never));
  const controller = new InstallationWorkflowController(workflow);
  return { state, db, workflow, engine, calls, calculator, job, estimate, notifications, controller };
}

async function add(f: ReturnType<typeof fixture>, qty = 1, actor = admin) {
  return f.workflow.saveAddedPiece(40, { quoteId: f.state.quotes[f.state.quotes.length - 1].id, piece: newPiece({ qty }) }, actor);
}
async function confirmAll(f: ReturnType<typeof fixture>) {
  for (const measurement of [...f.state.measurements]) {
    await f.workflow.updateMeasurement(40, measurement.id, { label: measurement.label }, admin);
  }
}

type Fixture = ReturnType<typeof fixture>;
type Decision = 'APPROVED' | 'REJECTED';
const staleQuote = 'This quote has been updated since you opened it. Please review the latest version before approving or rejecting it.';

async function openReview(f: Fixture, user: AuthUser) {
  const job = await f.controller.findOne(40, { user } as never);
  assert.ok(job.quoteReviewToken);
  return { job, reviewToken: job.quoteReviewToken };
}

function respond(f: Fixture, user: AuthUser, decision: Decision, reviewToken?: string) {
  const request = { user } as never;
  return user.role.name === 'admin'
    ? f.controller.adminDecision(40, { decision, reviewToken }, request)
    : f.controller.customerDecision(40, { decision, reviewToken }, request);
}

async function decideCurrent(f: Fixture, user: AuthUser, decision: Decision) {
  const { reviewToken } = await openReview(f, user);
  return respond(f, user, decision, reviewToken);
}

async function expectConflict(f: Fixture, action: () => Promise<unknown>, message = staleQuote) {
  const before = copy(f.state);
  const ownerNotice = jest.spyOn(f.notifications, 'createAndSend').mockClear();
  const adminNotice = jest.spyOn(f.notifications, 'createAndSendToRoles').mockClear();
  const approval = jest.spyOn(f.db.installationQuoteApproval, 'create').mockClear();
  await expect(action()).rejects.toMatchObject({ status: 409, message });
  expect(approval).not.toHaveBeenCalled();
  expect(ownerNotice).not.toHaveBeenCalled();
  expect(adminNotice).not.toHaveBeenCalled();
  assert.deepEqual(copy(f.state), before);
}

describe('Installation quote decisions refer to the proposal that was reviewed', () => {
  async function submit(f: Fixture, user: AuthUser, notes?: string) {
    await f.workflow.submitQuote(40, { notes }, admin);
    if (user === owner) await decideCurrent(f, admin, 'APPROVED');
    return openReview(f, user);
  }

  async function pending(user: AuthUser) {
    const f = fixture();
    await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin);
    await confirmAll(f);
    const opened = await submit(f, user);
    return { f, opened };
  }

  it('prevents the owner from acting as admin or reusing the admin review at the next stage', async () => {
    const { f, opened } = await pending(admin);
    const { reviewToken } = opened;
    const request = { user: owner } as never;
    await expect(f.controller.adminDecision(40, { decision: 'APPROVED', reviewToken }, request))
      .rejects.toThrow('Admin approval is required at this stage.');
    expect(f.state.approvals).toHaveLength(0);
    await respond(f, admin, 'APPROVED', reviewToken);
    const next = await openReview(f, owner);
    expect(next.job.quotes[0].id).toBe(opened.job.quotes[0].id);
    await expectConflict(f, () => f.controller.customerDecision(40, { decision: 'APPROVED', reviewToken }, request));
    await respond(f, owner, 'APPROVED', next.reviewToken);
    expect(f.state.approvals.map((row: any) => row.stage)).toEqual(['ADMIN', 'CUSTOMER']);
  });

  for (const [stage, user] of [['ADMIN', admin], ['CUSTOMER', owner]] as const) {
    it(`requires a review token for a pending ${stage} decision`, async () => {
      const { f } = await pending(user);
      await expectConflict(f, () => respond(f, user, 'APPROVED'));
    });

    for (const decision of ['APPROVED', 'REJECTED'] as const) {
      it(`only records ${stage} ${decision} after reviewing the replacement from 42 to 52 inches`, async () => {
        const { f, opened } = await pending(user);
        const oldRevision = copy(f.state.revisions[0]);
        const oldItems = copy(f.state.items);
        const payments = copy(f.state.payments);
        expect(oldItems[0].proposedPieceInput.width).toBe('42');

        await f.workflow.updateMeasurement(40, 20, { widthIn: 52 }, admin);
        expect(f.state.quotes[0].status).toBe('SUPERSEDED');
        expect(copy(f.state.revisions[0])).toEqual({ ...oldRevision, status: 'SUPERSEDED' });
        const latest = await submit(f, user);
        const quoteId = latest.job.quotes[0].id;
        expect(quoteId).not.toBe(opened.job.quotes[0].id);
        expect(latest.reviewToken).not.toBe(opened.reviewToken);
        expect(f.job().revisions[0].items[0].proposedPieceInput.width).toBe('52');
        const approvalCount = f.state.approvals.length;

        // Simulate a competing edit after the initial access check and before acquiring the lock.
        jest.spyOn(f.engine, 'findJob').mockResolvedValueOnce(opened.job);
        await expectConflict(f, () => respond(f, user, decision, opened.reviewToken));
        await respond(f, user, decision, latest.reviewToken);
        expect(f.state.approvals).toHaveLength(approvalCount + 1);
        expect(f.state.approvals[approvalCount]).toMatchObject({ quoteId, stage, decision, actorId: user.id });
        const status = user === admin && decision === 'APPROVED' ? 'PENDING_CUSTOMER_APPROVAL' : decision;
        expect(f.job().quotes[0].status).toBe(status);
        expect(f.job().revisions[0].status).toBe(status);
        expect(f.state.pieces[0].width).toBe(status === 'APPROVED' ? '52' : '40');
        if (status === 'APPROVED') expect(String(f.state.estimate.totalPayable)).toBe('417.3');
        expect(copy(f.state.items.filter((row: any) => row.revisionId === oldRevision.id))).toEqual(oldItems);
        expect(f.state.payments).toEqual(payments);
        expect(user === admin ? f.notifications.createAndSend : f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
        await expectConflict(f, () => respond(f, user, decision, latest.reviewToken));
      });
    }

    it(`requires a fresh ${stage} review when the City Fee changes without a new quote version`, async () => {
      const { f } = await pending(user);
      f.state.job.permitRequested = true;
      f.state.job.permit = { jobId: 40, id: 21, status: 'SUBMITTED', permitFeeSnapshot: '1500.00', cityFee: null };
      f.state.estimate.paymentPlanSnapshot = { version: 1, planId: 1, name: 'Test', definition: defaultPlan };
      const before = await openReview(f, user);
      await f.workflow.updatePermit(40, { status: 'APPROVED', cityFee: 300 }, admin);
      const after = await openReview(f, user);
      expect(after.job.quotes[0]).toMatchObject({ id: before.job.quotes[0].id, version: before.job.quotes[0].version });
      expect(before.job.revisionComparison?.revised).toMatchObject({ cityFee: null, projectTotal: '2004.05' });
      expect(after.job.revisionComparison?.revised).toMatchObject({ cityFee: '300.00', projectTotal: '2304.05' });
      expect(after.reviewToken).not.toBe(before.reviewToken);
      await expectConflict(f, () => respond(f, user, 'APPROVED', before.reviewToken));
      await respond(f, user, 'APPROVED', after.reviewToken);
      expect(f.state.approvals.at(-1)).toMatchObject({ stage, decision: 'APPROVED' });
    });
  }

  it('protects equal-price field changes on an order while preserving the applied material revision', async () => {
    const { f, opened } = await pending(owner);
    await respond(f, owner, 'APPROVED', opened.reviewToken);
    const applied = copy(f.state.revisions[0]);
    expect(applied.appliedAt).toBeTruthy();
    f.state.estimate.order = {
      id: 9, number: 'SYNTHETIC', status: { name: 'Preparing for pickup' },
      fulfillmentMethod: 'INSTALLATION_DELIVERY', deliveries: [],
    };
    f.state.estimate.status.name = 'Ordered';
    const before = copy(f.state);

    await f.workflow.rebuildQuote(40, admin);
    const first = await submit(f, owner, 'First field change');
    await f.workflow.rebuildQuote(40, admin);
    const second = await submit(f, owner, 'Second field change');
    expect(first.job.quotes[0].id).not.toBe(second.job.quotes[0].id);
    expect(first.job.quotes[0].total).toEqual(second.job.quotes[0].total);
    expect(f.state.quotes[0].status).toBe('APPROVED');
    expect(f.state.quotes[1].status).toBe('SUPERSEDED');
    expect(copy(f.state.revisions)).toEqual([applied]);
    await expectConflict(f, () => respond(f, owner, 'APPROVED', first.reviewToken));
    await respond(f, owner, 'APPROVED', second.reviewToken);
    expect(f.state.quotes[2].status).toBe('APPROVED');
    for (const key of ['estimate', 'pieces', 'payments', 'revisions']) expect(copy(f.state[key])).toEqual(before[key]);
  });
});

describe('Corrections to proposed replacements and removals', () => {
  const staff = { user: admin } as never;
  const proposed = newPiece({ mark: 'W2', idSyst: 2, idConf: 2, width: '42', height: '50',
    idFC: 2, idCryst: 2, idTint: 2, dealerMarkup: 35 });
  const reason = 'CUSTOMER_REQUEST';
  const note = 'Bronze frame with new glass';
  const replace = (f: Fixture, measurementId = 20, piece = proposed) =>
    f.controller.proposeMeasurementPiece(40, measurementId, {
      quoteId: f.job().quotes[0].id, action: 'REPLACE', reason, note, piece,
    }, staff);
  const remove = (f: Fixture, measurementId = 20) =>
    f.controller.proposeMeasurementPiece(40, measurementId, {
      quoteId: f.job().quotes[0].id, action: 'REMOVE', reason: 'OTHER', note: 'Opening closed',
    }, staff);
  const restore = (f: Fixture, measurementId = 20, quoteId = f.job().quotes[0].id) =>
    f.controller.proposeMeasurementPiece(40, measurementId, { action: 'RESTORE', quoteId }, staff);

  it('requires the displayed quote for RESTORE and a reason for REPLACE and REMOVE', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } });
    const parse = (body: object) => pipe.transform(body, { type: 'body', metatype: ProposeInstallationMeasurementPieceDto });
    await expect(parse({ action: 'RESTORE', quoteId: 50 })).resolves.toMatchObject({ action: 'RESTORE', quoteId: 50 });
    await expect(parse({ action: 'RESTORE' })).rejects.toMatchObject({ status: 400 });
    await expect(parse({ action: 'RESTORE', quoteId: 0 })).rejects.toMatchObject({ status: 400 });
    for (const action of ['REMOVE', 'REPLACE']) {
      await expect(parse({ action, quoteId: 50 })).rejects.toMatchObject({ status: 400 });
      await expect(parse({ action, reason, ...(action === 'REPLACE' ? { piece: proposed } : {}) }))
        .resolves.toMatchObject({ action, reason });
    }
  });

  it('applies corrected replacement specifications, price and markup only after both approvals', async () => {
    const f = fixture();
    const original = copy(f.state.pieces), payments = copy(f.state.payments);
    await replace(f);
    const snapshot = copy(f.state.items[0].originalSnapshot);
    const beforePreview = copy(f.state);
    const preview = await f.controller.calculateMeasurementPiece(40, 20, { ...proposed, width: '44' }, staff);
    expect(copy(f.state)).toEqual(beforePreview);
    expect(preview.customerPrice.toFixed(2)).toBe('445.50');
    const updated = await f.controller.updateMeasurement(40, 20, { quoteId: 50, widthIn: 44 }, staff);
    expect(updated.revisions[0].items[0]).toMatchObject({
      action: 'REPLACE', reason, reasonNote: note, originalSnapshot: snapshot,
      proposedPieceInput: { ...proposed, width: '44' },
      calculatedSnapshot: { price: '330.00', customerPrice: preview.customerPrice.toFixed(2) },
    });
    expect(updated.revisions[0].revisedTotals).toMatchObject({ units: 1, customerTotalPayable: '476.69' });
    const submitted = await f.controller.submit(40, {}, staff);
    expect(submitted.quotes[0].lines).toContainEqual(expect.objectContaining({
      origin: 'AUTO', measurementId: 20, sourceSystemId: 2, sourceConfigId: 2, adjustedAmount: '144',
    }));
    await decideCurrent(f, admin, 'APPROVED');
    expect(f.state.pieces).toEqual(original);
    await decideCurrent(f, owner, 'APPROVED');
    expect(f.state.pieces).toMatchObject([{ idSyst: 2, idConf: 2, idFC: 2, idCryst: 2, idTint: 2,
      qty: 1, width: '44', height: '50', dealerMarkup: '0.35', customerPrice: '445.5' }]);
    expect(f.state.payments).toEqual(payments);
  });

  it('still requires review when the original dimensions and installation prices return but the glass differs', async () => {
    const f = fixture();
    // Frozen preliminary quote matches the services for the original width of 40.
    Object.assign(f.state.quotes[0], { status: 'SUPERSEDED', total: '165' });
    Object.assign(f.state.lines[0], { sourceSystemId: 1, sourceConfigId: 1, baseAmount: '140', adjustedAmount: '140' });
    await replace(f, 20, newPiece({ mark: 'ORIGINAL', idCryst: 2, width: '42', height: '50' }));
    await f.controller.updateMeasurement(40, 20, { widthIn: 40 }, staff);
    const submitted = await f.controller.submit(40, {}, staff);
    expect(submitted.quotes[0]).toMatchObject({ status: 'PENDING_ADMIN_APPROVAL', version: 2, total: '165.00' });
    expect(submitted.revisions[0].items[0]).toMatchObject({
      action: 'REPLACE', reason, reasonNote: note, proposedPieceInput: { width: '40', idCryst: 2 },
    });
    expect(f.state.pieces[0].idCryst).toBe(1);
  });

  it('keeps the replacement panel count even on a notes-only edit and ignores a conflicting fixed count', async () => {
    const f = fixture();
    f.db.config.findUnique = async ({ where }: any) => where.id === 3
      ? { conf: 'OXO', fixedPanelCount: 3 } : { conf: 'O', fixedPanelCount: 1 };
    const calculate = f.calculator.calculatePieceMetrics.bind(f.calculator);
    f.calculator.calculatePieceMetrics = async (...args) =>
      ({ ...await calculate(...args), panelCount: args[0].idConf === 3 ? 3 : 1 });
    await replace(f, 20, { ...proposed, idConf: 3, panelCount: 3 });
    const before = copy(f.state.items), count = f.calls.length;
    await f.controller.updateMeasurement(40, 20, { notes: 'Check sill' }, staff);
    expect(f.state.measurements[0]).toMatchObject({ panelCount: 3, notes: 'Check sill' });
    expect(copy(f.state.items)).toEqual(before);
    expect(f.calls).toHaveLength(count);
    const updated = await f.controller.updateMeasurement(40, 20, { widthIn: 60, panelCount: 1 }, staff);
    expect(updated.measurements[0].panelCount).toBe(3);
    expect(updated.revisions[0].items[0]).toMatchObject({ action: 'REPLACE', reasonNote: note,
      proposedPieceInput: { idConf: 3, panelCount: 3, width: '60' } });
    expect(f.calls.at(-1).input.panelCount).toBe(3);
  });

  it('uses the proposed linear length when replacing a window', async () => {
    const f = fixture();
    await replace(f, 20, { ...proposed, idProd: 2, width: '96', height: null });
    const updated = await f.controller.updateMeasurement(40, 20, { lengthIn: 100 }, staff);
    expect(updated.revisions[0].items[0]).toMatchObject({ action: 'REPLACE', reasonNote: note,
      proposedPieceInput: { idProd: 2, width: '100' }, calculatedSnapshot: { price: '750.00' } });
    expect(updated.measurements[0].widthIn).toBeNull();
    expect(String(updated.measurements[0].lengthIn)).toBe('100');
  });

  function mullionFixture() {
    const f = fixture();
    Object.assign(f.state.pieces[0], { idProd: 2, mark: 'F1', width: '54', height: null });
    Object.assign(f.state.measurements[0], { label: 'F1', widthIn: '54', lengthIn: '54', heightIn: null });
    f.engine.pricing = new InstallationPricingService(f.db);
    f.db.sysConf.findUnique = async ({ where }) => ({
      config: { conf: where.idSystem_idConfig.idConfig === 2 ? '1x4' : '2x4', prod: { kind: 'LINEAR_MATERIAL' } },
      dimensionMode: 'STANDARD', pricingComponents: [],
      installationServices: [{ service: { id: 1, name: 'Clipped Aluminum Tube Mullion', isActive: true,
        billingUnit: 'UNIT', ruleMetric: 'WIDTH', baseRate: d(100), rules: [] } }],
    });
    return f;
  }

  const mullion = { ...proposed, idProd: 2, mark: 'F1', width: '54', height: null };

  it.each([false, true])('submits the current mullion replacement with prior recalculation = %s', async recalculate => {
    const f = mullionFixture();
    const payments = copy(f.state.payments);
    await replace(f, 20, mullion);
    await f.controller.updateMeasurement(40, 20, { lengthIn: 60 }, staff);
    expect(f.job().quotes[0].needsRecalculation).toBe(true);
    if (recalculate) {
      const rebuilt = await f.controller.rebuild(40, staff);
      expect(rebuilt.quotes[0].needsRecalculation).toBe(false);
    }
    const submitted = await f.controller.submit(40, {}, staff);
    expect(submitted.quotes[0]).toMatchObject({ status: 'PENDING_ADMIN_APPROVAL', needsRecalculation: false, total: '125.00' });
    expect(submitted.quotes[0].lines.filter(line => line.origin === 'AUTO')).toMatchObject([
      { measurementId: 20, sourceConfigId: 2, metricValue: '60', adjustedAmount: '100' },
    ]);
    expect(submitted.revisions[0].items[0]).toMatchObject({
      action: 'REPLACE', proposedPieceInput: { idConf: 2, width: '60' }, reason, reasonNote: note,
    });
    expect(f.state.pieces[0]).toMatchObject({ idConf: 1, width: '54' });
    expect(f.state.payments).toEqual(payments);
  });

  it('recalculates a restored mullion from its original length after removing it', async () => {
    const f = mullionFixture();
    await remove(f);
    await restore(f);
    const rebuilt = await f.controller.rebuild(40, staff);
    expect(rebuilt.quotes[0].lines).toContainEqual(expect.objectContaining({
      origin: 'AUTO', measurementId: 20, sourceConfigId: 1, metricValue: '54',
    }));
  });

  it('keeps the draft intact and identifies the unit when a submitted mullion lacks a measurement', async () => {
    const f = mullionFixture();
    await replace(f, 20, mullion);
    f.state.measurements[0].lengthIn = null;
    const before = copy(f.state);
    await expect(f.controller.submit(40, {}, staff)).rejects.toMatchObject({
      status: 400, message: 'Piece "F1", unit 1. Width for service "Clipped Aluminum Tube Mullion" must be greater than zero.',
    });
    expect(copy(f.state)).toEqual(before);
  });

  it('rolls back a failed replacement recalculation including the measurement and pending decision', async () => {
    const f = fixture();
    await replace(f);
    await f.controller.submit(40, {}, staff);
    const before = copy(f.state);
    jest.spyOn(f.calculator, 'calculatePieceMetrics').mockRejectedValueOnce(new Error('Outside size limits'));
    await expect(f.controller.updateMeasurement(40, 20, { widthIn: 150 }, staff)).rejects.toThrow('Outside size limits');
    expect(copy(f.state)).toEqual(before);
  });

  it('only an explicit restore recovers the original unit and price after removing a replacement', async () => {
    const f = fixture();
    await replace(f);
    await remove(f);
    const before = copy(f.state);
    await expect(f.controller.calculateMeasurementPiece(40, 20, proposed, staff)).rejects.toMatchObject({ status: 409 });
    await expect(replace(f)).rejects.toMatchObject({ status: 409 });
    await expect(f.controller.updateMeasurement(40, 20, { widthIn: 44 }, staff)).rejects.toMatchObject({ status: 409 });
    expect(copy(f.state)).toEqual(before);
    f.state.factor = 9;
    const restored = await restore(f);
    expect(restored.measurements[0].status).toBe('COMPLETED');
    expect(String(restored.measurements[0].widthIn)).toBe('40');
    expect(String(restored.measurements[0].heightIn)).toBe('50');
    expect(restored.revisions[0].items[0]).toMatchObject({ action: 'UNCHANGED',
      proposedPieceInput: { width: '40', idSyst: 1, idFC: 1, idCryst: 1, dealerMarkup: 25 } });
    expect(restored.revisions[0].revisedTotals).toMatchObject({ units: 1, priceT: '300.00' });
    expect(restored.quotes[0].needsRecalculation).toBe(true);
    await expect(restore(f)).rejects.toMatchObject({ status: 409 });
    const rebuilt = await f.controller.rebuild(40, staff);
    expect(rebuilt.quotes[0].lines).toContainEqual(expect.objectContaining({
      origin: 'AUTO', measurementId: 20, sourceSystemId: 1, adjustedAmount: '140',
    }));
  });

  it('rejects stale measurements, replacements, removals and restorations without changing the draft', async () => {
    const f = fixture();
    await replace(f);
    const before = copy(f.state);
    await expect(f.controller.updateMeasurement(40, 20, { quoteId: 50, unitIndex: 2, notes: 'wrong unit' }, staff))
      .rejects.toMatchObject({ status: 409 });
    await expect(f.controller.updateMeasurement(40, 20, { quoteId: 49, notes: 'stale' }, staff))
      .rejects.toMatchObject({ status: 409 });
    for (const action of ['REPLACE', 'REMOVE'] as const) {
      await expect(f.controller.proposeMeasurementPiece(40, 20, {
        action, quoteId: 49, reason, ...(action === 'REPLACE' ? { piece: proposed } : {}),
      }, staff)).rejects.toMatchObject({ status: 409 });
    }
    expect(copy(f.state)).toEqual(before);
    await remove(f);
    const removed = copy(f.state);
    await expect(restore(f, 20, 49)).rejects.toMatchObject({ status: 409 });
    expect(copy(f.state)).toEqual(removed);
  });

  async function threeUnits() {
    const f = fixture();
    Object.assign(f.state.pieces[0], { qty: 3, subtotal: '900', customerSubtotal: '1125', netProfit: '300', netProfitD: '225' });
    Object.assign(f.state.estimate, f.calculator.calculateEstimateTotalsFromPersistedPieces(
      f.state.pieces, d('.07') as never, d('.07') as never,
    ));
    for (const i of [1, 2]) f.state.measurements.push({ ...f.state.measurements[0], id: 20 + i, unitIndex: 1 + i });
    await replace(f);
    await replace(f, 21, { ...proposed, mark: 'W3', idSyst: 3, width: '45' });
    await remove(f, 22);
    return f;
  }

  function checkProposal(job: Awaited<ReturnType<InstallationWorkflowService['findJob']>>, width: string, addedId?: number) {
    const quote = job.quotes[0];
    const revision = job.revisions.find(r => r.quoteId === quote.id);
    expect(quote).toMatchObject({ status: 'PENDING_ADMIN_APPROVAL', approvals: [] });
    expect(revision?.items).toHaveLength(addedId ? 4 : 3);
    expect(revision?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ measurementId: 20, action: 'REPLACE', reason, reasonNote: note,
        proposedPieceInput: expect.objectContaining({ idSyst: 2, width }) }),
      expect.objectContaining({ measurementId: 21, action: 'REPLACE', reason, reasonNote: note,
        proposedPieceInput: expect.objectContaining({ idSyst: 3, width: '45' }) }),
      expect.objectContaining({ measurementId: 22, action: 'REMOVE', reason: 'OTHER', reasonNote: 'Opening closed' }),
    ]));
    if (addedId) expect(revision?.items).toContainEqual(expect.objectContaining({ action: 'ADD', measurementId: addedId }));
    expect(revision?.revisedTotals).toMatchObject({ units: addedId ? 3 : 2 });
    const lines = quote.lines.filter(line => line.origin === 'AUTO');
    const expected = [[20, 2], [21, 3], ...(addedId ? [[addedId, 1]] : [])];
    expect(lines).toHaveLength(expected.length);
    expect(lines.map(line => [line.measurementId, line.sourceSystemId])).toEqual(expect.arrayContaining(expected));
    expect(quote.lines.filter(line => line.origin === 'USER_SELECTED')).toHaveLength(1);
  }

  for (const stage of ['ADMIN', 'CUSTOMER'] as const) {
    it(`preserves the other units and requires fresh approvals when correcting a pending ${stage} proposal`, async () => {
      const f = await threeUnits();
      const original = copy(f.state.pieces), payments = copy(f.state.payments);
      await f.controller.submit(40, {}, staff);
      if (stage === 'CUSTOMER') await decideCurrent(f, admin, 'APPROVED');
      const previousItems = copy(f.state.items);
      const current = await f.controller.updateMeasurement(40, 20, { quoteId: 50, widthIn: 44 }, staff);
      expect(current.quotes[0]).toMatchObject({ status: 'DRAFT', version: 2 });
      expect(current.revisions[0].items).toHaveLength(3);
      expect(current.revisions[1].status).toBe('SUPERSEDED');
      checkProposal(await f.controller.submit(40, {}, staff), '44');
      expect(copy(f.state.items.filter((i: any) => i.revisionId === previousItems[0].revisionId))).toEqual(previousItems);
      await decideCurrent(f, admin, 'APPROVED');
      expect(f.state.pieces).toEqual(original);
      await decideCurrent(f, owner, 'APPROVED');
      expect(f.state.pieces).toMatchObject([{ qty: 1, idSyst: 2, width: '44' }, { qty: 1, idSyst: 3, width: '45' }]);
      expect(f.state.estimate.units).toBe(2);
      expect(f.state.payments).toEqual(payments);
    });

    it(`rebuilds services from a rejected ${stage} proposal including additions and removals`, async () => {
      const f = await threeUnits();
      await add(f);
      const addedId = f.state.items.find((item: any) => item.action === 'ADD').measurementId;
      await f.controller.updateMeasurement(40, addedId, { label: 'Added' }, staff);
      await f.controller.submit(40, {}, staff);
      if (stage === 'CUSTOMER') await decideCurrent(f, admin, 'APPROVED');
      const before = copy(f.state);
      await expect(restore(f, 22)).rejects.toMatchObject({ status: 409 });
      expect(copy(f.state)).toEqual(before);
      await decideCurrent(f, stage === 'CUSTOMER' ? owner : admin, 'REJECTED');
      if (stage === 'ADMIN') await f.controller.addMeasurement(40, { label: 'Installation only', widthIn: 10 }, staff);
      const draft = await f.controller.rebuild(40, staff);
      expect(draft.revisions[0].quoteId).toBe(draft.quotes[0].id);
      expect(draft.revisions[1].status).toBe('REJECTED');
      checkProposal(await f.controller.submit(40, {}, staff), '42', addedId);
    });
  }

  it('corrects a replacement directly after rejection and restores a removed unit during review', async () => {
    const f = await threeUnits();
    await f.controller.submit(40, {}, staff);
    await decideCurrent(f, admin, 'REJECTED');
    const corrected = await f.controller.updateMeasurement(40, 20, { quoteId: 50, widthIn: 44 }, staff);
    expect(corrected.revisions[1].status).toBe('REJECTED');
    checkProposal(await f.controller.submit(40, {}, staff), '44');
    const restored = await restore(f, 22);
    expect(restored.quotes[0]).toMatchObject({ version: 3, status: 'DRAFT' });
    expect(restored.revisions[0].items).toContainEqual(expect.objectContaining({ measurementId: 22, action: 'UNCHANGED' }));
    expect(restored.revisions[0].revisedTotals).toMatchObject({ units: 3 });
    expect(restored.revisions[1].items).toContainEqual(expect.objectContaining({ measurementId: 22, action: 'REMOVE' }));
  });

  it('retains all pending units when adding an installation-only opening then submitting directly', async () => {
    const f = await threeUnits();
    await f.controller.submit(40, {}, staff);
    await f.controller.addMeasurement(40, { label: 'Existing frame', widthIn: 36, heightIn: 48 }, staff);
    checkProposal(await f.controller.submit(40, {}, staff), '42');
  });

  it.each(['submit', 'edit addition'])('recovers a rejected proposal in a legacy draft on first action: %s', async action => {
    const f = await threeUnits();
    let addedId: number | undefined;
    if (action === 'edit addition') {
      await add(f);
      addedId = f.state.items.find((item: any) => item.action === 'ADD').measurementId as number;
      await f.controller.updateMeasurement(40, addedId, { label: 'Added' }, staff);
    }
    await f.controller.submit(40, {}, staff);
    await decideCurrent(f, admin, 'REJECTED');
    const previous = f.state.quotes[0];
    previous.status = 'SUPERSEDED';
    f.state.quotes.push({ ...previous, id: 51, version: 2, status: 'DRAFT', submittedAt: null, needsRecalculation: false });
    f.state.lines.push({ id: 65, quoteId: 51, origin: 'USER_SELECTED', serviceId: 2, adjustedAmount: '25' });
    for (const measurement of f.state.measurements) f.state.lines.push({
      id: measurement.id + 50, quoteId: 51, origin: 'AUTO', measurementId: measurement.id,
      serviceId: 1, sourceSystemId: 1, sourceConfigId: 1, adjustedAmount: '140',
    });
    const before = copy(f.state);
    const displayed = await f.controller.findOne(40, staff);
    expect(displayed).toMatchObject({ measurementRevisionId: f.state.revisions[0].id });
    expect(displayed.revisions[0].items).toContainEqual(expect.objectContaining({ measurementId: 22, action: 'REMOVE' }));
    expect(copy(f.state)).toEqual(before);
    if (addedId) {
      expect(displayed.measurements.some(m => m.id === addedId)).toBe(true);
      const draft = await f.controller.updateMeasurement(40, addedId, { quoteId: 51, widthIn: 32 }, staff);
      expect(draft.revisions[0].items.find(i => i.measurementId === addedId)?.proposedPieceInput).toMatchObject({ width: '32' });
    }
    checkProposal(await f.controller.submit(40, {}, staff), '42', addedId);
  });

  it.each([
    { change: 'material after submission', offset: 1000, changed: true, keep: false },
    { change: 'material before submission', offset: -1000, changed: true, keep: true },
    { change: 'only contact details after submission', offset: 1000, changed: false, keep: true },
  ])('checks the rejected proposal against a separate revision of $change', async ({ offset, changed, keep }) => {
    const f = fixture();
    await replace(f);
    await f.controller.submit(40, {}, staff);
    await decideCurrent(f, admin, 'REJECTED');
    const submittedAt = new Date(f.state.revisions[0].submittedAt);
    f.state.materialRevisions.push({ id: 1, estimateId: 35, status: 'APPLIED', activeSlot: null,
      items: changed ? [{ pieceId: 10, action: 'UPDATE' }] : [], appliedAt: new Date(submittedAt.getTime() + offset) });
    expect(await f.controller.findOne(40, staff)).toMatchObject({ measurementRevisionId: keep ? f.state.revisions[0].id : null });
    const draft = await f.controller.rebuild(40, staff);
    expect(draft.revisions.some(r => r.quoteId === draft.quotes[0].id && r.items.some(i => i.action === 'REPLACE'))).toBe(keep);
    expect(draft.quotes[0].lines).toContainEqual(expect.objectContaining({ origin: 'AUTO', sourceSystemId: keep ? 2 : 1 }));
    expect(draft.revisions.at(-1)?.status).toBe('REJECTED');
  });

  it('does not allow restoration by the owner or after order creation', async () => {
    const f = fixture();
    await remove(f);
    await expect(f.controller.proposeMeasurementPiece(40, 20, { action: 'RESTORE', quoteId: 50 }, { user: owner } as never))
      .rejects.toThrow(/Only company staff/);
    f.state.estimate.order = { id: 17, fulfillmentMethod: 'UNDECIDED', deliveries: [] };
    const before = copy(f.state);
    await expect(restore(f)).rejects.toThrow(/order/i);
    expect(copy(f.state)).toEqual(before);
  });
});

describe('Remeasurement after installation cancellation', () => {
  type Stage = 'DRAFT' | 'PENDING_ADMIN_APPROVAL' | 'PENDING_CUSTOMER_APPROVAL';

  async function proposal(stage: Stage) {
    const f = fixture();
    f.engine.logs.log = jest.fn();
    await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin);
    await add(f);
    await confirmAll(f);
    if (stage !== 'DRAFT') await f.workflow.submitQuote(40, {}, admin);
    if (stage === 'PENDING_CUSTOMER_APPROVAL') await decideCurrent(f, admin, 'APPROVED');
    assert.equal(f.state.quotes[0].status, stage);
    assert.equal(f.state.revisions[0].status, stage);
    return f;
  }

  async function expectReadOnly(f: Fixture, action: () => Promise<unknown>) {
    await expectConflict(f, action, 'This installation was canceled. Its quote and measurements are read-only.');
  }

  for (const stage of ['DRAFT', 'PENDING_ADMIN_APPROVAL', 'PENDING_CUSTOMER_APPROVAL'] as const) {
    it(`supersedes the ${stage} quote and revision without applying them or recording a rejection`, async () => {
      const f = await proposal(stage);
      const before = copy(f.state);
      await f.workflow.cancelInstallation(40, { reason: 'Material only' }, admin);
      assert.equal(f.state.job.status, 'CANCELED');
      assert.ok(f.state.job.canceledAt);
      assert.equal(f.state.quotes[0].status, 'SUPERSEDED');
      assert.equal(f.state.revisions[0].status, 'SUPERSEDED');
      for (const key of ['estimate', 'pieces', 'payments', 'measurements', 'items', 'approvals']) {
        assert.deepEqual(copy(f.state[key]), before[key]);
      }
    });
  }

  for (const decision of ['APPROVED', 'REJECTED'] as const) {
    it(`retains a previously ${decision} proposal and the corresponding materials and deposit`, async () => {
      const f = await proposal('PENDING_CUSTOMER_APPROVAL');
      await decideCurrent(f, owner, decision);
      assert.equal(f.state.pieces.length, decision === 'APPROVED' ? 2 : 1);
      const before = copy(f.state);
      await f.workflow.cancelInstallation(40, {}, admin);
      assert.equal(f.state.job.status, 'CANCELED');
      for (const key of ['quotes', 'revisions', 'approvals', 'pieces', 'estimate', 'payments']) {
        assert.deepEqual(copy(f.state[key]), before[key]);
      }
    });

    for (const stage of ['PENDING_ADMIN_APPROVAL', 'PENDING_CUSTOMER_APPROVAL'] as const) {
      it(`blocks ${decision} for a legacy ${stage} proposal with either cancellation marker`, async () => {
        const f = await proposal(stage);
        const previousStatus = f.state.job.status;
        const user = stage === 'PENDING_ADMIN_APPROVAL' ? admin : owner;
        const { reviewToken } = await openReview(f, user);
        const attempt = () => respond(f, user, decision, reviewToken);
        f.state.job.status = 'CANCELED';
        await expectReadOnly(f, attempt);
        Object.assign(f.state.job, { status: previousStatus, canceledAt: new Date() });
        await expectReadOnly(f, attempt);
      });
    }
  }

  it('checks cancellation inside the transaction even after a successful initial read', async () => {
    const f = await proposal('PENDING_CUSTOMER_APPROVAL');
    const { job, reviewToken } = await openReview(f, owner);
    await f.workflow.cancelInstallation(40, {}, admin);
    jest.spyOn(f.engine, 'findJob').mockImplementationOnce(async () => job);
    await expectReadOnly(f, () => respond(f, owner, 'APPROVED', reviewToken));
  });

  const edits: Record<string, (f: Fixture) => Promise<unknown>> = {
    'recalculate the quote': f => f.workflow.rebuildQuote(40, admin),
    'submit the quote': f => f.workflow.submitQuote(40, {}, admin),
    'add a service': f => f.workflow.addLine(40, { serviceId: 2 }, admin),
    'remove a service': f => f.workflow.removeLine(40, 61, admin),
    'add a measurement': f => f.workflow.addMeasurement(40, { label: 'Extra' }, admin),
    'modify a measurement': f => f.workflow.updateMeasurement(40, 20, { widthIn: 43 }, admin),
    'edit a label': f => f.workflow.updateMeasurement(40, 20, { label: 'New name' }, admin),
    'calculate a replacement': f => f.workflow.calculateMeasurementPiece(40, 20, newPiece(), admin),
    'replace a piece': f => f.workflow.proposeMeasurementPiece(40, 20,
      { action: 'REPLACE', reason: 'CUSTOMER_REQUEST', piece: newPiece() }, admin),
    'restore a removed piece': f => f.workflow.proposeMeasurementPiece(40, 20,
      { action: 'RESTORE', quoteId: f.job().quotes[0].id }, admin),
    'calculate an addition': f => f.workflow.calculateAddedPiece(40, { piece: newPiece() }, admin),
    'add a piece': f => add(f),
    'remove a proposed addition': f => f.workflow.removeAddedPiece(40,
      f.state.items.find((item: any) => item.action === 'ADD').measurementId, admin),
  };
  for (const [name, edit] of Object.entries(edits)) {
    it(`cannot ${name} on a canceled installation`, async () => {
      const f = await proposal('DRAFT');
      await f.workflow.cancelInstallation(40, {}, admin);
      await expectReadOnly(f, () => edit(f));
    });
  }
});

describe('Manual measurements after installation completion', () => {
  const req = { user: admin } as never;
  const edits = {
    add: (f: Fixture) => f.controller.addMeasurement(40, { label: 'New opening', widthIn: 36 }, req),
    resize: (f: Fixture) => f.controller.updateMeasurement(40, 21, { widthIn: 36 }, req),
    relabel: (f: Fixture) => f.controller.updateMeasurement(40, 21, { label: 'New label' }, req),
  };

  for (const [action, edit] of Object.entries(edits)) {
    it.each(['COMPLETED', 'completedAt', 'Installed'])(
      `cannot ${action} after %s, even from a previously open page`, async marker => {
        const f = fixture({ useAgreementTransaction: true });
        f.state.estimate.status.name = 'Ordered';
        f.state.estimate.order = { id: 9, status: { name: 'Installation in progress' }, deliveries: [] };
        f.state.job.status = 'IN_PROGRESS';
        Object.assign(f.state.quotes[0], { status: 'APPROVED', approvedAt: new Date(0) });
        f.state.appointments[0].status = 'COMPLETED';
        f.state.measurements[0].status = 'COMPLETED';
        f.state.measurements.push({ ...f.state.measurements[0], id: 21, pieceId: null, isManual: true });
        const stale = copy(await f.controller.findOne(40, req));
        jest.spyOn(f.engine, 'findJob').mockResolvedValueOnce(stale);
        f.state.job.status = marker === 'COMPLETED' ? 'COMPLETED' : 'QUOTE_DRAFT';
        if (marker === 'completedAt') f.state.job.completedAt = new Date();
        if (marker === 'Installed') f.state.estimate.order.status.name = 'Installed';
        const before = copy(f.state);
        const lock = jest.spyOn(f.db, '$queryRaw');
        const create = jest.spyOn(f.db.installationMeasurement, 'create');
        const update = jest.spyOn(f.db.installationMeasurement, 'update');
        const draft = jest.spyOn(f.db.installationQuote, 'create');
        const notice = jest.spyOn(f.notifications, 'createAndSendToRoles');

        await expect(edit(f)).rejects.toMatchObject({ status: 409, response: { code: 'INSTALLATION_CLOSED' } });
        expect(lock).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining('FOR UPDATE')]), 35);
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(draft).not.toHaveBeenCalled();
        expect(notice).not.toHaveBeenCalled();
        expect(copy(f.state)).toEqual(before);
      },
    );
  }
});

describe('Combined remeasurement and added pieces', () => {
  it('stores the calculated frame when changed measurements produce a proposal', async () => {
    const f = fixture();
    const calculate = f.calculator.calculatePieceMetrics.bind(f.calculator);
    f.calculator.calculatePieceMetrics = async (...args) => ({ ...await calculate(...args), idFC: 77 });
    await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin);
    assert.equal(f.state.items[0].proposedPieceInput.idFC, 77);
    assert.equal(f.state.pieces[0].idFC, 1);
  });

  it('uses the linked frame for added pieces and preserves its saved mapping when reusing the price', async () => {
    const f = fixture();
    const color = { id: 12, name: 'Oak', hexCode: '#995522', isActive: true, idFrameColor: 7 };
    f.db.systemDesignOption = { findUnique: async () => ({
      system: { idBrand: 1, idProduct: 1, isActive: true, allowDesign: true, brandProduct: { product: { diagramFamily: 'GARAGE_DOOR' } } },
      design: { id: 11, name: 'Solid', imageUrl: null, isActive: true }, color,
    }) };
    f.db.systemFrameColor = { findUnique: async () => ({ frameColor: { isActive: true } }) };
    f.db.designColor = { findUnique: async () => color };
    const calculate = f.calculator.calculatePieceMetrics.bind(f.calculator);
    f.calculator.calculatePieceMetrics = async (...args) => ({ ...await calculate(...args), ...await resolvePieceDesign(f.db, args[0]) });
    const piece = newPiece({ idDesign: 11, idDesignColor: 12 });
    await f.workflow.saveAddedPiece(40, { piece }, admin);
    const item = f.state.items[0];
    assert.equal(item.proposedPieceInput.idFC, 7);
    assert.equal(item.calculatedSnapshot.designSnapshot.color.idFrameColor, 7);
    const count = f.calls.length;
    color.idFrameColor = 9;
    await f.workflow.saveAddedPiece(40, { piece, measurementId: item.measurementId }, admin);
    assert.equal(f.state.items[0].proposedPieceInput.idFC, 7);
    assert.equal(f.calls.length, count);

    // An old proposal without a saved frame link must migrate before price reuse.
    f.state.items[0].proposedPieceInput.idFC = 1;
    delete f.state.items[0].calculatedSnapshot.designSnapshot.color.idFrameColor;
    await f.workflow.saveAddedPiece(40, { piece, measurementId: item.measurementId }, admin);
    assert.equal(f.state.items[0].proposedPieceInput.idFC, 9);
    assert.equal(f.state.items[0].calculatedSnapshot.designSnapshot.color.idFrameColor, 9);
    assert.equal(f.calls.length, count + 1);
    assert.equal(piece.idFC, 1);
  });

  it('stores the calculated muntin when new measurements produce a proposal', async () => {
    const f = fixture();
    const originalInput = f.engine.pieceInputFromMeasurement.bind(f.engine);
    f.engine.pieceInputFromMeasurement = (...args: any[]) => ({ ...originalInput(...args), muntin: { idPattern: 1, idType: null, panels: [] } });
    const calculate = f.calculator.calculatePieceMetrics.bind(f.calculator);
    f.calculator.calculatePieceMetrics = async (...args) => ({ ...await calculate(...args), muntin: null });
    await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin);
    assert.equal(f.state.items[0].proposedPieceInput.muntin, null);
    assert.equal(f.state.pieces[0].pieceMuntin, null);
  });

  it('clears an obsolete grid before reusing an unchanged draft addition price', async () => {
    const f = fixture();
    const muntin = { idPattern: 1, idType: null, panels: [] };
    await f.workflow.saveAddedPiece(40, { piece: newPiece({ muntin }) }, admin);
    const item = f.state.items[0];
    const findProduct = f.db.product.findUnique;
    f.db.product.findUnique = async (args: any) => ({ ...await findProduct(args), allowMuntin: false });
    await f.workflow.saveAddedPiece(40, { piece: newPiece({ muntin }), measurementId: item.measurementId }, admin);
    assert.equal(f.state.items[0].proposedPieceInput.muntin, null);
    assert.equal(f.calls.at(-1).input.muntin, null);
  });

  it('adds a piece to an already saved dimension revision without closing it', async () => {
    const f = fixture(); const before = copy([f.state.pieces, f.state.payments, f.state.estimate.dealerEarningsPlanSnapshot]);
    await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin);
    const revisionId = f.state.revisions[0].id; const change = copy(f.state.items[0]);
    await add(f);
    assert.equal(f.state.revisions.length, 1); assert.equal(f.state.revisions[0].id, revisionId);
    assert.deepEqual(copy(f.state.items.find((row: any) => row.id === change.id)), change);
    assert.deepEqual(f.state.items.map((row: any) => row.action), ['UPDATE', 'ADD']);
    assert.deepEqual(copy([f.state.pieces, f.state.payments, f.state.estimate.dealerEarningsPlanSnapshot]), before);
  });
  it('adds first and then changes original dimensions in the same revision', async () => {
    const f = fixture(); await add(f); const id = f.state.revisions[0].id;
    await f.workflow.updateMeasurement(40, 20, { widthIn: 44 }, admin);
    assert.equal(f.state.revisions.length, 1); assert.equal(f.state.revisions[0].id, id);
    assert.equal(f.state.items.filter((row: any) => row.action === 'ADD').length, 1);
    assert.equal(f.state.items.find((row: any) => row.originalPieceId === 10).action, 'UPDATE');
  });
  it('previews without creating a revision, piece, measurement or payment', async () => {
    const f = fixture(); const before = copy(f.state);
    const result = await f.workflow.calculateAddedPiece(40, { piece: newPiece() }, admin);
    assert.equal(String(result.price), '225'); assert.deepEqual(copy(f.state), before);
  });
  it('creates one pending measurement per added unit and counts each only once', async () => {
    const f = fixture(); await add(f, 3);
    assert.equal(f.state.pieces.length, 1); assert.equal(f.state.items.length, 3);
    assert.equal(f.state.measurements.filter((row: any) => row.pieceId == null && row.status === 'PENDING').length, 3);
    assert(f.state.items.every((row: any) => row.proposedPieceInput.qty === 1));
    assert.equal(f.state.revisions[0].revisedTotals.units, 4);
    assert.equal(f.state.revisions[0].revisedTotals.priceT, '975.00');
    assert.equal(f.state.revisions[0].revisedTotals.taxAmount, '68.25');
  });
  it('preserves original installation and requested service lines when adding units', async () => {
    const f = fixture(); const lines = copy(f.state.lines); await add(f, 2);
    assert.deepEqual(f.state.lines.filter((row: any) => [60, 61].includes(row.id)), lines);
    assert.equal(f.state.lines.length, 4); assert.equal(f.state.quotes[0].total, '385.00');
  });
  it('confirms a proposed unit without creating material or repricing it', async () => {
    const f = fixture(); await add(f); const item = f.state.items[0]; const price = item.calculatedSnapshot.price;
    f.state.factor = 9; const calls = f.calls.length;
    await f.workflow.updateMeasurement(40, item.measurementId, { label: 'NEW' }, admin);
    assert.equal(f.state.items[0].calculatedSnapshot.price, price); assert.equal(f.calls.length, calls);
    assert.equal(f.state.measurements.find((row: any) => row.id === item.measurementId).status, 'COMPLETED');
    assert.equal(f.state.pieces.length, 1);
  });
  it('reopens only the changed added unit for measurement', async () => {
    const f = fixture(); await add(f, 2); await confirmAll(f); const item = f.state.items[0];
    await f.workflow.saveAddedPiece(40, { piece: newPiece({ width: '32' }), measurementId: item.measurementId, quoteId: 50 }, admin);
    assert.equal(f.state.measurements.find((row: any) => row.id === item.measurementId).status, 'PENDING');
    assert.equal(f.state.measurements.find((row: any) => row.id === 20).status, 'COMPLETED');
    assert.equal(f.state.measurements.filter((row: any) => row.status === 'PENDING').length, 1);
  });
  it('does not clear a confirmed measurement when only color changes', async () => {
    const f = fixture(); await add(f); await confirmAll(f); const item = f.state.items[0];
    await f.workflow.saveAddedPiece(40, { piece: newPiece({ idFC: 2 }), measurementId: item.measurementId }, admin);
    assert.equal(f.state.measurements.find((row: any) => row.id === item.measurementId).status, 'COMPLETED');
  });
  it('removes a proposed addition without deleting original material or changes', async () => {
    const f = fixture(); await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin); await add(f);
    const added = f.state.items.find((row: any) => row.action === 'ADD');
    await f.workflow.removeAddedPiece(40, added.measurementId, admin);
    assert.equal(f.state.items.length, 1); assert.equal(f.state.items[0].action, 'UPDATE');
    assert.equal(f.state.pieces.length, 1); assert.equal(f.state.revisions[0].revisedTotals.units, 1);
  });
  it('requires all added units to be measured before submitting the combined quote', async () => {
    const f = fixture(); await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin); await add(f);
    await assert.rejects(() => f.workflow.submitQuote(40, {}, admin), /field measurement|completed remeasurement/);
    assert.equal(f.state.revisions[0].status, 'DRAFT');
  });
  it('submits dimension changes and additions together for the existing approval stages', async () => {
    const f = fixture(); await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin); await add(f, 2); await confirmAll(f);
    await f.workflow.submitQuote(40, {}, admin);
    assert.equal(f.state.revisions[0].status, 'PENDING_ADMIN_APPROVAL');
    assert.equal(f.state.items.length, 3); assert.equal(f.state.quotes[0].status, 'PENDING_ADMIN_APPROVAL');
    assert.equal(f.state.pieces.length, 1);
    await decideCurrent(f, admin, 'APPROVED');
    assert.equal(f.state.revisions[0].status, 'PENDING_CUSTOMER_APPROVAL');
  });
  it('applies the combined approved revision once, grouping identical added units', async () => {
    const f = fixture(); const paid = copy(f.state.payments), earnings = copy(f.state.estimate.dealerEarningsPlanSnapshot);
    await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin); await add(f, 2); await confirmAll(f);
    await f.workflow.submitQuote(40, {}, admin); await decideCurrent(f, admin, 'APPROVED');
    const id = f.state.revisions[0].id; const calls = f.calls.length;
    await f.engine.applyEstimateRevision(id, 7, f.db);
    assert.equal(f.calls.length, calls); assert.equal(f.state.estimate.id, 35);
    assert.equal(f.state.pieces.length, 2); assert.equal(f.state.pieces[0].id, 10); assert.equal(String(f.state.pieces[0].width), '42');
    assert.equal(f.state.pieces.find((row: any) => row.mark === 'NEW').qty, 2);
    assert.equal(f.state.estimate.units, 3); assert.equal(String(f.state.estimate.priceT), '765');
    assert.deepEqual(f.state.payments, paid); assert.deepEqual(f.state.estimate.dealerEarningsPlanSnapshot, earnings);
    assert(f.state.measurements.every((row: any) => row.pieceId != null));
    await assert.rejects(() => f.engine.applyEstimateRevision(id, 7, f.db), /not awaiting/);
    assert.equal(f.state.pieces.length, 2);
  });

  it('captures added-piece energy at measurement and applies it unchanged after the catalog changes', async () => {
    const f = fixture();
    f.db.energyRating.findMany.mockResolvedValue([{
      id: 19, idConfig: null, appliesToAllConfigs: true, units: 'U_FACTOR_IP',
      uFactor: d('1.062'), shgc: d('0.278'), vlt: d('0.501'),
      sourceFile: 'manufacturer.xlsx', sourceSheet: 'NFRC PLAN', sourceRow: 93,
      sourceVersion: '0.9', sourceGlassId: 'GL-2', composition: 'Clear + PVB + Clear',
    }]);
    await add(f, 2);
    const captured = copy(f.state.items[0].calculatedSnapshot.energy);
    expect(captured).toMatchObject({ energyRatingId: 19, energySnapshot: {
      status: 'AVAILABLE', uFactor: '1.062', shgc: '0.278', vlt: '0.501',
    } });
    await confirmAll(f);
    await f.workflow.submitQuote(40, {}, admin);
    await decideCurrent(f, admin, 'APPROVED');
    f.db.energyRating.findMany.mockClear();
    f.db.energyRating.findMany.mockRejectedValue(new Error('Current catalog must not be consulted at approval'));
    await f.engine.applyEstimateRevision(f.state.revisions[0].id, 7, f.db);
    const added = f.state.pieces.find((piece: any) => piece.mark === 'NEW');
    expect(added.qty).toBe(2);
    expect(added.energyRatingId).toBe(captured.energyRatingId);
    expect(added.energySnapshot).toEqual(captured.energySnapshot);
    expect(f.db.energyRating.findMany).not.toHaveBeenCalled();
  });
  it('keeps differently measured added units separate at application', async () => {
    const f = fixture(); await add(f, 2); const item = f.state.items[0];
    await f.workflow.updateMeasurement(40, item.measurementId, { widthIn: 32 }, admin); await confirmAll(f);
    await f.workflow.submitQuote(40, {}, admin); await decideCurrent(f, admin, 'APPROVED');
    await f.engine.applyEstimateRevision(f.state.revisions[0].id, 7, f.db);
    assert.equal(f.state.pieces.length, 3); assert.deepEqual(f.state.pieces.map((row: any) => row.qty), [1, 1, 1]);
  });
  it('rejects editing after submission and preserves the submitted snapshot', async () => {
    const f = fixture(); await add(f); await confirmAll(f); await f.workflow.submitQuote(40, {}, admin);
    const before = copy(f.state);
    await assert.rejects(() => add(f), /submitted/);
    await assert.rejects(() => f.workflow.removeAddedPiece(40, f.state.items[0].measurementId, admin), /submitted/);
    await assert.rejects(() => f.workflow.updateMeasurement(40, 20, { widthIn: 48 }, admin), /submitted/);
    assert.deepEqual(copy(f.state), before);
  });
  it('retains rejected additions and measurement changes in the next editable revision', async () => {
    const f = fixture(); await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin); await add(f); await confirmAll(f);
    await f.workflow.submitQuote(40, {}, admin); await decideCurrent(f, admin, 'REJECTED');
    const old = copy(f.state.items); await add(f);
    const latest = f.state.revisions[f.state.revisions.length - 1];
    assert.equal(f.state.revisions[0].status, 'REJECTED'); assert.equal(latest.status, 'DRAFT');
    assert.equal(f.state.items.filter((row: any) => row.revisionId === latest.id).length, 3);
    assert.deepEqual(copy(f.state.items.filter((row: any) => row.revisionId !== latest.id)), old);
  });
  it('retains historical references when withdrawing an addition after rejection', async () => {
    const f = fixture(); await add(f); await confirmAll(f); await f.workflow.submitQuote(40, {}, admin);
    await decideCurrent(f, admin, 'REJECTED');
    const removedId = f.state.items[0].measurementId; const originalRevisionId = f.state.revisions[0].id;
    await f.workflow.removeAddedPiece(40, removedId, admin);
    const visible = await f.workflow.findJob(40, admin);
    assert(!visible.measurements.some((row: any) => row.id === removedId));
    assert(f.state.measurements.some((row: any) => row.id === removedId));
    assert(f.state.items.some((row: any) => row.revisionId === originalRevisionId && row.measurementId === removedId));
  });
  for (const role of ['client', 'dealer', 'technician'] as const) it(`does not grant native remeasurement editing to ${role}`, async () => {
    const f = fixture(); await assert.rejects(() => add(f, 1, { id: 7, role: { name: role } }), /Only company staff/);
    assert.equal(f.state.items.length, 0);
  });
  it('keeps operator ownership restrictions', async () => {
    const f = fixture(); await assert.rejects(() => add(f, 1, { id: 8, role: { name: 'operator' } }), /not found/);
    await add(f, 1, { id: 7, role: { name: 'operator' } }); assert.equal(f.state.items.length, 1);
  });
  it('does not bypass the paid deposit or accepted visit', async () => {
    const f = fixture(); f.state.payments[0].status = 'PENDING'; await assert.rejects(() => add(f), /deposit must be paid/);
    f.state.payments[0].status = 'PAID'; f.state.appointments[0].status = 'PROPOSED';
    await assert.rejects(() => add(f), /accept the remeasurement schedule/);
  });
  it('keeps order changes on the existing order revision flow', async () => {
    const f = fixture();
    f.state.estimate.order = { id: 9, fulfillmentMethod: 'UNDECIDED', deliveries: [] };
    await assert.rejects(() => add(f), /Revise order/);
  });
  it('does not edit an original or foreign unit through the addition endpoint', async () => {
    const f = fixture(); await add(f);
    for (const measurementId of [20, 999]) await assert.rejects(() => f.workflow.saveAddedPiece(40,
      { measurementId, piece: newPiece() }, admin), /pending added piece/);
    assert.equal(f.state.pieces[0].mark, 'ORIGINAL');
  });
  it('rejects stale quote IDs and invalid added quantities', async () => {
    const f = fixture(); await assert.rejects(() => f.workflow.saveAddedPiece(40, { quoteId: 999, piece: newPiece() }, admin), /changed/);
    for (const qty of [0, -1, 201, 1.5]) await assert.rejects(() => add(f, qty), /Quantity/);
    assert.equal(f.state.revisions.length, 0);
  });
  it('uses client pricing and ignores supplied price fields', async () => {
    const f = fixture(); f.state.estimate.user.role.name = 'client';
    const input = { ...newPiece(), price: '1', customerPrice: '1' } as any;
    await f.workflow.saveAddedPiece(40, { piece: input }, admin);
    const item = f.state.items[0]; assert.equal(item.proposedPieceInput.dealerMarkup, 0);
    assert.equal(item.proposedPieceInput.price, undefined); assert.equal(item.calculatedSnapshot.price, '225.00');
    assert.equal(item.calculatedSnapshot.customerPrice, '225.00');
  });
  it('retains the quotation if automatic installation calculation fails', async () => {
    const f = fixture(); await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin);
    const before = copy(f.state); f.engine.rebuildAutomaticLines = async () => { throw new Error('Mapping unavailable'); };
    await assert.rejects(() => add(f), /Mapping unavailable/); assert.deepEqual(copy(f.state), before);
  });
  it('routes admin back to the existing installation revision without exposing it to a foreign operator', async () => {
    const f = fixture(); await add(f);
    f.db.estimate.findUnique = async () => ({ ...f.estimate(), installationJob: f.job() });
    const service = new MaterialRevisionsService(f.db, f.calculator, f.workflow, {} as never, f.notifications);
    const view = await service.get(35, admin);
    assert.equal(view.installationRevisionId, 40); assert.equal(view.canBegin, false);
    const other = await service.get(35, { id: 8, role: { name: 'operator' } });
    assert.equal(other.installationRevisionId, null); assert.equal(other.installationId, null);
  });
  it('keeps the existing customer approval path and payment records for a combined revision', async () => {
    const f = fixture(); const payments = copy(f.state.payments);
    await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin); await add(f); await confirmAll(f);
    await f.workflow.submitQuote(40, {}, admin);
    await decideCurrent(f, admin, 'APPROVED');
    const { reviewToken } = await openReview(f, owner);
    await assert.rejects(() => f.workflow.customerDecision(40, { decision: 'APPROVED', reviewToken }, admin), /Only the estimate owner/);
    await respond(f, owner, 'APPROVED', reviewToken);
    assert.equal(f.state.pieces.length, 2); assert.equal(f.state.revisions[0].status, 'APPROVED');
    assert.equal(f.state.quotes[0].status, 'APPROVED'); assert.deepEqual(f.state.payments, payments);
    assert.equal(f.state.approvals.filter((approval: any) => approval.stage === 'CUSTOMER').length, 1);
    await expectConflict(f, () => respond(f, owner, 'APPROVED', reviewToken));
    assert.equal(f.state.pieces.length, 2);
  });
  it('rejects the combined proposal without modifying the original pieces or deposit', async () => {
    const f = fixture(); const original = copy(f.state.pieces), payments = copy(f.state.payments);
    await add(f); await confirmAll(f); await f.workflow.submitQuote(40, {}, admin);
    await decideCurrent(f, admin, 'APPROVED');
    await decideCurrent(f, owner, 'REJECTED');
    assert.equal(f.state.revisions[0].status, 'REJECTED'); assert.deepEqual(f.state.pieces, original);
    assert.deepEqual(f.state.payments, payments); await add(f);
    assert.equal(f.state.items.filter((item: any) => item.revisionId === f.state.revisions[1].id && item.action === 'ADD').length, 2);
  });
  it('includes linear material in the same revision with a pending length measurement', async () => {
    const f = fixture();
    await f.workflow.saveAddedPiece(40, { piece: newPiece({ idProd: 2, height: null, width: '96' }) }, admin);
    const item = f.state.items[0], measurement = f.state.measurements.find((m: any) => m.id === item.measurementId);
    assert.equal(String(measurement.lengthIn), '96'); assert.equal(measurement.status, 'PENDING');
    await f.workflow.updateMeasurement(40, measurement.id, { lengthIn: 100 }, admin);
    assert.equal(f.state.items[0].proposedPieceInput.width, '100');
    assert.equal(f.state.items[0].action, 'ADD'); assert.equal(f.state.pieces.length, 1);
  });
  it('clears dimension fields that no longer belong to an added configuration', async () => {
    const f = fixture();
    await f.workflow.saveAddedPiece(40, { piece: newPiece({ heightLeft: '50', heightRight: '60' }) }, admin);
    const item = f.state.items[0]; await confirmAll(f);
    await f.workflow.saveAddedPiece(40, { piece: newPiece({ idConf: 2 }), measurementId: item.measurementId }, admin);
    const measurement = f.state.measurements.find((m: any) => m.id === item.measurementId);
    assert.equal(measurement.heightLeftIn, null); assert.equal(measurement.heightRightIn, null);
    assert.equal(measurement.status, 'PENDING'); assert.equal(measurement.measuredAt, null);
  });
  it('retains the separate owner addition eligibility before remeasurement starts', async () => {
    const f = fixture(); f.db.estimate.findUnique = async () => ({ ...f.estimate(), installationJob: f.job() });
    const service = new MaterialRevisionsService(f.db, f.calculator, f.workflow, {} as never, f.notifications);
    const before = await service.get(35, { id: 7, role: { name: 'dealer' } });
    assert.equal(before.canBegin, true); assert.equal(before.installationRevisionId, null);
    await f.workflow.updateMeasurement(40, 20, { widthIn: 42 }, admin);
    const after = await service.get(35, { id: 7, role: { name: 'dealer' } });
    assert.equal(after.canBegin, false); assert.equal(after.installationRevisionId, null);
  });

});
