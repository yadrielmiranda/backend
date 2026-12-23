import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { buildPaymentSchedule } from '@/payment-plans/payment-schedule';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { creditAccountId } from './account-credit';
import { reviewCreditRefund } from './credit-refund-review';
import { PaymentsService } from './payments.service';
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

function transferFixture() {
  const f = fixture();
  const prisma = {
    $transaction: jest.fn(async run => run(f.tx)),
    paymentReceipt: { findMany: jest.fn(async () => []) },
  };
  const notifications = { createAndSend: jest.fn() };
  const service = new PaymentsService(prisma as never, { get: () => 'sk_test_local' } as never,
    {} as never, notifications as never);
  return { ...f, service, notifications };
}

function heldFixture() {
  const f = fixture();
  const request = { id: 'review', operationId: 'op', receiptId: 1, amount: usd(21.30), status: 'REVIEW',
    estimateId: 2, lotId: null, createdAt: new Date(0), updatedAt: new Date(1), stripeRefundId: null };
  const other = { ...request, id: 'other', receiptId: 2, amount: usd(21.29) };
  f.project.creditRefundRequests.push(request, other);
  f.tx.creditRefundRequest.updateMany = jest.fn(async ({ data }) => {
    Object.assign(request, data);
    return { count: 1 };
  });
  f.tx.creditLot.findFirst = jest.fn();
  f.tx.eventLog = { create: jest.fn() };
  const stripe: any = {
    charges: { retrieve: jest.fn(async id => ({ id, paid: true, captured: true, disputed: false, currency: 'usd',
      amount_captured: 200000, amount_refunded: 0, payment_intent: id.replace('ch', 'pi') })) },
    refunds: { list: jest.fn(async () => ({ data: [], has_more: false })), create: jest.fn() },
  };
  const reconcile = jest.fn();
  const check = (verification?: string) => reviewCreditRefund(f.tx, stripe, admin, 2, 'review', 'fixture', reconcile,
    verification ? { verification, reason: 'Verified with support', confirmed: true } : undefined);
  return { ...f, stripe, request, other, check, reconcile };
}

describe('Administrative refund review', () => {
  it('releases a single card only after both charges are checked again and keeps the second hold', async () => {
    const f = heldFixture();
    f.project.dealerModeSnapshot = 'INTERNAL';
    const { verification } = await f.check() as { verification: string };
    expect(verification).toBeTruthy();
    expect(f.tx.creditRefundRequest.updateMany).not.toHaveBeenCalled();
    expect(await f.check(verification)).toEqual({ outcome: 'RELEASED' });
    expect(f.stripe.charges.retrieve.mock.calls.map(args => args[0])).toEqual(['ch1', 'ch2', 'ch1', 'ch2']);
    expect(f.review()).toMatchObject({ pending: 2129, canTransfer: false, review: true, reviews: [{ id: 'other' }] });
    expect(f.stripe.refunds.create).not.toHaveBeenCalled();
    expect(f.tx.eventLog.create).toHaveBeenCalledTimes(1);
    await expect(f.check(verification)).rejects.toThrow(ConflictException);
  });

  it('keeps the hold on stale, altered or expired checks and after a different card settles', async () => {
    const f = heldFixture();
    const { verification } = await f.check() as { verification: string };
    await expect(f.check(verification + 'a')).rejects.toThrow(ConflictException);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60 * 1000);
    try { await expect(f.check(verification)).rejects.toThrow(ConflictException); } finally { now.mockRestore(); }
    f.other.status = 'FAILED';
    await expect(f.check(verification)).rejects.toThrow(ConflictException);
    expect(f.tx.creditRefundRequest.updateMany).not.toHaveBeenCalled();
  });

  it('does not query Stripe for a missing, manual or still in-flight request', async () => {
    const f = heldFixture();
    f.request.status = 'PENDING';
    await expect(f.check()).rejects.toThrow(ConflictException);
    Object.assign(f.request, { status: 'REVIEW', manualReference: 'cash' });
    await expect(f.check()).rejects.toThrow(NotFoundException);
    f.project.creditRefundRequests = [];
    await expect(f.check()).rejects.toThrow(NotFoundException);
    expect(f.stripe.charges.retrieve).not.toHaveBeenCalled();
  });

  it('fails closed if evidence is missing, contradictory or incomplete, including another card', async () => {
    const f = heldFixture();
    const refund = { id: 're_1', amount: 2130, currency: 'usd', charge: 'ch1', created: 100, status: 'pending' };
    f.stripe.refunds.list.mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ data: [], has_more: true });
    await expect(f.check()).rejects.toThrow(ServiceUnavailableException);
    await expect(f.check()).rejects.toThrow(ServiceUnavailableException);
    f.stripe.refunds.list.mockResolvedValueOnce({ data: [refund], has_more: true })
      .mockResolvedValueOnce({ data: [refund], has_more: false });
    await expect(f.check()).rejects.toThrow(ServiceUnavailableException);
    for (const data of [[refund], [{ ...refund, metadata: { creditRefundOperationId: 'op' } }],
      [{ ...refund, metadata: { creditRefundRequestId: 'review', creditRefundOperationId: 'other' } }]]) {
      f.stripe.refunds.list.mockResolvedValueOnce({ data, has_more: false });
      expect(await f.check()).toEqual({ outcome: 'CONFLICT' });
    }
    f.stripe.refunds.list.mockResolvedValueOnce({ data: [], has_more: false })
      .mockResolvedValueOnce({ data: [{ ...refund, charge: 'ch2' }], has_more: false });
    expect(await f.check()).toEqual({ outcome: 'CONFLICT' });
    Object.assign(f.request, { stripeRefundId: 're_unknown' });
    expect(await f.check()).toEqual({ outcome: 'CONFLICT' });
    Object.assign(f.request, { stripeRefundId: null, createdAt: new Date() });
    expect(await f.check()).toEqual({ outcome: 'CONFLICT' });
    expect(f.reconcile).not.toHaveBeenCalled();
    expect(f.tx.creditRefundRequest.updateMany).not.toHaveBeenCalled();
  });

  it('distinguishes two unacknowledged installment refunds sharing a single Stripe charge and operation', async () => {
    const f = heldFixture();
    Object.assign(f.project.payments[1].receipts[0], { stripeChargeId: 'ch1', stripePaymentIntentId: 'pi1' });
    f.stripe.charges.retrieve.mockResolvedValueOnce({
      ...await f.stripe.charges.retrieve('ch1'), amount_captured: 400000, amount_refunded: 4259,
    });
    const data = [f.request, f.other].map(r => ({
      id: 're_' + r.id, charge: 'ch1', currency: 'usd', amount: r.amount.mul(100).toNumber(), status: 'succeeded',
      metadata: { creditRefundRequestId: r.id, creditRefundOperationId: r.operationId },
    }));
    f.stripe.refunds.list.mockResolvedValueOnce({ data, has_more: false });
    f.tx.creditRefundRequest.findUniqueOrThrow = async () => ({ status: 'SUCCEEDED' });
    expect(await f.check()).toEqual({ outcome: 'SUCCEEDED' });
    expect(f.reconcile).toHaveBeenCalledWith(expect.objectContaining({ id: 'ch1' }), data);
    expect(f.stripe.refunds.create).not.toHaveBeenCalled();
  });

  it.each(['pending', 'requires_action', 'canceled', 'failed', 'succeeded'])('uses the ledger for exact %s matches on later pages', async status => {
    const f = heldFixture();
    const item = { id: 're_target', charge: 'ch1', currency: 'usd', amount: 2130, status,
      metadata: { creditRefundRequestId: 'review', creditRefundOperationId: 'op' } };
    if (status === 'succeeded') f.stripe.charges.retrieve.mockResolvedValueOnce({
      ...await f.stripe.charges.retrieve('ch1'), amount_refunded: 2130,
    });
    f.stripe.refunds.list.mockResolvedValueOnce({ data: [{ ...item, id: 're_first', status: 'failed', metadata: {} }], has_more: true })
      .mockResolvedValueOnce({ data: [item], has_more: false });
    const outcome = status === 'succeeded' ? 'SUCCEEDED' : ['pending', 'requires_action'].includes(status) ? 'PENDING' : 'FAILED';
    f.tx.creditRefundRequest.findUniqueOrThrow = async () => ({ status: outcome });
    expect(await f.check()).toEqual({ outcome });
    expect(f.reconcile).toHaveBeenCalledTimes(1);
    expect(f.stripe.refunds.list.mock.calls[1][0].starting_after).toBe('re_first');
    expect(f.tx.eventLog.create).not.toHaveBeenCalled();
  });
});

describe('Disposition of a paid material reduction', () => {
  it('records one private bell notice for the billing account in the transfer transaction, even across receipts', async () => {
    const f = transferFixture();
    f.project.networkBillingPriceT = f.project.totalPayable;
    f.project.dealerNetworkSnapshot = {
      version: 1, payerType: 'ACCOUNT_OWNER', nodes: [{ id: 5 }, { id: 6 }, { id: 7 }],
      billingIndex: 1, billingAccountId: 6, billingTaxRate: '0',
    };
    f.project.payments[1].receipts[0].processingCostSnapshot = {
      version: 1, total: '2000.00', components: { material: '20.00' }, materialSurcharge: '0.00',
    };
    const decision = f.dto();
    await f.service.transferCredit(admin, 2, decision);
    expect(f.tx.creditLot.create).toHaveBeenCalledTimes(2);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith({
      recipientId: 6, actorId: 1, inAppOnly: true, dedupeKey: `account-credit:${decision.version}`,
      message: '+$42.59 · #TEST-ORDER\nWe added this credit to your account after a material adjustment. You can use it on future orders.',
      actionUrl: '/my-balance#account-credit', actionLabel: 'View credit history',
    }, f.tx);
    await expect(f.service.transferCredit(admin, 2, decision)).rejects.toThrow(ConflictException);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
  });

  it('does not notify on unauthorized or failed transfers', async () => {
    const f = transferFixture();
    await expect(f.service.transferCredit(payer, 2, f.dto())).rejects.toThrow(ForbiddenException);
    f.tx.creditLot.create.mockRejectedValueOnce(new Error('Transfer failed'));
    await expect(f.service.transferCredit(admin, 2, f.dto())).rejects.toThrow('Transfer failed');
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });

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
    const f = transferFixture(), p = f.project.payments[0];
    p.netPaidBaseAmount = usd(1915.99);
    p.creditApplied = usd(42.59);
    p.creditUses.push({ id: 'use', lotId: 'source', amount: usd(42.59), lot: { accountId: 7 }, restorations: [] });
    await f.service.transferCredit(admin, 2, f.dto());
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      recipientId: 7, message: expect.stringContaining('+$42.59 · #TEST-ORDER'),
    }), f.tx);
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
