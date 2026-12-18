import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import Decimal from 'decimal.js';
import { assertBeforeFactory, assertMaterialReadyForFactory, assertNoOpenMaterialCheckout, assertNoPendingMaterialRevision, isBeforeFactory, ownerCanAddBeforeRemeasurement } from './material-revision-policy';
import { materialRevisionBaseHash, preserveAgreedPiecePrices, projectMaterialRevision, revisionProjectSummary } from './material-revision-snapshot';
import { legacyMaterialRevisionPlan } from './material-revision-payments';
import { allocateSchedule, paymentsForSchedule } from '@/payment-plans/payment-plan';
import { buildPaymentSchedule, installmentContext, synchronizeScheduleChanges } from '@/payment-plans/payment-schedule';
import { MaterialRevisionsService } from './material-revisions.service';
import { agreementMatches, invalidateChangedAgreements, loadAgreementContent } from '@/contracts/agreement-content';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { buildEnergyPersistence } from '@/energy-ratings/energy-rating-lookup';
import { resolvePieceDesign } from '@/pieces/piece-design';

const admin: AuthUser = { id: 1, role: { name: 'admin' } };
const dealer: AuthUser = { id: 7, role: { name: 'dealer' } };
const d = (value: Decimal.Value) => new Decimal(value);
function estimate(): any {
  return {
    id: 35, number: '190944', idUser: 7, name: 'Revision test', status: { name: 'Ordered' },
    user: { id: 7, role: { name: 'dealer' }, dealerMode: 'INTERNAL' }, dealerModeSnapshot: 'INTERNAL',
    ownerMarkupSnapshot: '0.25', dealerEarningsPlanSnapshot: { percent: '50', type: 'REAL_PROFIT' },
    pieces: [{ id: 1, idEst: 35, mark: 'D1', qty: 1, idActiveOption: 1, idFC: 1, width: '95.5', height: '79.875',
      rate: '2377.39', price: '2377.39', customerPrice: '2971.74', dealerMarkup: '0.25', factoryUnits: [] }],
    units: 1, rateT: '2377.39', priceT: '2377.39', netProfit: '0.00', taxRate: '0', taxAmount: '0', totalPayable: '2377.39',
    customerPriceT: '2971.74', customerTaxRate: '0.07', customerTaxAmount: '208.02', customerTotalPayable: '3179.76',
    manualDiscount: { scope: 'MATERIAL', type: 'AMOUNT', value: '168', materialDiscountBasis: 'BEFORE_TAX', materialNetDiscount: '168', lockedAt: '2026-09-25' },
    order: { id: 11, idEst: 35, number: 'O11', status: { name: 'Pending' }, poNumber: null, rateReal: null },
    installationJob: null, customerCharges: [], paymentPlanSnapshot: null,
    payments: [{ id: 22, type: 'MATERIAL', sequence: 1, status: 'PAID', baseAmount: '1500.00' }],
  };
}
function beforeMeasurement(): any {
  const e = estimate(); e.order = null; e.status.name = 'Active';
  e.installationJob = { id: 40, status: 'MEASUREMENT_SCHEDULED', dealerMeasurementsAcceptedAt: null,
    measurements: [{ id: 5, status: 'PENDING', measuredAt: null }], quotes: [{ status: 'DRAFT', total: '500', lines: [] }], permit: null };
  e.payments = [{ id: 3, installationJobId: 40, type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250.00' }];
  return e;
}
function pricing(price = 800, customerPrice = 1000, rate = 600): any {
  return { qty: 1, rate: d(rate), price: d(price), customerPrice: d(customerPrice), regularPrice: d(price), regularCustomerPrice: d(customerPrice), dealerMarkupDecimal: d('.25') };
}
function serviceFixture(e = beforeMeasurement()) {
  const rows: any[] = []; let signed = false;
  const db: any = {
    estimate: { findUnique: async () => e },
    materialRevision: { findFirst: async ({ where }: any) => rows.find(r => r.estimateId === where.estimateId && (where.id == null || where.id === r.id) && (where.activeSlot == null || where.activeSlot === r.activeSlot)) ?? null,
      findMany: async () => [...rows].sort((a, b) => b.version - a.version),
      create: async ({ data }: any) => { const row = { id: rows.length + 1, ...data, status: 'DRAFT', createdAt: new Date(), updatedAt: new Date() }; rows.push(row); return row; },
      update: async ({ where, data }: any) => { const row = rows.find(r => r.id === where.id); Object.assign(row, data); row.updatedAt = new Date(); return row; } },
    estimateRevision: { findMany: async () => [] },
    estimateAgreement: { findFirst: async () => signed ? { id: 'signed-original', signedAt: new Date() } : null, findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    eventLog: { create: async () => ({}) },
    $queryRaw: async () => [{ id: e.id }],
  };
  db.$transaction = async (work: (tx: any) => any) => work(db);
  const adapter: any = { materialRevisionPieceInput: (piece: any) => ({ ...piece, dealerMarkup: Number(piece.dealerMarkup) * 100 }), materialRevisionPricing: async (p: any) => p };
  const calculator: any = { createCalculationCache: () => ({}), calculatePieceMetrics: async (input: any) => ({ ...input, ...pricing(), dealerMarkup: input.dealerMarkup }) };
  const notifications: any = { createAndSend: async () => null, createAndSendToRoles: async () => null };
  const service = new MaterialRevisionsService(db, calculator, adapter, { eligible: async () => [] } as never, notifications);
  return { service, db, rows, e, setSigned: (value: boolean) => { signed = value; } };
}

describe('Material revisions require a protected estimate', () => {
  it('compares only visible fields for current and historical revisions without changing stored terms', async () => {
    const f = serviceFixture(estimate());
    const originalSummary = {
      material: '100.60', installation: '400.21', servicesAndFees: '19.99',
      projectTotal: '520.80', customerProjectTotal: '811.49', paid: '250.00',
      balance: '270.80', approvedCredit: '0.00',
    };
    const revisedSummary = {
      ...originalSummary, material: '100.61', servicesAndFees: '0.00',
      projectTotal: '500.82', customerProjectTotal: '810.00', balance: '250.82',
    };
    const saved = { version: 2, id: 2, items: [], activeSlot: 1, status: 'DRAFT', originalSummary, revisedSummary };
    f.rows.push(saved, { ...saved, id: 1, version: 1, activeSlot: null, status: 'APPLIED' });
    const before = JSON.stringify(f.rows);
    const { current, history } = await f.service.get(35, admin);
    expect(current!.differences).toEqual({
      material: '0.01', installation: '0.00', servicesAndFees: '-19.99', projectTotal: '-19.98',
      customerProjectTotal: '-1.49', paid: '0.00', approvedCredit: '0.00', balance: '-19.98',
    });
    expect(history[0].differences).toEqual(current!.differences);
    f.e.dealerNetworkSnapshot = {
      version: 1, billingAccountId: 3, billingIndex: 0,
      nodes: [{ id: 3, mode: 'EXTERNAL' }, { id: dealer.id, mode: 'EXTERNAL' }],
    };
    const limited = await f.service.get(35, dealer);
    expect(limited.current!.differences).toEqual({ customerProjectTotal: '-1.49' });
    expect(limited.history[0].differences).toEqual({ customerProjectTotal: '-1.49' });
    expect(JSON.stringify(f.rows)).toBe(before);
    f.e.dealerNetworkSnapshot = null;
    f.e.user.role.name = 'client';
    const direct = await f.service.get(35, { id: dealer.id, role: { name: 'client' } });
    expect(direct.current!.differences).not.toHaveProperty('customerProjectTotal');
    expect(direct.current!.differences?.projectTotal).toBe('-19.98');
    f.rows[0].revisedSummary = null;
    expect((await f.service.get(35, admin)).current!.differences).toBeNull();
  });

  it('preserves a saved draft design frame and resolves a legacy draft link on recalculation', async () => {
    const f = serviceFixture();
    await f.service.begin(35, { reason: 'Add a garage door' }, admin);
    const input = { mark: 'Garage', qty: 1, idProd: 2, idBrand: 3, idSyst: 10, idFC: 7, idDesign: 11, idDesignColor: 12, frameColorBeforeDesignId: 2 };
    const snapshot: any = { version: 1, systemId: 10,
      design: { id: 11, name: 'Solid', imageUrl: null },
      color: { id: 12, name: 'Oak', hexCode: '#995522', idFrameColor: 7 } };
    f.rows[0].items = [{ key: 'garage', action: 'ADD', originalPieceId: null, input, pricing: { designSnapshot: snapshot } }];
    f.db.systemFrameColor = { findUnique: async () => ({ frameColor: { isActive: true } }) };
    f.db.designColor = { findUnique: async () => ({ idFrameColor: 19 }) };
    f.db.frameColor = { findUnique: async () => ({ id: 2 }) };
    const service = f.service as any;
    service.calculator.calculatePieceMetrics = async (piece: any) => ({ ...piece, ...pricing(), ...await resolvePieceDesign(f.db, piece) });
    const calculate = () => service.calculate(f.db, f.e, f.rows[0], { itemKey: 'garage', piece: { ...input, idFC: 99 } }, admin);
    assert.equal((await calculate()).input.idFC, 7);
    delete snapshot.color.idFrameColor;
    const migrated = await calculate();
    assert.equal(migrated.input.idFC, 19);
    assert.equal(migrated.input.frameColorBeforeDesignId, 2);
    assert.equal(migrated.calculated.designSnapshot.color.idFrameColor, 19);
    assert.equal(input.idFC, 7);
  });

  function editableEstimate() {
    const e = estimate();
    Object.assign(e, {
      status: { name: 'Active' }, order: null, payments: [], installationJob: null,
      manualDiscount: null, promotionLockedAt: null,
    });
    return e;
  }

  const operator: AuthUser = { id: 8, role: { name: 'operator' } };

  for (const actor of [admin, operator]) {
    it.each([false, true])(
      `directs ${actor.role.name} to normal editing without creating a revision (signed agreement: %s)`,
      async signed => {
        const f = serviceFixture(editableEstimate());
        f.setSigned(signed);
        const before = JSON.stringify(f.e);
        const view = await f.service.get(35, actor);
        assert.equal(view.canBegin, false);
        assert.equal(view.canReviseExisting, false);
        assert.match(view.unavailableReason ?? '', /edit/i);
        await assert.rejects(() => f.service.begin(35, { reason: 'Change a window' }, actor), /edit/i);
        assert.equal(f.rows.length, 0);
        assert.equal(JSON.stringify(f.e), before);
      },
    );
  }

  it.each(['CANCELED', 'EXPIRED', 'FAILED'])('distinguishes unpaid and partially paid installments after a %s attempt', async status => {
    const f = serviceFixture(editableEstimate());
    const payment = { type: 'INSTALLMENT', sequence: 1, status, stripeSessionId: null, paidAt: null,
      originalBaseAmount: '500.00', baseAmount: '400.00', netPaidBaseAmount: null as string | null };
    f.e.payments = [payment];
    const change = { reason: 'Correct window dimensions' };
    assert.equal((await f.service.get(35, admin)).canBegin, false);
    await assert.rejects(() => f.service.begin(35, change, admin), /edit/i);

    payment.netPaidBaseAmount = '100.00';
    f.setSigned(true);
    assert.equal((await f.service.get(35, dealer)).canBegin, false);
    await assert.rejects(() => f.service.begin(35, change, dealer), /only after the deposit/i);
    const view = await f.service.get(35, admin);
    assert.equal(view.canBegin, true);
    assert.equal(view.canReviseExisting, true);
    const begun = await f.service.begin(35, change, admin);
    assert.equal(begun.current?.requiresSignature, true);
    expect(begun.current?.original).toMatchObject({ paid: '100.00' });
    assert.equal(begun.current?.canEdit, true);
  });

  it.each([
    { status: 'PENDING', stripeSessionId: 'cs_open', reason: /checkout/ },
    { status: 'CANCELED', refundReviewPending: true, reason: /refund review/ },
  ])('blocks both the action and the request while a payment needs attention ($status)', async ({ reason, ...payment }) => {
    const f = serviceFixture(editableEstimate());
    f.e.payments = [{ type: 'INSTALLMENT', sequence: 1, netPaidBaseAmount: '100', ...payment }];
    const view = await f.service.get(35, admin);
    assert.equal(view.canBegin, false);
    assert.match(view.unavailableReason ?? '', reason);
    await assert.rejects(() => f.service.begin(35, { reason: 'Correct window dimensions' }, admin), reason);
    assert.equal(f.rows.length, 0);
  });

  it.each(['CANCELED', 'DEPOSIT_PAYMENT_PENDING', 'MATERIAL_PAYMENT_PENDING', 'PERMIT_PAYMENT_PENDING'])(
    'keeps normal editing for the unpaid %s installation case',
    async status => {
      const e = editableEstimate();
      e.installationJob = { ...beforeMeasurement().installationJob, status };
      if (['MATERIAL_PAYMENT_PENDING', 'PERMIT_PAYMENT_PENDING'].includes(status)) {
        e.installationJob.dealerMeasurementsAcceptedAt = new Date('2026-10-01T12:00:00Z');
        e.installationJob.quotes = [{ status: 'APPROVED', approvalReason: 'DEALER_MEASUREMENTS', submittedAt: null, total: '500', lines: [] }];
      }
      const f = serviceFixture(e);
      const view = await f.service.get(35, admin);
      assert.equal(view.canBegin, false);
      assert.equal(view.canReviseExisting, false);
      assert.match(view.unavailableReason ?? '', /edit/i);
      await assert.rejects(() => f.service.begin(35, { reason: 'Change a window' }, admin), /edit/i);
      assert.equal(f.rows.length, 0);
    },
  );

  for (const [label, protect] of [
    ['paid material', (e: any) => { e.payments = [{ id: 22, type: 'MATERIAL', status: 'PAID', baseAmount: '100' }]; }],
    ['paid installment', (e: any) => { e.payments = [{ id: 22, type: 'INSTALLMENT', sequence: 1, status: 'PAID', baseAmount: '100' }]; }],
    ['receipt after a canceled attempt', (e: any) => { e.payments = [{ type: 'INSTALLMENT', status: 'CANCELED', _count: { receipts: 1 } }]; }],
    ['refunded material payment', (e: any) => { e.payments = [{ id: 22, type: 'MATERIAL', status: 'REFUNDED', baseAmount: '100', refundedAmount: '100' }]; }],
    ['reopened installment with payment history', (e: any) => { e.payments = [{ id: 22, type: 'INSTALLMENT', sequence: 1, status: 'PENDING', paidAt: new Date('2026-10-01T12:00:00Z'), baseAmount: '100' }]; }],
    ['paid promotion', (e: any) => { e.promotionLockedAt = new Date('2026-10-01T12:00:00Z'); }],
    ['paid discount', (e: any) => { e.manualDiscount = estimate().manualDiscount; }],
    ['paid installation deposit', (e: any) => {
      e.installationJob = { ...beforeMeasurement().installationJob, status: 'DEPOSIT_PAYMENT_PENDING' };
      e.payments = beforeMeasurement().payments;
    }],
    ['installation measurement', (e: any) => { e.installationJob = beforeMeasurement().installationJob; }],
    ['pending order review', (e: any) => { e.status.name = 'Pending order review'; }],
    ['pending order', (e: any) => { e.status.name = 'Ordered'; e.order = estimate().order; }],
  ] as const) {
    it(`preserves the revision route for ${label}`, async () => {
      const e = editableEstimate();
      protect(e);
      const f = serviceFixture(e);
      const view = await f.service.get(35, admin);
      assert.equal(view.canBegin, true);
      assert.equal(view.canReviseExisting, true);
      const begun = await f.service.begin(35, { reason: 'Update protected material', factoryNotSentConfirmed: true }, admin);
      assert.equal(begun.current?.status, 'DRAFT');
      assert.equal(f.rows.length, 1);
      assert.equal(f.rows[0].activeSlot, 1);
    });
  }

  it('keeps an existing draft readable, editable and cancelable when the original estimate is otherwise editable', async () => {
    const f = serviceFixture(editableEstimate());
    const before = JSON.stringify(f.e);
    f.rows.push({
      id: 1, estimateId: 35, version: 1, status: 'DRAFT', activeSlot: 1,
      reason: 'Existing draft', createdById: admin.id, requiresSignature: false,
      createdAt: new Date('2026-10-01T12:00:00Z'), updatedAt: new Date('2026-10-01T12:00:00Z'),
      baseHash: materialRevisionBaseHash(f.e), originalSummary: null, revisedSummary: null,
      items: [{ key: 'added-window', action: 'ADD', originalPieceId: null, label: 'Added window',
        input: { qty: 1 }, pricing: { price: '100', customerPrice: '125' }, changeDescription: [] }],
    });
    const view = await f.service.get(35, admin);
    assert.equal(view.canBegin, false);
    assert.equal(view.canReviseExisting, true);
    assert.equal(view.current?.canEdit, true);
    assert.equal(view.current?.canCancel, true);
    jest.spyOn(f.service as any, 'buildProposal').mockResolvedValue({ proposal: { pieces: [] }, summary: null });
    const edited = await f.service.removeItem(35, 1, 'added-window', admin);
    assert.equal(edited.current?.items.length, 0);
    const canceled = await f.service.decide(35, 1, { decision: 'CANCEL' }, admin);
    assert.equal(canceled.current, null);
    assert.equal(canceled.canBegin, false);
    assert.equal(canceled.canReviseExisting, false);
    assert.equal(canceled.history[0].status, 'CANCELED');
    assert.equal(JSON.stringify(f.e), before);
  });

  it('retains completed history without offering a new revision on an editable estimate', async () => {
    const f = serviceFixture(editableEstimate());
    f.rows.push({ id: 1, estimateId: 35, version: 1, status: 'APPLIED', activeSlot: null,
      createdById: admin.id, items: [], originalSummary: null, revisedSummary: null });
    const view = await f.service.get(35, admin);
    assert.equal(view.canBegin, false);
    assert.equal(view.canReviseExisting, false);
    assert.equal(view.current, null);
    assert.equal(view.history.length, 1);
    assert.equal(view.history[0].status, 'APPLIED');
  });
});

describe('Material revision scope and approval', () => {
  it('previews energy for new and changed revision pieces while retaining agreed values on unchanged glass', async () => {
    const f = serviceFixture();
    const selection = { idBrand: 3, idProd: 2, idSyst: 10, idConf: 20, idCryst: 5, idTint: 1, idCoat: 2, idPrivacy: 1 };
    f.db.product = { findUnique: jest.fn(async () => ({ kind: 'GLAZED_UNIT' })) };
    f.db.energyRating = { findMany: jest.fn(async () => [{ id: 100, idConfig: null, appliesToAllConfigs: true,
      uFactor: d('1.062'), shgc: d('.278'), vlt: d('.501') }]) };
    Object.assign(f.e.pieces[0], selection, await buildEnergyPersistence(f.db, selection));
    const saved = f.e.pieces[0].energySnapshot;
    await f.service.begin(35, { reason: 'Change glass' }, admin);
    const before = JSON.stringify({ estimate: f.e, revisions: f.rows });
    f.db.energyRating.findMany.mockClear();
    f.db.energyRating.findMany.mockResolvedValue([{ id: 101, idConfig: null, appliesToAllConfigs: true,
      uFactor: d('1.02'), shgc: d('.3'), vlt: d('.6') }]);
    const unchanged = await f.service.previewPiece(35, 1, { originalPieceId: 1,
      piece: { ...f.e.pieces[0], width: '96' } }, admin);
    expect(unchanged.energySnapshot).toEqual(saved);
    expect(unchanged.price).toBe(2377.39);
    expect(f.db.energyRating.findMany).not.toHaveBeenCalled();
    const changed = await f.service.previewPiece(35, 1, { originalPieceId: 1,
      piece: { ...f.e.pieces[0], idCoat: 3 } }, admin);
    expect(changed.energySnapshot).toMatchObject({ ratingId: 101, shgc: '0.3', selection: { idCoat: 3 } });
    const added = await f.service.previewPiece(35, 1, { piece: { ...f.e.pieces[0], mark: 'W2' } }, admin);
    expect(added.energySnapshot).toMatchObject({ ratingId: 101, status: 'AVAILABLE', uFactor: '1.02' });
    expect(JSON.stringify({ estimate: f.e, revisions: f.rows })).toBe(before);
  });

  it('allows the owner to add a piece after the deposit, before measurement', () => assert.equal(ownerCanAddBeforeRemeasurement(beforeMeasurement(), 7), true));
  it('supports a client owner without enabling dealer pricing', () => { const e = beforeMeasurement(); e.user.role.name = 'client'; e.dealerModeSnapshot = null; assert.equal(ownerCanAddBeforeRemeasurement(e, 7), true); });
  it('rejects a different owner', () => assert.equal(ownerCanAddBeforeRemeasurement(beforeMeasurement(), 8), false));
  it('does not treat pending checkout as a paid deposit', () => { const e = beforeMeasurement(); e.payments[0].status = 'PENDING'; assert.equal(ownerCanAddBeforeRemeasurement(e, 7), false); });
  it('does not require the hardcoded $250 when a lower deposit was fully paid', () => { const e = beforeMeasurement(); e.payments[0].baseAmount = '100'; assert.equal(ownerCanAddBeforeRemeasurement(e, 7), true); });
  it('blocks additions by the owner after a field measurement starts', () => { const e = beforeMeasurement(); e.installationJob.measurements[0].measuredAt = new Date(); assert.equal(ownerCanAddBeforeRemeasurement(e, 7), false); });
  it('blocks completed units even if measuredAt is absent', () => { const e = beforeMeasurement(); e.installationJob.measurements[0].status = 'COMPLETED'; assert.equal(ownerCanAddBeforeRemeasurement(e, 7), false); });
  it('keeps the owner restriction after an order exists', () => { const e = beforeMeasurement(); e.order = estimate().order; assert.equal(ownerCanAddBeforeRemeasurement(e, 7), false); });
  it('rejects a deposit from another installation', () => { const e = beforeMeasurement(); e.payments[0].installationJobId = 99; assert.equal(ownerCanAddBeforeRemeasurement(e, 7), false); });
  it('rejects refunded or under-review deposits', () => { const e = beforeMeasurement(); e.payments[0].refundReviewPending = true; assert.equal(ownerCanAddBeforeRemeasurement(e, 7), false); e.payments[0] = { ...e.payments[0], refundReviewPending: false, status: 'REFUNDED', netPaidBaseAmount: '0', refundedAmount: '250' }; assert.equal(ownerCanAddBeforeRemeasurement(e, 7), false); });
  it('does not open owner additions for waived remeasurement', () => { const e = beforeMeasurement(); e.installationJob.dealerMeasurementsAcceptedAt = new Date(); assert.equal(ownerCanAddBeforeRemeasurement(e, 7), false); });
  it('permits material-only pending orders', () => { assert.equal(isBeforeFactory(estimate()), true); assert.doesNotThrow(() => assertBeforeFactory(estimate())); });
  for (const [label, change] of [
    ['a PO', (e: any) => { e.order.poNumber = 'PO123'; }],
    ['real factory cost', (e: any) => { e.order.rateReal = '0'; }],
    ['factory units', (e: any) => { e.pieces[0].factoryUnits = [{ lineNumber: 321 }]; }],
    ['production status', (e: any) => { e.order.status.name = 'In Production'; }],
  ] as const) it(`rejects revisions once there is ${label}`, () => { const e = estimate(); change(e); assert.equal(isBeforeFactory(e), false); assert.throws(() => assertBeforeFactory(e)); });
  it('rejects an open Stripe checkout', () => assert.throws(() => assertNoOpenMaterialCheckout({ payments: [{ status: 'PENDING', stripeSessionId: 'cs_test' }] })));
  it('rejects a refund under review', () => assert.throws(() => assertNoOpenMaterialCheckout({ payments: [{ status: 'PAID', refundReviewPending: true }] })));
  it('keeps the backend ownership boundary for reads', async () => { const f = serviceFixture(); await assert.rejects(() => f.service.get(35, { id: 99, role: { name: 'client' } }), /not found/); });
  it('excludes operator links to an installation they do not own', async () => { const f = serviceFixture(); const view = await f.service.get(35, { id: 8, role: { name: 'operator' } }); assert.equal(view.installationId, null); assert.equal(view.canReviseExisting, true); assert.equal(view.canRequestSignature, false); });
  it('requires explicit not-sent confirmation for an order even without a PO', async () => { const f = serviceFixture(estimate()); await assert.rejects(() => f.service.begin(35, { reason: 'Right Active' }, admin), /Confirm/); assert.equal(f.rows.length, 0); });
  it('starts an owner addition with no signed contract and preserves the project', async () => { const f = serviceFixture(); const before = JSON.stringify(f.e); const data = await f.service.begin(35, { reason: 'Add a missing window' }, dealer); assert.equal(data.current?.status, 'DRAFT'); assert.equal(data.current?.requiresSignature, false); assert.equal(data.canReviseExisting, false); assert.equal(JSON.stringify(f.e), before); });
  it('does not let the owner replace an original piece through the new endpoint', async () => { const f = serviceFixture(); await f.service.begin(35, { reason: 'Add' }, dealer); await assert.rejects(() => f.service.previewPiece(35, 1, { originalPieceId: 1, piece: { qty: 1 } as any }, dealer), /cannot edit/); });
  it('lets staff change quantity while retaining the agreed unit price without a catalog lookup', async () => {
    const f = serviceFixture(); await f.service.begin(35, { reason: 'Change quantity' }, admin);
    (f.service as any).calculator.calculatePieceMetrics = () => { throw new Error('Quantity-only must not reprice'); };
    const result = await f.service.previewPiece(35, 1, { originalPieceId: 1, piece: { ...f.e.pieces[0], qty: 2 } }, admin);
    assert.equal(result.qty, 2); assert.equal(result.price, 2377.39); assert.equal(result.subtotal, 4754.78);
    assert.equal(f.e.pieces[0].qty, 1);
  });
  it('does not allow two simultaneous drafts', async () => { const f = serviceFixture(); await f.service.begin(35, { reason: 'Add' }, dealer); await assert.rejects(() => f.service.begin(35, { reason: 'Add again' }, dealer), /already has/); });
  it('keeps review tokens scoped to one active revision even if its replacement has the same content', async () => {
    const f = serviceFixture();
    const begin = () => f.service.begin(35, { reason: 'Add a window' }, dealer);
    const previous = (await begin()).current!;
    await f.service.decide(35, previous.id, { decision: 'CANCEL' }, dealer);
    const { current, history } = await begin();
    assert.notEqual(current!.id, previous.id);
    assert.notEqual(current!.reviewToken, previous.reviewToken);
    assert.equal(history[0].reviewToken, undefined);
  });
  it.each([false, true])('applies owner approval immediately only if no contract was signed (prior signature: %s)', async signed => {
    const f = serviceFixture();
    f.setSigned(signed);
    await f.service.begin(35, { reason: 'Add' }, dealer);
    Object.assign(f.rows[0], {
      status: 'PENDING_APPROVAL', proposal: {},
      items: [{ key: 'test', action: 'ADD', originalPieceId: null, label: 'Window', input: { qty: 1 },
        pricing: { price: '100', customerPrice: '125' }, changeDescription: [] }],
    });
    let applied = false;
    (f.service as any).apply = async () => { applied = true; };
    const { reviewToken } = (await f.service.get(35, dealer)).current!;
    await f.service.decide(35, 1, { decision: 'APPROVE', accepted: true, reviewToken }, dealer);
    assert.equal(applied, !signed);
    if (signed) assert.equal(f.rows[0].status, 'AWAITING_SIGNATURE');
  });
  it('cannot replace owner approval with an administrator approval', async () => { const f = serviceFixture(); await f.service.begin(35, { reason: 'Add' }, admin); await assert.rejects(() => f.service.decide(35, 1, { decision: 'APPROVE', accepted: true }, admin), /Only the estimate owner/); });
  it('cancels a revision without altering original material or payments', async () => { const f = serviceFixture(); await f.service.begin(35, { reason: 'Add' }, dealer); const before = JSON.stringify(f.e); await f.service.decide(35, 1, { decision: 'CANCEL' }, dealer); assert.equal(f.rows[0].status, 'CANCELED'); assert.equal(f.rows[0].activeSlot, null); assert.equal(JSON.stringify(f.e), before); });
  it('does not allow applying a revision with a missing signature', async () => { const f = serviceFixture(); await f.service.begin(35, { reason: 'Add' }, dealer); Object.assign(f.rows[0], { status: 'AWAITING_SIGNATURE' }); await assert.rejects(() => f.service.applySignedRevision(f.db, 35, 1, 'missing'), /valid signature/); });
  it('rejects stale project specifications before owner approval', async () => {
    const f = serviceFixture();
    await f.service.begin(35, { reason: 'Add' }, dealer);
    f.rows[0].status = 'PENDING_APPROVAL';
    const { reviewToken } = (await f.service.get(35, dealer)).current!;
    f.e.pieces[0].idActiveOption = 2;
    await assert.rejects(() => f.service.decide(35, 1, { decision: 'APPROVE', accepted: true, reviewToken }, dealer), /project changed/);
  });
  it('always rolls back pricing simulations, including incidental writes', async () => { const f = serviceFixture(); let commits = 0; f.db.$transaction = async (work: any) => { const backup = structuredClone(f.e); try { const result = await work(f.db); commits++; return result; } catch (error) { for (const key of Object.keys(f.e)) delete f.e[key]; Object.assign(f.e, backup); throw error; } }; const before = JSON.stringify(f.e); const result = await (f.service as any).simulation(35, async () => { f.e.priceT = '99999'; f.e.pieces.push({ id: 2 }); return { total: '123.45' }; }); assert.deepEqual(result, { total: '123.45' }); assert.equal(commits, 0); assert.equal(JSON.stringify(f.e), before); });
  it('propagates real calculation errors instead of treating them as completed previews', async () => { const f = serviceFixture(); await assert.rejects(() => (f.service as any).simulation(35, async () => { throw new Error('Dimension not allowed'); }), /Dimension not allowed/); });
});

describe('Agreed prices, payments and factory safeguards', () => {
  it('preserves all saved prices for Left Active to Right Active when current rates are equal', () => { const saved = { rate: '2377.39', price: '2377.39', customerPrice: '2971.74', regularPrice: '2377.39', regularCustomerPrice: '2971.74' }; const result = preserveAgreedPiecePrices(saved, pricing(4000, 5000, 3500), pricing(4000, 5000, 3500)); assert.equal(result.price.toFixed(2), '2377.39'); assert.equal(result.customerPrice.toFixed(2), '2971.74'); assert.equal(result.rate.toFixed(2), '2377.39'); });
  it('adds only the changed option price difference to the saved price', () => { const result = preserveAgreedPiecePrices({ rate: 400, price: 600, customerPrice: 750 }, pricing(), pricing(850, 1062.5, 640)); assert.equal(result.price.toFixed(2), '650.00'); assert.equal(result.customerPrice.toFixed(2), '812.50'); assert.equal(result.rate.toFixed(2), '440.00'); });
  it('multiplies revised unit prices by the existing quantity', () => { const result = preserveAgreedPiecePrices({ rate: 400, price: 600, customerPrice: 750 }, pricing(), { ...pricing(850, 1062.5, 640), qty: 3 }); assert.equal(result.subtotal.toFixed(2), '1950.00'); assert.equal(result.customerSubtotal.toFixed(2), '2437.50'); });
  it('rejects negative preserved-price outcomes', () => assert.throws(() => preserveAgreedPiecePrices({ rate: 10, price: 10, customerPrice: 10 }, pricing(), pricing(1, 1, 1)), /negative/));
  it('retains the sample $3,000 total including its $168 material discount', () => { const summary = revisionProjectSummary(estimate()); assert.equal(summary.projectTotal, '3000.00'); assert.equal(summary.paid, '1500.00'); assert.equal(summary.balance, '1500.00'); });
  it('credits the paid installation deposit only once', () => { const summary = revisionProjectSummary(beforeMeasurement()); assert.equal(summary.projectTotal, '3500.00'); assert.equal(summary.paid, '250.00'); assert.equal(summary.balance, '3250.00'); });
  it('keeps retained remeasurement and its refund credit out of a legacy order revision', async () => {
    const e = estimate();
    e.installationJob = { ...beforeMeasurement().installationJob, status: 'CANCELED' };
    e.payments[0].baseAmount = '3000.00';
    e.payments.push({ ...beforeMeasurement().payments[0], netPaidBaseAmount: '200.00', refundCreditAmount: '50.00' });
    const receipts = JSON.stringify(e.payments);
    expect(revisionProjectSummary(e)).toMatchObject({ paid: '3000.00', approvedCredit: '0.00', creditBalance: '0.00' });
    e.paymentPlanSnapshot = legacyMaterialRevisionPlan(e);
    e.customerPriceT = '3071.74';
    e.customerTotalPayable = '3286.76';
    const db: any = { estimate: { findUnique: async () => e, update: async ({ data }) => Object.assign(e, data) } };
    await synchronizeScheduleChanges(db, e.id, { approvedMaterialRevision: true });
    expect(revisionProjectSummary(e)).toMatchObject({ balance: '107.00', paid: '3000.00' });
    expect(buildPaymentSchedule(e)).toMatchObject({
      paid: '3000.00', depositPaid: '0.00', balance: '107.00', next: { materialRevision: true, balance: '107.00' },
    });
    expect(JSON.stringify(e.payments)).toBe(receipts);
  });
  it('keeps the agreed material discount amount when a new piece raises the subtotal', () => { const e = estimate(); e.customerPriceT = '3471.74'; e.customerTotalPayable = '3714.76'; const summary = revisionProjectSummary(e); assert.equal(summary.projectTotal, '3535.00'); assert.equal(summary.balance, '2035.00'); });
  it('excludes separate delivery and extra charges from the revision credit', () => { const e = estimate(); e.payments.push({ type: 'DELIVERY', status: 'PAID', baseAmount: '90' }, { type: 'EXTRA', status: 'PAID', baseAmount: '30' }); assert.equal(revisionProjectSummary(e).paid, '1500.00'); });
  it('projects staged material only for the new contract, without changing the original', () => { const e = estimate(); const before = JSON.stringify(e); const projected = projectMaterialRevision(e, { proposal: { pieces: [{ id: 99, idActiveOption: 2 }], totals: { units: 2 }, installation: null } }); assert.equal(projected.pieces[0].idActiveOption, 2); assert.equal(projected.units, 2); assert.equal(JSON.stringify(e), before); assert.deepEqual(projected.payments, e.payments); });
  it('keeps pending revisions valid after adding nullable design columns and detects a chosen design', () => {
    const e = estimate(); const hash = materialRevisionBaseHash(e);
    Object.assign(e.pieces[0], { idDesign: null, idDesignColor: null, designSnapshot: null });
    assert.equal(materialRevisionBaseHash(e), hash);
    e.pieces[0].idDesign = 1; e.pieces[0].idDesignColor = 2;
    assert.notEqual(materialRevisionBaseHash(e), hash);
  });
  it('ignores remembered frame editing preferences in existing revision hashes', () => {
    const e = estimate(); const hash = materialRevisionBaseHash(e);
    for (const id of [null, 2, 99]) {
      e.pieces[0].frameColorBeforeDesignId = id;
      assert.equal(materialRevisionBaseHash(e), hash);
    }
  });
  it('keeps legacy revision hashes and protects the selected French door design', () => {
    const e = estimate();
    const previous = materialRevisionBaseHash(e);
    Object.assign(e.pieces[0], { idDoorDesign: null, doorDesignSnapshot: null });
    assert.equal(materialRevisionBaseHash(e), previous);
    Object.assign(e.pieces[0], { idDoorDesign: 7, doorDesignSnapshot: {
      version: 1, id: 7, kind: 'DOUBLE', code: 'Custom 01', artworkKey: 'DD01',
      systemId: 3, configId: 5, unitPrice: '419.73',
    } });
    assert.notEqual(materialRevisionBaseHash(e), previous);
  });
  it('detects changed agreed data in the base hash', () => { const e = estimate(); const hash = materialRevisionBaseHash(e); e.pieces[0].idActiveOption = 2; assert.notEqual(materialRevisionBaseHash(e), hash); });
  it('ignores incidental catalog timestamps while preserving stored agreement data', () => { const e = estimate(); e.pieces[0].syst = { id: 1, updatedAt: '2026-01-01' }; const hash = materialRevisionBaseHash(e); e.pieces[0].syst.updatedAt = '2026-10-01'; assert.equal(materialRevisionBaseHash(e), hash); });
  it('preserves the dealer earnings plan snapshot as part of the protected agreement', () => { const e = estimate(); const hash = materialRevisionBaseHash(e); e.dealerEarningsPlanSnapshot.percent = '25'; assert.notEqual(materialRevisionBaseHash(e), hash); });
  it('keeps legacy receipts unchanged while crediting them against a revised order', () => { const e = estimate(); e.payments[0].baseAmount = '3000'; const original = JSON.stringify(e.payments); const plan = legacyMaterialRevisionPlan(e); const projected = paymentsForSchedule(plan, e.payments); const allocation = allocateSchedule(plan.locked!.rows, projected, ['ORDER'], true); assert.equal(allocation.paid, '3000.00'); assert.equal(allocation.balance, '0.00'); assert.equal(JSON.stringify(e.payments), original); assert.equal(e.payments[0].type, 'MATERIAL'); });
  it('does not project unrelated or mismatched payment IDs into installments', () => { const payments: any[] = [{ id: 90, type: 'DELIVERY', status: 'PAID', sequence: 1, baseAmount: '100' }]; const plan: any = { legacyPaymentCredits: [{ paymentId: 90, type: 'MATERIAL', sequence: 1 }] }; assert.deepEqual(paymentsForSchedule(plan, payments), payments); });
  it('keeps the original payment rows and adds the approved price difference separately', async () => { const e = estimate(); const original = legacyMaterialRevisionPlan(e); const before = JSON.stringify(original.locked); e.paymentPlanSnapshot = structuredClone(original); e.customerPriceT = '3471.74'; e.customerTotalPayable = '3714.76'; const db: any = { estimate: { findUnique: async () => e, update: async ({ data }: any) => Object.assign(e, data) } }; await synchronizeScheduleChanges(db, 35, { approvedMaterialRevision: true }); assert.equal(JSON.stringify(e.paymentPlanSnapshot.locked), before); assert.equal(e.paymentPlanSnapshot.adjustments[0].amount, '535.00'); assert.equal(e.payments[0].baseAmount, '1500.00'); });
  it('does not block normal payment schedules without a material revision', () => { const e = estimate(); e.paymentPlanSnapshot = legacyMaterialRevisionPlan(e); assert.equal(buildPaymentSchedule(e)?.materialRevisionPending, false); });
  it('holds next payment and factory release while a revision is pending', () => { const e = estimate(); e.paymentPlanSnapshot = legacyMaterialRevisionPlan(e); e.materialRevisions = [{ id: 1 }]; const schedule = buildPaymentSchedule(e)!; assert.equal(schedule.next, null); assert.equal(schedule.fullBalance, null); assert.equal(schedule.canRelease, false); });
  it('blocks paying an explicit installment sequence during a material revision', async () => { const e = estimate(); e.paymentPlanSnapshot = legacyMaterialRevisionPlan(e); e.materialRevisions = [{ id: 1 }]; const db: any = { estimate: { findUniqueOrThrow: async () => e } }; await assert.rejects(() => installmentContext(db, 35, 1, false), /pending material revision/); });
  it('blocks factory import or status changes while a draft awaits completion', async () => { const db: any = { estimate: { findUnique: async () => ({ materialRevisions: [{ activeSlot: 1, status: 'DRAFT' }] }) } }; await assert.rejects(() => assertMaterialReadyForFactory(db, 35), /pending material revision/); });
  it('keeps added units pending measurement before factory release', async () => { const db: any = { estimate: { findUnique: async () => ({ materialRevisions: [{ activeSlot: null, status: 'APPLIED' }], installationJob: { status: 'MEASUREMENT_PENDING', measurements: [{ id: 3 }] } }) } }; await assert.rejects(() => assertMaterialReadyForFactory(db, 35), /field measurement/); });
  it('preserves the factory flow for projects unrelated to these revisions', async () => { const db: any = { estimate: { findUnique: async () => ({ materialRevisions: [], installationJob: { status: 'MEASUREMENT_PENDING', measurements: [{ id: 3 }] } }) } }; await assert.doesNotReject(() => assertMaterialReadyForFactory(db, 35)); });
  it('allows a revised material-only order to proceed after application', async () => { const db: any = { estimate: { findUnique: async () => ({ materialRevisions: [{ activeSlot: null, status: 'APPLIED' }], installationJob: null }) } }; await assert.doesNotReject(() => assertMaterialReadyForFactory(db, 35)); });
  it('blocks original estimate editing only while a material revision is open', async () => { let open = true; const db: any = { estimate: { findUnique: async () => ({ materialRevisions: open ? [{ id: 1 }] : [] }) } }; await assert.rejects(() => assertNoPendingMaterialRevision(db, 35)); open = false; await assert.doesNotReject(() => assertNoPendingMaterialRevision(db, 35)); });
});

// Estas pruebas ejecutan los métodos de aplicación con persistencia simulada.
// No reemplazan una prueba transaccional con MySQL ni una firma real del cliente.
describe('Material revision application', () => {
  function approvedFixture() {
    const e = estimate(); const f = serviceFixture(e);
    const item: any = { key: 'right-active', action: 'UPDATE', originalPieceId: 1,
      input: { qty: 1, mark: 'D1', idActiveOption: 2 }, pricing: { rate: '2377.39', price: '2377.39', customerPrice: '2971.74' } };
    const revision: any = { id: 1, version: 1, estimateId: 35, status: 'PENDING_APPROVAL', activeSlot: 1,
      baseHash: materialRevisionBaseHash(e), approvedAt: new Date(), approvedById: 7, items: [item],
      proposal: { totals: { units: 1, rateT: '2377.39', priceT: '2377.39', customerPriceT: '2971.74' }, installation: null } };
    f.rows.push(revision);
    f.db.estimate.update = async ({ data }: any) => { Object.assign(e, data); return e; };
    f.db.order = { update: async ({ where, data }: any) => { assert.equal(where.id, e.order.id); Object.assign(e.order, data); return e.order; } };
    const calls: any[] = [];
    (f.service as any).installation.persistMaterialRevisionPiece = async (id: number, input: any, prices: any, _db: any, original: any) => {
      calls.push({ id, input, prices }); Object.assign(original, input, prices); return original;
    };
    (f.service as any).installation.stageMaterialRevisionInstallation = async (...args: any[]) => { assert.equal(args[4], null); };
    return { ...f, revision, calls };
  }
  it('applies Right Active to the same order and estimate without altering its $3,000 total or payments', async () => {
    const f = approvedFixture(); const paymentCopy = JSON.stringify(f.e.payments);
    const earningsCopy = JSON.stringify(f.e.dealerEarningsPlanSnapshot);
    await (f.service as any).apply(f.db, f.e, f.revision, 7);
    assert.equal(f.e.id, 35); assert.equal(f.e.order.id, 11); assert.equal(f.e.pieces[0].idActiveOption, 2);
    assert.equal(String(f.e.order.amount), '3000'); assert.equal(JSON.stringify(f.e.payments), paymentCopy);
    assert.equal(JSON.stringify(f.e.dealerEarningsPlanSnapshot), earningsCopy); assert.equal(f.revision.status, 'APPLIED');
    assert.equal(f.revision.activeSlot, null); assert.equal(f.calls.length, 1);
  });
  it('does not recalculate saved piece prices when applying the approved revision', async () => {
    const f = approvedFixture(); (f.service as any).calculator.calculatePieceMetrics = () => { throw new Error('Must not recalculate approved prices'); };
    await (f.service as any).apply(f.db, f.e, f.revision, 7);
    assert.equal(f.calls[0].prices.customerPrice, '2971.74'); assert.equal(f.e.pieces[0].price, '2377.39');
  });
  it('rejects an incomplete proposal before writing material', async () => {
    const f = approvedFixture(); f.revision.approvedAt = null;
    await assert.rejects(() => (f.service as any).apply(f.db, f.e, f.revision, 7), /unapproved/);
    assert.equal(f.calls.length, 0);
  });
  it('does not apply the same signed material revision twice', async () => {
    const f = approvedFixture(); f.revision.status = 'APPLIED'; f.revision.activeSlot = null;
    await f.service.applySignedRevision(f.db, 35, 1, 'already-signed'); assert.equal(f.calls.length, 0);
  });
});

describe('Added installation units and frozen installation quote', () => {
  function fixture(firstId = 100) {
    let nextId = firstId; let rebuilds = 0;
    const original: any = { id: 1, qty: 1, mark: 'W1', idSyst: 1, idConf: 1, width: '54', height: '39', idFC: 1 };
    const measurements: any[] = [{ id: 10, jobId: 40, pieceId: 1, unitIndex: 1, status: 'COMPLETED', measuredAt: new Date('2026-09-26'), widthIn: '54', heightIn: '39' }];
    const quote: any = { id: 50, jobId: 40, version: 1, status: 'DRAFT', total: '150', lines: [{ id: 1, quoteId: 50, measurementId: 10, origin: 'AUTO', adjustedAmount: '150', baseAmount: '150', sortOrder: 0 }], serviceMinimumsSnapshot: [], coverageSnapshot: null };
    const job: any = { id: 40, estimateId: 35, status: 'MEASUREMENT_PENDING', measurements, quotes: [quote] };
    const tx: any = {
      installationJob: { findUnique: async () => job, update: async ({ data }: any) => Object.assign(job, data) },
      installationMeasurement: {
        update: async ({ where, data }: any) => Object.assign(measurements.find(item => item.id === where.id), data),
        create: async ({ data }: any) => { const result = { id: nextId++, ...data }; measurements.push(result); return result; },
      },
      installationQuote: { update: async ({ data }: any) => Object.assign(quote, data), findUniqueOrThrow: async () => quote },
      installationQuoteLine: {
        deleteMany: async () => { quote.lines = []; },
        create: async ({ data }: any) => { const line = { id: nextId++, ...data }; quote.lines.push(line); return line; },
      },
    };
    const service: any = Object.create(InstallationWorkflowService.prototype);
    service.measurementCreateFromPiece = (piece: any, unitIndex: number) => ({ pieceId: piece.id, unitIndex, status: 'PENDING', widthIn: piece.width, heightIn: piece.height, sourceSnapshot: { idFC: piece.idFC } });
    service.ensureDraftQuote = async () => quote;
    service.rebuildAutomaticLines = async (_job: number, _quote: number, _tx: any, ids: number[]) => { rebuilds++; for (const id of ids) quote.lines.push({ id: nextId++, quoteId: 50, measurementId: id, origin: 'AUTO', adjustedAmount: '100', baseAmount: '100', sortOrder: 1 }); };
    service.recalculateQuoteTotals = async () => { quote.total = quote.lines.reduce((total: Decimal, line: any) => total.plus(line.adjustedAmount), d(0)).toFixed(2); return quote; };
    return { service, tx, job, quote, measurements, original, rebuilds: () => rebuilds };
  }
  it('adds every physical unit as pending measurement without disturbing an already measured unit', async () => {
    const f = fixture(); const piece = { ...f.original, id: 2, mark: 'W2', qty: 2 };
    const result = await f.service.stageMaterialRevisionInstallation(35, [{ key: 'new', piece }], 1, f.tx);
    assert.equal(f.measurements.length, 3); assert.equal(f.measurements[0].status, 'COMPLETED');
    assert.deepEqual(f.measurements.slice(1).map(m => m.status), ['PENDING', 'PENDING']);
    assert.equal(result.quote.total, '350.00'); assert.equal(result.quote.lines[0].adjustedAmount, '150');
  });
  it('applies the exact approved installation prices and relinks temporary unit IDs', async () => {
    const preview = fixture(100); const piece = { ...preview.original, id: 2, qty: 2 };
    const prepared = JSON.parse(JSON.stringify(await preview.service.stageMaterialRevisionInstallation(35, [{ key: 'new', piece }], 1, preview.tx)));
    const applied = fixture(900);
    applied.service.recalculateQuoteTotals = () => { throw new Error('Do not recalculate approved installation'); };
    const result = await applied.service.stageMaterialRevisionInstallation(35, [{ key: 'new', piece: { ...piece, id: 8 } }], 1, applied.tx, prepared);
    assert.equal(String(result.quote.total), '350'); assert.equal(applied.rebuilds(), 0);
    assert.deepEqual(result.quote.lines.slice(1).map((line: any) => line.measurementId), [900, 901]);
    assert.equal(result.quote.lines[0].measurementId, 10); assert.equal(result.quote.lines[0].adjustedAmount, '150');
  });
  it('does not invalidate completed measurements for a color-only material change', async () => {
    const f = fixture(); const result = await f.service.stageMaterialRevisionInstallation(35, [{ key: 'color', original: f.original, piece: { ...f.original, idFC: 2 } }], 1, f.tx);
    assert.equal(result, null); assert.equal(f.measurements[0].status, 'COMPLETED'); assert.equal(f.measurements[0].sourceSnapshot.idFC, 2); assert.equal(f.rebuilds(), 0);
  });
  it('requires a new field measurement when the dimensions change', async () => {
    const f = fixture(); await f.service.stageMaterialRevisionInstallation(35, [{ key: 'width', original: f.original, piece: { ...f.original, width: '60' } }], 1, f.tx);
    assert.equal(f.measurements[0].status, 'PENDING'); assert.equal(f.measurements[0].measuredAt, null);
  });
  it('rejects an unpriced installation change instead of silently repricing during approval', async () => {
    const f = fixture(); await assert.rejects(() => f.service.stageMaterialRevisionInstallation(35, [{ key: 'new', piece: { ...f.original, id: 2 } }], 1, f.tx, null), /changed after/);
  });
});

describe('Original and revised customer agreements', () => {
  async function fixture() {
    const e = estimate(); e.pieces[0].activeOption = { id: 1, name: 'Left Active' };
    e.materialRevisions = [];
    const agreements: any[] = [];
    const db: any = { estimate: { findUnique: async () => e },
      estimateAgreement: {
        findMany: async () => agreements.filter(a => !a.invalidatedAt),
        findUnique: async ({ where }: any) => agreements.find(a => a.id === where.id),
        updateMany: async ({ where, data }: any) => { for (const a of agreements) if (where.id.in.includes(a.id)) Object.assign(a, data); return { count: where.id.in.length }; },
      },
    };
    const original = await loadAgreementContent(db, 35, 'detailed');
    agreements.push({ id: 'old-signed', materialRevisionId: null, pricingMode: 'detailed', contentHash: original!.contentHash,
      materialHash: original!.materialHash, chargesSnapshot: original!.charges, signedAt: new Date('2026-09-25'), quoteFileKey: 'original.pdf' });
    const proposalPiece = { ...e.pieces[0], id: 500, idActiveOption: 2, activeOption: { id: 2, name: 'Right Active' } };
    e.materialRevisions = [{ id: 1, status: 'AWAITING_SIGNATURE', activeSlot: 1, proposal: { pieces: [proposalPiece], totals: {}, installation: null } }];
    const revised = await loadAgreementContent(db, 35, 'detailed');
    agreements.push({ id: 'new-version', materialRevisionId: 1, pricingMode: 'detailed', contentHash: revised!.contentHash,
      materialHash: revised!.materialHash, chargesSnapshot: revised!.charges, signedAt: null, quoteFileKey: 'revision.pdf' });
    return { e, db, agreements, original, revised, proposalPiece };
  }
  it('prepares the Right Active agreement without changing the original piece', async () => {
    const f = await fixture(); assert.notEqual(f.original!.materialHash, f.revised!.materialHash);
    assert.equal(f.e.pieces[0].activeOption.name, 'Left Active');
    assert.equal(f.revised!.estimate.pieces[0].activeOption.name, 'Right Active');
    assert.equal(f.revised!.materialRevisionId, 1);
  });
  it('keeps the old signed document valid while the new material is awaiting signature', async () => {
    const f = await fixture(); await invalidateChangedAgreements(f.db, 35);
    assert.equal(f.agreements[0].invalidatedAt, undefined); assert.equal(f.agreements[1].invalidatedAt, undefined);
    assert.equal(f.agreements[0].quoteFileKey, 'original.pdf');
  });
  it('invalidates only the old agreement after application and ignores temporary database piece IDs', async () => {
    const f = await fixture(); f.e.pieces = [{ ...f.proposalPiece, id: 901 }]; f.e.materialRevisions = [];
    f.agreements[1].signedAt = new Date();
    const applied = await loadAgreementContent(f.db, 35, 'detailed');
    assert.equal(agreementMatches(f.agreements[1], applied), true);
    await invalidateChangedAgreements(f.db, 35);
    assert.ok(f.agreements[0].invalidatedAt); assert.equal(f.agreements[1].invalidatedAt, undefined);
    assert.equal(f.agreements[0].quoteFileKey, 'original.pdf'); assert.ok(f.agreements[0].signedAt);
  });
});
