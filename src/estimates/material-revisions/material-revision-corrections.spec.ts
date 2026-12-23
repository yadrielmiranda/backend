import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { MaterialRevisionsService } from './material-revisions.service';
import { MaterialRevisionCustomerDto, MaterialRevisionDecisionDto, RemoveMaterialRevisionPieceDto, SubmitMaterialRevisionDto } from './material-revision.dto';
import { materialRevisionBaseHash, revisionCustomer, revisionJson } from './material-revision-snapshot';
import { EstimatePieceCalculatorService } from '@/estimates/calculation/estimate-piece-calculator.service';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import { applyPromotion } from '@/promotions/promotion-pricing';
import { refreshScheduledInstallation, synchronizeScheduleChanges } from '@/payment-plans/payment-schedule';
import type { AuthUser } from '@/auth/types/auth-user.type';

jest.mock('@/payment-plans/payment-schedule', () => ({
  ...jest.requireActual('@/payment-plans/payment-schedule'),
  synchronizeScheduleChanges: jest.fn(async () => undefined),
  refreshScheduledInstallation: jest.fn(async () => undefined),
}));
jest.mock('@/contracts/agreement-content', () => ({
  ...jest.requireActual('@/contracts/agreement-content'),
  invalidateChangedAgreements: jest.fn(async () => undefined),
}));

const admin: AuthUser = { id: 1, role: { name: 'admin' } };
const owner: AuthUser = { id: 7, role: { name: 'dealer' } };

function fixture() {
  const piece = (id: number, qty: number) => ({ id, idEst: 35, qty, mark: `W${id}`, idProd: 1, idBrand: 1, idSyst: 1, idConf: 1,
    idFC: 1, width: '36', height: '48', price: '100', rate: '60', customerPrice: '125',
    regularPrice: '0', regularCustomerPrice: '0', dealerMarkup: '0.25', markup: '0.2',
    subtotal: String(qty * 100), customerSubtotal: String(qty * 125), netProfitD: String(qty * 25),
    dpPosPsf: null, dpNegPsf: null, factoryUnits: [],
    energyRatingId: 99, energySnapshot: { schemaVersion: 1, status: 'AVAILABLE', uFactor: '0.33' },
    promotionSnapshot: { id: 8, label: 'Agreed promotion' },
  });
  const estimate: any = {
    id: 35, number: '190035', name: 'Original project', idUser: 7,
    customerFirstName: 'Ana', customerLastName: 'Diaz', customerEmail: 'ana@example.test',
    customerPhone: '+13055550100', customerStreet: '100 Main St', customerAddressLine2: 'Unit 2',
    customerCity: 'Miami', customerState: 'FL', customerPostalCode: '33145',
    status: { name: 'Pending order review' }, user: { id: 7, role: { name: 'dealer' } },
    dealerModeSnapshot: 'INTERNAL', ownerMarkupSnapshot: '0.2',
    pieces: [piece(1, 2), piece(2, 1)], units: 3,
    priceT: '300', rateT: '180', customerPriceT: '375', taxRate: '0', customerTaxRate: '0',
    totalPayable: '300', customerTotalPayable: '375', taxAmount: '0', customerTaxAmount: '0',
    order: null, installationJob: null, customerCharges: [], paymentPlanSnapshot: null,
    payments: [{ id: 20, type: 'INSTALLMENT', sequence: 1, status: 'PAID', baseAmount: '250', receiptNumber: 'R20' }],
  };
  const rows: any[] = [], events: string[] = [], operations: string[] = [];
  let signed = false;
  let afterRollback: (() => void) | undefined;
  const db: any = {
    estimate: {
      findUnique: jest.fn(async () => estimate),
      findUniqueOrThrow: jest.fn(async () => estimate),
      update: jest.fn(async ({ data }) => Object.assign(estimate, data)),
    },
    piece: {
      update: jest.fn(async ({ where, data }) => {
        const next = { ...estimate.pieces.find((p: any) => p.id === where.id), ...data };
        estimate.pieces = estimate.pieces.map((p: any) => p.id === where.id ? next : p);
        operations.push(`update:${where.id}`); return next;
      }),
      deleteMany: jest.fn(async ({ where }) => {
        expect(where.idEst).toBe(35);
        const count = estimate.pieces.filter((p: any) => where.id.in.includes(p.id)).length;
        estimate.pieces = estimate.pieces.filter((p: any) => !where.id.in.includes(p.id));
        operations.push('delete'); return { count };
      }),
    },
    order: { update: jest.fn(async () => ({})) },
    materialRevision: {
      findMany: async () => rows,
      findFirst: async ({ where }: any) => rows.find(row => row.estimateId === where.estimateId &&
        (where.id == null || row.id === where.id) && (where.activeSlot == null || row.activeSlot === where.activeSlot)) ?? null,
      create: async ({ data }: any) => { const row = { id: 1, status: 'DRAFT', createdAt: new Date(), updatedAt: new Date(), ...data }; rows.push(row); return row; },
      update: async ({ where, data }: any) => Object.assign(rows.find(row => row.id === where.id), data),
    },
    estimateRevision: { findMany: async () => [] },
    estimateAgreement: {
      findFirst: async () => signed ? { id: 'signed', signedAt: new Date() } : null,
      updateMany: async () => ({ count: 0 }),
    },
    eventLog: { create: async ({ data }: any) => { events.push(data.message); return data; } },
    $queryRaw: async () => [{ id: 35 }],
  };
  db.$transaction = async (work: any) => {
    const backup = revisionJson({ estimate, rows });
    try { return await work(db); }
    catch (error) {
      Object.keys(estimate).forEach(key => delete estimate[key]); Object.assign(estimate, backup.estimate);
      rows.splice(0, rows.length, ...backup.rows);
      const hook = afterRollback; afterRollback = undefined; hook?.();
      throw error;
    }
  };
  const calculator: any = Object.create(EstimatePieceCalculatorService.prototype);
  calculator.calculatePieceMetrics = jest.fn(() => { throw new Error('Agreed quantity-only material must not query current pricing'); });
  const installation: any = {
    materialRevisionPieceInput: (p: any) => ({ ...p, dealerMarkup: Number(p.dealerMarkup) * 100 }),
    persistMaterialRevisionPiece: jest.fn(() => { throw new Error('Quantity-only must not rewrite agreed specifications'); }),
    stageMaterialRevisionInstallation: jest.fn(async (_id, changes) => { operations.push('installation'); return null; }),
  };
  const notifications: any = { createAndSend: jest.fn(async () => null), createAndSendToRoles: jest.fn(async () => null) };
  const service = new MaterialRevisionsService(db, calculator, installation, {} as any, notifications);
  const begin = () => service.begin(35, { reason: 'Correct before approving the order', factoryNotSentConfirmed: true }, admin);
  const review = async (actor: AuthUser) => ({
    accepted: true, reviewToken: (await service.get(35, actor)).current!.reviewToken,
  });
  const submit = async () => service.submit(35, 1, await review(admin), admin);
  const approve = async () => {
    await submit();
    return service.decide(35, 1, { decision: 'APPROVE', ...(await review(owner)) }, owner);
  };
  return { service, db, estimate, rows, events, operations, calculator, installation, notifications, begin, review, submit, approve,
    setSigned: () => { signed = true; }, afterRollback: (fn: () => void) => { afterRollback = fn; } };
}

beforeEach(() => jest.clearAllMocks());

describe('Remeasurement proposal locks on material revisions', () => {
  function withProposal(status: string, proposal: string) {
    const f = fixture();
    f.estimate.status.name = 'Active';
    f.estimate.installationJob = {
      id: 40, status, measurements: [], quotes: [{ status: proposal, total: '500', lines: [] }],
    };
    f.estimate.payments = [{ id: 3, installationJobId: 40, type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250.00' }];
    const proposals = [{ installationJobId: 40, status: proposal, quoteId: 17,
      quote: { id: 17, jobId: 40, status: proposal } }];
    f.db.estimateRevision.findMany = async ({ where }: any) =>
      proposals.filter(p => where.estimateId === 35 && where.status.in.includes(p.status));
    return { ...f, proposals };
  }

  it.each(['PENDING_ADMIN_APPROVAL', 'PENDING_CUSTOMER_APPROVAL'])(
    'ignores a historical %s revision only while its own quote is superseded', async status => {
      const f = withProposal('MATERIAL_PAYMENT_PENDING', status);
      f.estimate.installationJob.quotes[0].status = 'APPROVED';
      f.proposals[0].quote.status = 'SUPERSEDED';
      const before = materialRevisionBaseHash(f.estimate);
      expect(await f.service.get(35, admin)).toMatchObject({ canBegin: true, unavailableReason: null });
      await f.begin();
      expect(f.rows[0].baseHash).toBe(before);
      expect(f.proposals[0].status).toBe(status);
    },
  );

  it.each(['DRAFT', 'PENDING_ADMIN_APPROVAL', 'PENDING_CUSTOMER_APPROVAL'])(
    'keeps the lock if another %s revision is open alongside a superseded quote', async status => {
      const f = withProposal('QUOTE_DRAFT', 'PENDING_ADMIN_APPROVAL');
      f.proposals[0].quote.status = 'SUPERSEDED';
      f.proposals.push({ installationJobId: 40, status, quoteId: 18, quote: { id: 18, jobId: 40, status } });
      expect((await f.service.get(35, admin)).canBegin).toBe(false);
      await expect(f.begin()).rejects.toThrow(/existing remeasurement revision/);
      expect(f.rows).toHaveLength(0);
    },
  );

  it.each([
    ['a draft', { status: 'DRAFT' }],
    ['a missing quote', { quote: null }],
    ['a different quote', { quoteId: 18 }],
    ['a revision from another installation', { installationJobId: 99 }],
    ['a quote from another installation', { quote: { id: 17, jobId: 99, status: 'SUPERSEDED' } }],
  ] as const)('keeps the material lock for %s', async (_, patch) => {
    const f = withProposal('MATERIAL_PAYMENT_PENDING', 'PENDING_CUSTOMER_APPROVAL');
    f.estimate.installationJob.quotes[0].status = 'APPROVED';
    f.proposals[0].quote.status = 'SUPERSEDED';
    Object.assign(f.proposals[0], patch);
    expect((await f.service.get(35, admin)).canBegin).toBe(false);
    await expect(f.begin()).rejects.toThrow(/existing remeasurement revision/);
    expect(f.rows).toHaveLength(0);
  });

  it.each(['DRAFT', 'PENDING_ADMIN_APPROVAL', 'PENDING_CUSTOMER_APPROVAL'])(
    'allows a separate material revision on a protected estimate after cancellation with a %s proposal', async proposal => {
      const f = withProposal('CANCELED', proposal);
      f.estimate.promotionLockedAt = '2026-10-01T12:00:00Z';
      const before = revisionJson(f.estimate);
      expect(await f.service.get(35, admin)).toMatchObject({
        canBegin: true, installationRevisionId: null, installationId: null,
      });
      await expect(f.service.begin(35, { reason: 'Add a unit' }, owner)).rejects.toMatchObject({ status: 403 });
      await f.begin();
      await f.service.savePiece(35, 1, { originalPieceId: 1, piece: { ...f.estimate.pieces[0], qty: 3 } }, admin);
      const view = await f.service.saveCustomer(35, 1, { firstName: 'Anna' }, admin);
      expect(view.current).toMatchObject({
        status: 'DRAFT', revised: { installation: '0.00', paid: '0.00', provisionalInstallation: false },
      });
      await expect(f.begin()).rejects.toThrow(/already has a pending material revision/);
      expect(f.rows).toHaveLength(1);
      expect(f.estimate).toEqual(before);
    },
  );

  it('keeps direct editing when only a retained deposit remains and materials are unlocked', async () => {
    const f = withProposal('CANCELED', 'PENDING_CUSTOMER_APPROVAL');
    expect(await f.service.get(35, admin)).toMatchObject({ canBegin: false, installationRevisionId: null });
    await expect(f.begin()).rejects.toThrow(/still editable/);
    expect(f.rows).toHaveLength(0);
  });

  it.each([false, true])('retains the existing proposal lock for active status (cancellation date: %s)', async canceled => {
    const f = withProposal('CUSTOMER_APPROVAL_PENDING', 'PENDING_CUSTOMER_APPROVAL');
    if (canceled) f.estimate.installationJob.canceledAt = new Date();
    expect(await f.service.get(35, admin)).toMatchObject({
      canBegin: false, installationRevisionId: canceled ? null : 40,
    });
    await expect(f.begin()).rejects.toThrow(/existing remeasurement revision/);
    expect(f.rows).toHaveLength(0);
  });
});

describe('Material revision acceptance is bound to the reviewed proposal', () => {
  const changed = { status: 409, response: { code: 'MATERIAL_REVISION_CHANGED' } };

  it.each([false, true])('requires the owner to review changed quantities before submitting (prior signature: %s)', async signed => {
    const f = fixture();
    if (signed) f.setSigned();
    f.estimate.status.name = 'Active';
    f.estimate.installationJob = {
      id: 40, status: 'MEASUREMENT_SCHEDULED', measurements: [], quotes: [{ status: 'DRAFT', total: '500', lines: [] }],
    };
    f.estimate.payments = [{ id: 3, installationJobId: 40, type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250.00' }];
    const original = revisionJson(f.estimate);
    await f.service.begin(35, { reason: 'Add a window before remeasurement' }, owner);
    const changeQuantity = (id: number) => f.service.savePiece(35, 1, {
      originalPieceId: id, piece: { ...original.pieces[id - 1], qty: 3 },
    }, admin);
    await changeQuantity(1);
    const seen = (await f.service.get(35, owner)).current!;
    expect(seen.reviewToken).toMatch(/^[a-f0-9]{64}$/);
    expect(seen.revised).toMatchObject({ projectTotal: '1000.00' });
    await changeQuantity(2);
    const draft = revisionJson(f.rows[0]);
    const eventCount = f.events.length;
    await expect(f.service.submit(35, seen.id, { accepted: true, reviewToken: seen.reviewToken }, owner))
      .rejects.toMatchObject(changed);
    expect(revisionJson(f.rows[0])).toEqual(draft);
    expect(revisionJson(f.estimate)).toEqual(original);
    expect(f.events).toHaveLength(eventCount);
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();

    const staffReview = await f.review(admin);
    await expect(f.service.submit(35, seen.id, staffReview, owner)).rejects.toMatchObject(changed);
    const latest = (await f.service.get(35, owner)).current!;
    expect(latest).toMatchObject({ id: seen.id, version: seen.version, status: 'DRAFT', revised: { projectTotal: '1250.00' } });
    expect(latest.reviewToken).not.toBe(seen.reviewToken);
    await f.service.submit(35, latest.id, { accepted: true, reviewToken: latest.reviewToken }, owner);
    expect(f.rows[0]).toMatchObject({ status: signed ? 'AWAITING_SIGNATURE' : 'APPLIED', approvedById: owner.id });
    expect(f.estimate.units).toBe(signed ? original.units : 6);
    expect(f.estimate.payments).toEqual(original.payments);
  });

  it('rejects stale staff submissions even when a customer correction leaves the price unchanged', async () => {
    const f = fixture();
    await f.begin();
    await f.service.saveCustomer(35, 1, { firstName: 'Anna' }, admin);
    const seen = (await f.service.get(35, admin)).current!;
    const next = await f.service.saveCustomer(35, 1, { firstName: 'Anita' }, admin);
    expect(next.current!.revised).toEqual(seen.revised);
    await expect(f.service.submit(35, 1, { accepted: true }, admin)).rejects.toMatchObject(changed);
    await expect(f.service.submit(35, 1, { accepted: true, reviewToken: seen.reviewToken }, admin))
      .rejects.toMatchObject(changed);
    expect(f.rows[0].status).toBe('DRAFT');
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();

    await f.submit();
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.rows[0].status).toBe('PENDING_APPROVAL');
  });

  it('accepts only the pending proposal reviewed by its owner and keeps staff edits locked', async () => {
    const f = fixture();
    await f.begin();
    await f.service.saveCustomer(35, 1, { firstName: 'Anita' }, admin);
    const draft = await f.review(admin);
    expect((await f.service.get(35, owner)).current!.reviewToken).toBeUndefined();
    await f.submit();
    expect((await f.service.get(35, admin)).current!.reviewToken).toBeUndefined();
    await expect(f.service.saveCustomer(35, 1, { firstName: 'Ana' }, admin)).rejects.toMatchObject({ status: 409 });
    await expect(f.service.decide(35, 1, { decision: 'APPROVE', accepted: true }, owner))
      .rejects.toMatchObject(changed);
    await expect(f.service.decide(35, 1, { decision: 'APPROVE', ...draft }, owner)).rejects.toMatchObject(changed);
    expect(f.rows[0].status).toBe('PENDING_APPROVAL');
    expect(f.estimate.customerFirstName).toBe('Ana');
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();

    const approval = { decision: 'APPROVE' as const, ...(await f.review(owner)) };
    await expect(f.service.decide(35, 1, approval, admin)).rejects.toMatchObject({ status: 403 });
    await f.service.decide(35, 1, approval, owner);
    expect(f.estimate.customerFirstName).toBe('Anita');
  });

  it('refreshes the signature notice if the original agreement is signed before approval', async () => {
    const f = fixture();
    await f.begin();
    await f.service.saveCustomer(35, 1, { firstName: 'Anita' }, admin);
    await f.submit();
    const seen = (await f.service.get(35, owner)).current!;
    expect(seen.requiresSignature).toBe(false);
    f.setSigned();
    const approve = (reviewToken: string) => f.service.decide(35, 1, { decision: 'APPROVE', accepted: true, reviewToken }, owner);
    await expect(approve(seen.reviewToken)).rejects.toMatchObject(changed);
    expect(f.rows[0].status).toBe('PENDING_APPROVAL');
    const latest = (await f.service.get(35, owner)).current!;
    expect(latest.requiresSignature).toBe(true);
    await approve(latest.reviewToken);
    expect(f.rows[0].status).toBe('AWAITING_SIGNATURE');
    expect(f.estimate.customerFirstName).toBe('Ana');
  });
});

describe('Protected pre-order corrections use the existing revision', () => {
  // $100 agreed + $180 replacement - the old model at today's price with its locked 20% off.
  it.each([[125, 180], [150, 160], [100, 200]])('removes only the ineligible promotion when editing a replacement (current catalog $%i)', async (catalog, price) => {
    const f = fixture();
    const promotion = { id: 8, version: 1, systemId: 1, percent: '20', endsAt: '2020-01-01T00:00:00Z' };
    for (const piece of f.estimate.pieces) Object.assign(piece, {
      regularPrice: '125', regularCustomerPrice: '156.25', promotionSnapshot: promotion,
    });
    // Exercise the same price snapshot and persistence as the real revision, with a synthetic catalog.
    const workflow: InstallationWorkflowService = Object.create(InstallationWorkflowService.prototype);
    f.installation.materialRevisionPieceInput = workflow.materialRevisionPieceInput.bind(workflow);
    f.installation.materialRevisionPricing = workflow.materialRevisionPricing.bind(workflow);
    f.installation.persistMaterialRevisionPiece = workflow.persistMaterialRevisionPiece.bind(workflow);
    for (const model of ['product', 'brand', 'system', 'config']) f.db[model] = { findUnique: async () => null };
    f.db.piece.findUniqueOrThrow = async ({ where }) => {
      const row = f.estimate.pieces.find(p => p.id === where.id);
      if (row.promotionSnapshot === Prisma.DbNull) row.promotionSnapshot = null;
      return row;
    };
    f.calculator.calculatePieceMetrics.mockImplementation((input, markup, _db, cache) => {
      const price = new Decimal(input.idConf === 1 ? catalog : 180);
      const customerPrice = price.mul(1.25);
      return applyPromotion({ ...input, markup, price, customerPrice, dealerMarkupDecimal: new Decimal('.25'),
        rate: price.div(2), dpPosPsf: new Decimal(0), dpNegPsf: new Decimal(0) }, cache.promotions);
    });

    const before = revisionJson(f.estimate);
    await f.begin();
    const piece = { ...workflow.materialRevisionPieceInput(before.pieces[0]), idConf: 2 };
    const first = await f.service.savePiece(35, 1, { originalPieceId: 1, piece }, admin);
    expect(f.rows[0].items[0].pricing.promotionSnapshot).toEqual(promotion);
    const edit = { itemKey: first.current!.items[0].key, piece: { ...piece, idSyst: 2 } };
    const customerPrice = price * 1.25;
    expect(await f.service.previewPiece(35, 1, edit, admin)).toMatchObject({
      price, regularPrice: price, customerPrice, regularCustomerPrice: customerPrice, promotionSnapshot: null,
    });
    await f.service.savePiece(35, 1, edit, admin);
    expect(f.rows[0].items).toHaveLength(1);
    const totals = { priceT: String(2 * price + 100), customerPriceT: String(2 * customerPrice + 125),
      discountAmount: '25', customerDiscountAmount: '31.25', promotionContext: [promotion] };
    expect(f.rows[0].proposal.totals).toMatchObject(totals);
    expect(revisionJson(f.estimate)).toEqual(before);
    f.calculator.calculatePieceMetrics.mockClear();
    await f.approve();
    expect(f.calculator.calculatePieceMetrics).not.toHaveBeenCalled();
    expect(f.estimate).toMatchObject(totals);
    expect(revisionJson(f.estimate.pieces[0])).toMatchObject({ idSyst: 2, regularPrice: String(price),
      regularCustomerPrice: String(customerPrice), promotionSnapshot: null });
    expect(f.estimate.pieces[1]).toEqual(before.pieces[1]);
    expect(f.estimate.payments).toEqual(before.payments);
  });

  it('applies an approved admin correction without reopening or losing the partially paid installment', async () => {
    const f = fixture();
    f.estimate.status.name = 'Active';
    f.estimate.payments = [{
      id: 20, type: 'INSTALLMENT', sequence: 1, status: 'CANCELED', stripeSessionId: null,
      paidAt: null, netPaidBaseAmount: '100.00', originalBaseAmount: '187.50', baseAmount: '87.50',
    }];
    const original = revisionJson(f.estimate);
    await f.begin();
    await f.service.savePiece(35, 1, { originalPieceId: 1, piece: { ...original.pieces[0], qty: 3 } }, admin);
    expect(revisionJson(f.estimate)).toEqual(original);
    await f.approve();
    expect(f.rows[0]).toMatchObject({ status: 'APPLIED', revisedSummary: { paid: '100.00', balance: '400.00' } });
    expect(f.estimate.pieces[0].qty).toBe(3);
    expect(f.estimate.payments).toEqual(original.payments);
    expect(f.estimate.order).toBeNull();
    expect((await f.service.get(35, admin)).canBegin).toBe(true);
  });

  it.each([1, 3])('proposes quantity %s, preserves every historical unit field and applies only after approval', async qty => {
    const f = fixture(); f.estimate.pieces[0].regularPrice = new Prisma.Decimal(0);
    f.estimate.pieces[0].regularCustomerPrice = new Prisma.Decimal(0);
    await f.begin(); const before = revisionJson(f.estimate), original = before.pieces[0];
    const saved = await f.service.savePiece(35, 1, { originalPieceId: 1, piece: { ...original, qty } }, admin);
    expect(revisionJson(f.estimate)).toEqual(before);
    expect(saved.current!.items[0].changeDescription).toContain(`Quantity: 2 → ${qty}`);
    expect(f.rows[0].proposal.totals.discountAmount).toBe('0');
    expect(f.rows[0].proposal.totals.originalPriceT).toBe(String((qty + 1) * 100));
    await f.approve();
    const changed = f.estimate.pieces[0];
    expect(changed.qty).toBe(qty); expect(String(changed.subtotal)).toBe(String(qty * 100));
    for (const key of ['id', 'price', 'rate', 'customerPrice', 'regularPrice', 'regularCustomerPrice', 'dpPosPsf', 'dpNegPsf', 'promotionSnapshot', 'energySnapshot'])
      expect(revisionJson(changed[key])).toEqual(original[key]);
    expect(f.estimate.payments).toEqual(before.payments); expect(f.estimate.order).toBeNull();
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(f.calculator.calculatePieceMetrics).not.toHaveBeenCalled();
    expect(f.installation.persistMaterialRevisionPiece).not.toHaveBeenCalled();
  });

  it('allows a mark-only correction without repricing an agreed promotion', async () => {
    const f = fixture();
    Object.assign(f.estimate.pieces[0], { regularPrice: '125', regularCustomerPrice: '156.25' });
    await f.begin();
    const result = await f.service.savePiece(35, 1, { originalPieceId: 1, piece: { ...f.estimate.pieces[0], mark: 'Bedroom' } }, admin);
    expect(result.current!.items[0].changeDescription).toContain('Mark: W1 → Bedroom');
    expect(f.estimate.pieces[0].mark).toBe('W1');
    expect(f.rows[0].proposal.totals).toMatchObject({ discountAmount: '50', customerDiscountAmount: '62.5' });
    expect(f.calculator.calculatePieceMetrics).not.toHaveBeenCalled();
  });

  it('proposes/removes/restores an original piece while preserving its complete audit snapshot and payments', async () => {
    const f = fixture(); await f.begin(); const before = revisionJson(f.estimate);
    let result = await f.service.removePiece(35, 1, 1, admin);
    expect(revisionJson(f.estimate)).toEqual(before);
    const item = f.rows[0].items[0]; expect(item.original).toEqual(before.pieces[0]);
    expect(result.current!.items[0].action).toBe('REMOVE'); expect(result.current!.items[0].subtotal).toBe('0.00');
    expect(f.rows[0].proposal.pieces.map((p: any) => p.id)).toEqual([2]);
    await f.service.removeItem(35, 1, item.key, admin);
    expect(f.rows[0].items).toEqual([]); expect(f.rows[0].proposal.pieces).toHaveLength(2);
    result = await f.service.removePiece(35, 1, 1, admin);
    f.operations.splice(0); await f.approve();
    expect(f.operations).toEqual(['installation', 'delete']);
    expect(f.estimate.pieces.map((p: any) => p.id)).toEqual([2]); expect(f.estimate.units).toBe(1);
    expect(f.estimate.payments).toEqual(before.payments); expect(f.rows[0].status).toBe('APPLIED');
    expect(f.rows[0].revisedSummary.creditBalance).toBe('125.00');
  });

  it('submits and applies customer-only corrections with no financial, installation or payment-plan writes', async () => {
    const f = fixture(); f.estimate.status.name = 'Ordered';
    f.estimate.order = { id: 8, number: 'O8', status: { name: 'Pending' }, poNumber: null, rateReal: null, amount: '375', deliveries: [], extraCharges: [] };
    await f.begin(); const before = revisionJson(f.estimate);
    const result = await f.service.saveCustomer(35, 1, { name: 'Corrected project', firstName: 'Anna', addressLine2: '' }, admin);
    expect(revisionJson(f.estimate)).toEqual(before);
    expect(result.currentCustomer.firstName).toBe('Ana'); expect(result.customer.firstName).toBe('Anna');
    expect(result.current!.originalCustomer?.addressLine2).toBe('Unit 2');
    expect(f.rows[0].proposal.totals).toEqual({}); expect(f.rows[0].items).toEqual([]);
    await f.approve();
    expect(f.estimate.customerFirstName).toBe('Anna'); expect(f.estimate.name).toBe('Corrected project');
    expect(f.estimate.customerAddressLine2).toBeNull();
    expect(f.estimate.pieces).toEqual(before.pieces); expect(f.estimate.payments).toEqual(before.payments);
    expect(f.db.order.update).not.toHaveBeenCalled(); expect(f.db.piece.update).not.toHaveBeenCalled();
    expect(f.installation.stageMaterialRevisionInstallation).not.toHaveBeenCalled();
    expect(synchronizeScheduleChanges).not.toHaveBeenCalled(); expect(refreshScheduledInstallation).not.toHaveBeenCalled();
  });

  it('requires the replacement signature for a customer-only revision when a signed agreement exists', async () => {
    const f = fixture(); f.setSigned(); await f.begin();
    await f.service.saveCustomer(35, 1, { firstName: 'Anna' }, admin); await f.approve();
    expect(f.rows[0].status).toBe('AWAITING_SIGNATURE'); expect(f.estimate.customerFirstName).toBe('Ana');
  });

  it.each(['REJECT', 'CANCEL'] as const)('%s preserves live data, payments and pieces', async decision => {
    const f = fixture(); await f.begin(); const before = revisionJson(f.estimate);
    await f.service.saveCustomer(35, 1, { firstName: 'Anna' }, admin);
    await f.service.removePiece(35, 1, 1, admin);
    if (decision === 'REJECT') await f.submit();
    await f.service.decide(35, 1, { decision }, owner);
    expect(revisionJson(f.estimate)).toEqual(before); expect(f.rows[0].activeSlot).toBeNull();
  });

  it('retains a customer correction when a piece change is saved then discarded', async () => {
    const f = fixture(); await f.begin(); await f.service.saveCustomer(35, 1, { firstName: 'Anna' }, admin);
    const result = await f.service.savePiece(35, 1, { originalPieceId: 1, piece: { ...f.estimate.pieces[0], qty: 1 } }, admin);
    await f.service.removeItem(35, 1, result.current!.items[0].key, admin);
    expect(f.rows[0].proposal.customer.firstName).toBe('Anna'); expect(f.rows[0].items).toEqual([]);
    await f.submit(); expect(f.rows[0].status).toBe('PENDING_APPROVAL');
  });

  it('permits an empty draft for replacement but blocks submission and application with zero units', async () => {
    const f = fixture(); await f.begin(); await f.service.removePiece(35, 1, 1, admin); await f.service.removePiece(35, 1, 2, admin);
    expect(f.rows[0].proposal.totals.units).toBe(0); expect(f.estimate.pieces).toHaveLength(2);
    await expect(f.submit()).rejects.toThrow(/at least one unit/);
    f.rows[0].approvedAt = new Date();
    await expect((f.service as any).apply(f.db, f.estimate, f.rows[0], 7)).rejects.toThrow(/at least one unit/);
    expect(f.estimate.pieces).toHaveLength(2);
  });

  it('does not expand the owner permissions or allow pieces from another estimate', async () => {
    const f = fixture(); await f.begin();
    const view = await f.service.get(35, owner);
    expect([view.canEditCustomer, view.canRemovePieces, view.canChangeQuantity]).toEqual([false, false, false]);
    await expect(f.service.saveCustomer(35, 1, { firstName: 'Anna' }, owner)).rejects.toThrow(/authorized/);
    await expect(f.service.removePiece(35, 1, 1, owner)).rejects.toThrow(/authorized/);
    await expect(f.service.removePiece(35, 1, 999, admin)).rejects.toThrow(/not found/);
    expect(f.rows[0].items).toEqual([]);
  });

  it('rejects changed customer baselines and concurrent proposal edits even at the same timestamp', async () => {
    const f = fixture(); await f.begin();
    f.afterRollback(() => { f.rows[0].proposal = { customer: { ...revisionCustomer(f.estimate), firstName: 'Concurrent' } }; });
    await expect(f.service.saveCustomer(35, 1, { firstName: 'Anna' }, admin)).rejects.toThrow(/Another user/);
    expect(f.rows[0].proposal.customer.firstName).toBe('Concurrent');
    f.estimate.customerEmail = 'different@example.test';
    await expect(f.service.saveCustomer(35, 1, { firstName: 'Anna' }, admin)).rejects.toThrow(/project changed/);
  });

  it('clears a reverted customer proposal and does not submit a no-op', async () => {
    const f = fixture(); await f.begin(); await f.service.saveCustomer(35, 1, { firstName: 'Anna' }, admin);
    const prior = await f.review(admin);
    await f.service.saveCustomer(35, 1, { firstName: 'Ana' }, admin);
    expect(f.rows[0].proposal.customer).toBeUndefined();
    await expect(f.service.submit(35, 1, prior, admin)).rejects.toMatchObject({ status: 409 });
    await expect(f.submit()).rejects.toThrow(/at least one change/);
    expect(materialRevisionBaseHash(f.estimate)).toBe(f.rows[0].baseHash);
  });
});

describe('Correction DTO boundaries', () => {
  it('keeps acceptance strictly boolean when implicit conversion is enabled', async () => {
    const options = { enableImplicitConversion: true };
    const payload = { accepted: 'false', reviewToken: 'a'.repeat(64) };
    const submit = plainToInstance(SubmitMaterialRevisionDto, payload, options);
    const approve = plainToInstance(MaterialRevisionDecisionDto, { decision: 'APPROVE', ...payload }, options);
    for (const dto of [submit, approve]) {
      expect((await validate(dto)).map(error => error.property)).toEqual(['accepted']);
    }
  });

  it('normalizes existing customer formats and permits clearing optional fields', async () => {
    const dto = plainToInstance(MaterialRevisionCustomerDto, { firstName: ' Ana ', email: 'ANA@EXAMPLE.TEST', state: 'fl', postalCode: '33145', addressLine2: '', phone: '(305) 555-0100' });
    expect(await validate(dto)).toEqual([]); expect(dto.firstName).toBe('Ana'); expect(dto.email).toBe('ana@example.test');
    expect(dto.addressLine2).toBeNull(); expect(dto.phone).toBe('+13055550100');
  });
  it.each([{ name: '' }, { name: null }, { email: 'invalid' }, { phone: '123' }, { state: 'ZZ' }, { postalCode: 'x' }, { customerTaxRate: 1 }, { idUser: 10 }])('rejects invalid or unauthorized fields %j', async payload => {
    const dto = plainToInstance(MaterialRevisionCustomerDto, payload);
    expect((await validate(dto, { whitelist: true, forbidNonWhitelisted: true })).length).toBeGreaterThan(0);
  });
  it.each([0, -1, 1.5, '1', null])('rejects invalid removal ID %j', async originalPieceId => {
    expect((await validate(plainToInstance(RemoveMaterialRevisionPieceDto, { originalPieceId }))).length).toBeGreaterThan(0);
  });
});
