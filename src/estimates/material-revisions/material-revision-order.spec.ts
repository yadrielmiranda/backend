import { PaymentMethod, PaymentType, Prisma } from '@prisma/client';
import { ContractsService } from '@/contracts/contracts.service';
import { materialChangePreview } from '@/contracts/material-change-preview';
import { EstimatePieceCalculatorService } from '@/estimates/calculation/estimate-piece-calculator.service';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { buildPaymentSchedule, installmentContext } from '@/payment-plans/payment-schedule';
import { PaymentsService } from '@/payments/payments.service';
import { attachLedgerStore } from '@/payments/testing/ledger-store';
import { MaterialRevisionsService } from './material-revisions.service';

const admin = { id: 1, role: { name: 'admin' } } as const;
const dealer = { id: 7, role: { name: 'dealer' } } as const;

// Real revisions, contract hashes and payment ledger. Only persistence, files and notifications are simulated.
function fixture(qty: number, unitPrice: number) {
  const total = qty * unitPrice;
  const estimate: any = {
    id: 1, number: 'TEST-1', idUser: dealer.id, name: 'Windows', status: { name: 'Active' },
    user: { ...dealer, dealerMode: 'INTERNAL', isActive: true }, dealerModeSnapshot: 'INTERNAL',
    publicToken: 'test-link', publicTokenEnabled: true, agreementRevision: 0,
    customerFirstName: 'Ada', customerLastName: 'Test', customerEmail: 'ada@example.test',
    customerPhone: '+13055550101', customerStreet: '1 Test St', customerCity: 'Miami',
    customerState: 'FL', customerPostalCode: '33101', customerCharges: [],
    pieces: [{ id: 3, idEst: 1, qty, idProd: 1, idBrand: 1, idSyst: 1, idConf: 1, mark: 'W1',
      width: '36', height: '48', dealerMarkup: '0', price: unitPrice, rate: unitPrice / 2,
      customerPrice: unitPrice, subtotal: total, customerSubtotal: total, factoryUnits: [] }],
    units: qty, priceT: total, rateT: total / 2, totalPayable: total, taxRate: 0, taxAmount: 0,
    customerPriceT: total, customerTotalPayable: total, customerTaxRate: 0, customerTaxAmount: 0,
    order: null, installationJob: null, payments: [],
    fulfillment: { choice: 'PICKUP', revision: 'faf00cb2-ff42-4f6b-af7e-4d50526dd7f2' },
    paymentPlanSnapshot: { version: 1, name: '50/50', planId: 2, definition: {
      withInstallation: defaultPlan.withInstallation,
      withoutInstallation: [
        { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
      ],
    } },
  };
  const revisions: any[] = [], agreements: any[] = [];
  const contract = { id: 1, version: 1, fileKey: 'contract.pdf' };
  const matching = (rows: any[], where: any) => rows.filter(row =>
    Object.entries(where).every(([key, value]: [string, any]) =>
      value?.in ? value.in.includes(row[key]) : value?.not === null ? row[key] != null : row[key] === value));
  const load = async ({ include, select }: any = {}) => ({
    ...estimate,
    materialRevisions: matching(revisions, (include ?? select)?.materialRevisions?.where ?? { activeSlot: 1 }),
  });
  const db: any = {
    $queryRaw: async () => [{ id: 1 }],
    $transaction: async (work: any) => {
      // savePiece calculates a proposed schedule inside a transaction it deliberately rolls back.
      const before = { ...estimate, paymentPlanSnapshot: structuredClone(estimate.paymentPlanSnapshot) };
      try { return await work(db); } catch (error) { Object.assign(estimate, before); throw error; }
    },
    estimate: {
      findFirst: load, findUnique: load, findUniqueOrThrow: load,
      update: async ({ data }: any) => {
        if (data.agreementRevision) return { agreementRevision: ++estimate.agreementRevision };
        if (data.statusId === 2) estimate.status = { name: 'Ordered' };
        return Object.assign(estimate, data);
      },
    },
    estimateStatus: { findUnique: async () => ({ id: 2, name: 'Ordered' }) },
    piece: { update: async ({ data }: any) => {
      estimate.pieces = [{ ...estimate.pieces[0], ...data }];
      return estimate.pieces[0];
    } },
    installationJob: { findUnique: async () => null },
    estimateRevision: { findMany: async () => [] },
    materialRevision: {
      findFirst: async ({ where }: any) => matching(revisions, where)[0] ?? null,
      findMany: async () => revisions,
      create: async ({ data }: any) => {
        revisions.push({ id: 1, status: 'DRAFT', updatedAt: new Date(), ...data });
        return revisions[0];
      },
      update: async ({ data }: any) => Object.assign(revisions[0], data),
    },
    branding: { findFirst: async () => null }, sysConf: { findMany: async () => [] },
    dealerContract: { findFirst: async () => contract },
    estimateAgreement: {
      findFirst: async ({ where }: any) => matching(agreements, where).at(-1) ?? null,
      findUnique: async ({ where }: any) => matching(agreements, where)[0],
      findMany: async ({ where }: any) => matching(agreements, where),
      create: async ({ data }: any) => {
        agreements.push({ ...data, contract, signedAt: null, invalidatedAt: null });
        return agreements.at(-1);
      },
      update: async ({ where, data }: any) => Object.assign(matching(agreements, where)[0], data),
      updateMany: async ({ where, data }: any) => matching(agreements, where).forEach(a => Object.assign(a, data)),
    },
    payment: {
      findUnique: async ({ where }: any) => {
        const p = matching(estimate.payments, where.idEst_type_sequence ?? where)[0];
        return p ? { ...p, estimate: await load(), order: estimate.order } : null;
      },
      upsert: async ({ create, update }: any) => {
        if (!estimate.payments.length) estimate.payments.push({ id: 20, ...create });
        else Object.assign(estimate.payments[0], update);
        return estimate.payments[0];
      },
      update: async ({ data }: any) => Object.assign(estimate.payments[0], data),
    },
    orderSequence: { create: jest.fn(async () => ({ id: 5 })) },
    orderStatus: { findUnique: async () => ({ id: 1, name: 'Pending' }) },
    order: {
      findUnique: async () => estimate.order,
      create: jest.fn(async ({ data }) => {
        estimate.order = { id: 10, status: { name: 'Pending' }, ...data };
        return estimate.order;
      }),
    },
    eventLog: { create: jest.fn() },
    globalParameter: { findUnique: async ({ where }: any) => ({
      value: new Prisma.Decimal(where.key === 'MATERIAL_ONLY_UPFRONT_THRESHOLD' ? 1000 : 0),
    }) },
  };
  const ledger = attachLedgerStore(db, () => estimate.payments);
  const notifications = { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() };
  const calculator = new EstimatePieceCalculatorService({} as never, {} as never);
  const installation = new InstallationWorkflowService(db, {} as never, {} as never, calculator, {} as never, notifications as never);
  const service = new MaterialRevisionsService(db, calculator, installation, {} as never, notifications as never);
  const payments = new PaymentsService(db, { get: () => 'sk_test_simulated' } as never, installation, notifications as never);
  const storage = { read: jest.fn(), put: jest.fn() };
  const pdf = { quote: async () => Buffer.from('quote'), receipt: async () => Buffer.from('receipt') };
  const contracts = new ContractsService(db, storage as never, pdf as never, service, notifications as never);
  const sign = async () => {
    const agreement = (await contracts.prepare(1, 'detailed', false, dealer)).current!;
    return contracts.sign(estimate.publicToken, agreement.id, {
      accepted: true, signerName: 'Ada Test', contentHash: agreement.contentHash,
      signature: [[0, 0.2, 0.4, 0.6, 0.8].map(x => ({ x, y: 0.5 }))],
    }, {});
  };
  const pay = (amount: number) => payments.recordManualPayment({
    estimateId: 1, type: PaymentType.INSTALLMENT, fulfillmentRevision: estimate.fulfillment.revision,
    actor: admin, fundsVerified: true, method: PaymentMethod.CASH, reference: 'test-' + ledger.receipts.length,
    confirmedAmountCents: amount * 100, confirmedItems: [{ sequence: 1, amountCents: amount * 100 }],
    customAmount: amount, expectedBalance: Number(buildPaymentSchedule(estimate)!.balance),
  });
  const reduce = async () => {
    const view = await service.begin(1, { reason: 'One fewer window' }, admin);
    const draft = await service.savePiece(1, 1, {
      originalPieceId: 3, piece: { ...view.pieces[0].input, qty: qty - 1 },
    }, admin);
    await service.submit(1, 1, { accepted: true, reviewToken: draft.current!.reviewToken }, admin);
    const proposal = (await service.get(1, dealer)).current!;
    return service.decide(1, 1, { decision: 'APPROVE', accepted: true, reviewToken: proposal.reviewToken }, dealer);
  };
  return { db, estimate, sign, pay, reduce, ledger, notifications };
}

describe('Material reductions before the order', () => {
  it('uses the original $600 receipt once when signing a reduction from $900 to $600', async () => {
    const f = fixture(3, 300);
    await f.sign();
    await f.pay(600);
    const receipts = JSON.stringify(f.ledger.receipts);
    f.notifications.createAndSendToRoles.mockClear();
    f.notifications.createAndSend.mockClear();
    const pending = await f.reduce();
    expect(pending.current?.status).toBe('AWAITING_SIGNATURE');
    expect(f.estimate.order).toBeNull();
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('300.00');
    const signed = await f.sign();
    expect(signed.current.state).toBe('SIGNED');
    expect(f.estimate.order).toMatchObject({ paymentId: 20, units: 2 });
    expect(f.estimate.status.name).toBe('Ordered');
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '600.00', balance: '0.00' });
    expect((await f.sign()).current.id).toBe(signed.current.id);
    expect(f.db.order.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.ledger.receipts)).toBe(receipts);
    const keys = [
      ...f.notifications.createAndSendToRoles.mock.calls.map(([, notice]) => notice.dedupeKey),
      ...f.notifications.createAndSend.mock.calls.map(([notice]) => notice.dedupeKey),
    ];
    expect(keys.filter(key => key === 'order:10:created:admin')).toHaveLength(1);
    expect(keys.filter(key => key === 'order:10:created:owner')).toHaveLength(1);
    expect(keys.some(key => key.startsWith('payment:'))).toBe(false);
  });

  it.each([
    { qty: 3, price: 300, paid: 600, balance: '0.00', credit: '0.00' },
    { qty: 3, price: 300, paid: 700, balance: '0.00', credit: '100.00' },
    { qty: 5, price: 400, paid: 800, balance: '800.00', credit: '0.00' },
  ])('converts on owner approval without a prior agreement when $paid covers the revised initial amount', async ({
    qty, price, paid, balance, credit,
  }) => {
    const f = fixture(qty, price);
    await f.pay(paid);
    const result = await f.reduce();
    expect(result.orderId).toBe(10);
    expect(f.estimate.order).toMatchObject({ paymentId: 20, units: qty - 1 });
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({
      paid: paid.toFixed(2), balance, creditBalance: credit,
    });
    expect(f.ledger.receipts).toHaveLength(1);
    expect(f.ledger.refunds).toHaveLength(0);
  });

  it('shows and collects $200 more after reducing $2,000 to $1,600 on a 50/50 plan', async () => {
    const f = fixture(5, 400);
    await f.sign();
    await f.pay(600);
    await f.reduce();
    const preview = await materialChangePreview(f.db, 1, 1, true);
    expect(preview?.paymentPreview).toMatchObject({ dueAfterSigning: '200.00', remainingScheduled: '800.00' });
    await f.sign();
    expect(f.estimate.order).toBeNull();
    expect(buildPaymentSchedule(f.estimate)?.next?.balance).toBe('200.00');
    await f.pay(200);
    expect(f.estimate.order).toMatchObject({ paymentId: 20, units: 4 });
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '800.00', balance: '800.00', canRelease: false });
  });

  it('still requires an explicit first confirmation when only the future release was paid', async () => {
    const f = fixture(2, 1000);
    const release = await installmentContext(f.db, 1, 2, false, true);
    f.estimate.payments.push({
      id: 20, idEst: 1, type: 'INSTALLMENT', sequence: 2, status: 'PAID',
      baseAmount: release.row.balance, netPaidBaseAmount: release.row.balance,
    });
    await f.reduce();
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({
      total: '1000.00', paid: '1000.00', balance: '0.00', next: { sequence: 1, balance: '0.00' },
    });
    expect(f.db.order.create).not.toHaveBeenCalled();
  });
});
