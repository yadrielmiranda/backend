import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { buildPaymentSchedule } from '@/payment-plans/payment-schedule';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { creditAccountId } from './account-credit';
import { projectDecision, readOrderCredit, reserveOrderRefund, transferOrderCredit } from './project-credit';

const admin = { id: 1, role: { name: 'admin' as const } };
const payer = { id: 7, role: { name: 'dealer' as const } };
const usd = (n: number) => new Prisma.Decimal(n);

function fixture() {
  const project: any = {
    id: 2, number: 'TEST', user: payer, idUser: 7, dealerModeSnapshot: 'EXTERNAL', units: 1,
    order: { number: 'TEST-ORDER', status: { name: 'Pending' } }, status: { name: 'Ordered' },
    customerTotalPayable: '3874.57', totalPayable: '3874.57', customerCharges: [], creditRefundRequests: [],
    materialRevisions: [{ id: 56, status: 'APPLIED', activeSlot: null, originalSummary: { material: '3917.16' },
      revisedSummary: { material: '3874.57' } }],
    paymentPlanSnapshot: { version: 1, definition: defaultPlan, locked: {
      rows: [{ sequence: 1, milestone: 'ORDER', amount: '1958.58' }, { sequence: 2, milestone: 'RELEASE', amount: '1958.58' }],
    }, adjustments: [
      { sequence: 3, milestone: 'ORDER', amount: '-21.30', materialRevision: true },
      { sequence: 4, milestone: 'RELEASE', amount: '-21.29', materialRevision: true },
    ] },
    payments: [1, 2].map(id => ({
      id, sequence: id, payerType: 'ACCOUNT_OWNER', type: 'INSTALLMENT', status: 'PAID',
      netPaidBaseAmount: usd(1958.58), creditTransferred: usd(0), creditUses: [],
      receipts: [{ id, sourceKey: 'stripe:ch' + id, stripeChargeId: 'ch' + id, stripePaymentIntentId: 'pi' + id,
        currency: 'usd', paymentMethod: 'CARD', amount: usd(2000), baseAmount: usd(1958.58),
        paidAt: new Date(id * 1000), allocations: [], creditLots: [] }],
    })),
  };
  const tx: any = {
    $queryRaw: jest.fn(), estimate: { findUnique: jest.fn(async () => project) },
    user: { findUnique: async () => ({ username: 'billing' }) },
    creditLot: { findMany: jest.fn(async () => []),
      create: jest.fn(async ({ data }) => project.payments[data.receiptId - 1].receipts[0].creditLots.push({ id: 'lot', returned: usd(0), ...data })),
      updateMany: jest.fn(async () => ({ count: 1 })) },
    payment: { update: async ({ where, data }) => {
      const p = project.payments[where.id - 1];
      if (data.creditTransferred) p.creditTransferred = p.creditTransferred.add(data.creditTransferred.increment);
      if (data.creditApplied) p.creditApplied = p.creditApplied.minus(data.creditApplied.decrement);
    } },
    creditRefundRequest: { create: jest.fn(async ({ data }) => {
      project.creditRefundRequests.push({ id: String(project.creditRefundRequests.length), ...data });
      return data;
    }) },
    creditRestoration: { create: jest.fn() },
  };
  const review = () => projectDecision(project);
  const dto = () => ({ version: review()!.version, reason: 'Approved reduction' });
  return { project, tx, review, dto };
}

describe('Disposition of a paid material reduction', () => {
  it('uses the exact net surplus, keeps the order settled and rejects a stale repeat', async () => {
    const f = fixture();
    const decision = f.dto();
    expect(f.review()).toMatchObject({ excess: 4259, canTransfer: true, accountId: 7 });
    await transferOrderCredit(f.tx, admin, 2, decision);
    expect(f.tx.creditLot.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      accountId: 7, receiptId: 2, amount: usd(42.59), actorId: 1,
    }) });
    expect(buildPaymentSchedule(f.project)).toMatchObject({ paid: '3874.57', balance: '0.00', creditBalance: '0.00', canRelease: true });
    expect(f.review()).toMatchObject({ excess: 0, transferred: 4259, canTransfer: false });
    await expect(transferOrderCredit(f.tx, admin, 2, decision)).rejects.toThrow(ConflictException);
  });

  it('allows only a return to the customer for internal sales even on a historical ACCOUNT_OWNER row', async () => {
    const f = fixture();
    f.project.dealerModeSnapshot = 'INTERNAL';
    expect(f.review()).toMatchObject({ canTransfer: false, accountId: null, excess: 4259 });
    await expect(transferOrderCredit(f.tx, admin, 2, f.dto())).rejects.toThrow(ConflictException);
    const dto = { ...f.dto(), allocations: [{ receiptId: 1, amount: 21.30 }, { receiptId: 2, amount: 21.29 }] };
    await reserveOrderRefund(f.tx, admin, 2, dto);
    expect(f.review()).toMatchObject({ pending: 4259, canTransfer: false });
    await expect(reserveOrderRefund(f.tx, admin, 2, dto)).rejects.toThrow(ConflictException);
    expect(f.tx.creditRefundRequest.create).toHaveBeenCalledTimes(2);
  });

  it.each(['dealer', 'client', 'operator', 'technician'] as const)('prevents %s issuing a refund or a transfer', async name => {
    const f = fixture(), actor = { id: 7, role: { name } };
    await expect(transferOrderCredit(f.tx, actor, 2, f.dto())).rejects.toThrow(ForbiddenException);
    await expect(reserveOrderRefund(f.tx, actor, 2, { ...f.dto(), allocations: [] })).rejects.toThrow(ForbiddenException);
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('limits the account to the actual billing participant, keeping other account movements private', async () => {
    const f = fixture();
    f.project.dealerNetworkSnapshot = {
      version: 1, payerType: 'ACCOUNT_OWNER', nodes: [{ id: 5 }, { id: 6 }, { id: 7 }], billingIndex: 1, billingAccountId: 6,
    };
    expect(creditAccountId(f.project)).toBe(6);
    expect(await readOrderCredit(f.tx, payer, 2)).toEqual({ project: null, account: null });
    expect(f.tx.creditLot.findMany).not.toHaveBeenCalled();
    expect(await readOrderCredit(f.tx, { ...payer, id: 6 }, 2)).toMatchObject({ project: null, account: { available: '0.00' } });
    expect(f.tx.creditLot.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { accountId: 6 } }));
    f.project.dealerNetworkSnapshot.payerType = 'CUSTOMER';
    expect(creditAccountId(f.project)).toBeNull();
    const nested = presentApiResponse({ payments: [{ baseAmount: 10, creditApplied: 15, creditReserved: 0, creditTransferred: 0 }] }, payer);
    expect(nested.payments[0]).toEqual({ baseAmount: 10 });
  });

  it('permits direct client credit and excludes any customer-funded receipt from an account transfer', () => {
    const f = fixture();
    f.project.user = { role: { name: 'client' } };
    f.project.dealerModeSnapshot = null;
    expect(f.review()?.accountId).toBe(7);
    f.project.payments[0].payerType = 'CUSTOMER';
    expect(f.review()?.canTransfer).toBe(false);
  });

  it('refuses excess amounts, duplicate sources, mixed returns, and unverified manual payments', async () => {
    const f = fixture();
    Object.assign(f.project.payments[1].receipts[0], { sourceKey: 'manual:2', stripeChargeId: null, stripePaymentIntentId: null });
    for (const allocations of [
      [{ receiptId: 1, amount: 42.60 }], [{ receiptId: 1, amount: 1 }, { receiptId: 1, amount: 2 }],
      [{ receiptId: 1, amount: 1 }, { receiptId: 2, amount: 1 }], [{ receiptId: 2, amount: 1 }],
      [{ receiptId: 234, amount: 1 }], [{ receiptId: 2, amount: 1, lotId: 'foreign' }],
    ]) await expect(reserveOrderRefund(f.tx, admin, 2, { ...f.dto(), allocations })).rejects.toThrow();
    expect(f.tx.creditRefundRequest.create).not.toHaveBeenCalled();
  });

  it('never cashes a deposit, installation share, delivery, charge fee, or provisional balance', () => {
    const f = fixture();
    f.project.payments[0].receipts[0].processingCostSnapshot = {
      version: 1, total: '2000.00', components: { material: '12.50' }, materialSurcharge: '2.50',
    };
    f.project.payments[1].receipts[0].allocations = [{ baseAmount: usd(1958.58), refund: { status: 'succeeded' } }];
    f.project.payments.push({ type: 'DELIVERY', receipts: [{ id: 55 }] });
    expect(f.review()?.sources).toMatchObject([{ available: '10.00', receiptId: 1 }]);
    expect(f.review()?.canTransfer).toBe(false);
    f.project.installationJob = { status: 'CANCELED', quotes: [] };
    f.project.payments.push({ type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: usd(250) });
    expect(f.review()?.sources.every(row => row.receiptId === 1)).toBe(true);
    f.project.payments[0].refundReviewPending = true;
    expect(f.review()?.review).toBe(true);
  });

  it('returns prior tender to its original lot before issuing new credit from cash', async () => {
    const f = fixture(), p = f.project.payments[0];
    p.netPaidBaseAmount = usd(1915.99);
    p.creditApplied = usd(42.59);
    p.creditUses.push({ id: 'use', lotId: 'source', amount: usd(42.59), lot: { accountId: 7 }, restorations: [] });
    await transferOrderCredit(f.tx, admin, 2, f.dto());
    expect(f.tx.creditRestoration.create).toHaveBeenCalledWith({ data: expect.objectContaining({ useId: 'use', amount: usd(42.59) }) });
    expect(f.tx.creditLot.create).not.toHaveBeenCalled();
    expect(buildPaymentSchedule(f.project)?.creditBalance).toBe('0.00');
  });

  it('retains ordinary balances for pending/canceled orders, revisions and unpaid installments', () => {
    const f = fixture();
    f.project.materialRevisions[0].activeSlot = 1;
    expect(f.review()?.review).toBe(true);
    f.project.materialRevisions[0].activeSlot = null;
    f.project.order.status.name = 'Canceled';
    expect(f.review()?.review).toBe(true);
    f.project.payments[0].netPaidBaseAmount = usd(0);
    expect(f.review()).toBeNull();
  });
});
