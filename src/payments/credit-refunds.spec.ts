import { ConflictException } from '@nestjs/common';
import { CreditRefundRequest, Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import { recordManualCreditRefund, submitCreditRefunds } from './credit-refunds';
import { reconcileChargeRefunds } from './payment-ledger';
import { attachLedgerStore } from './testing/ledger-store';

const money = (value: number) => new Prisma.Decimal(value);
function fixture() {
  const payments = ['INSTALLMENT', 'DELIVERY', 'EXTRA', 'INSTALLMENT'].map((type, i) => ({
    id: i + 1, type, idEst: 7, status: 'PAID', currency: 'usd', baseAmount: money(100),
    originalBaseAmount: money(100), creditTransferred: money(0), netPaidBaseAmount: money(100),
    refundReviewPending: false, refundCreditAmount: money(0),
  }));
  const request: CreditRefundRequest = {
    id: 'req-1', operationId: 'op', receiptId: 1, estimateId: 7, actorId: 3, amount: money(42.59),
    status: 'RESERVED', lotId: null, manualReference: null, stripeRefundId: null, reason: 'Material reduction',
    createdAt: new Date(), updatedAt: new Date(),
  };
  const requests = [request];
  const lot = { available: money(0), returned: money(0), frozen: false };
  const update = (row: any, data: any) => {
    for (const [key, value] of Object.entries<any>(data)) {
      row[key] = value?.decrement ? row[key].minus(value.decrement)
        : value?.increment ? row[key].plus(value.increment) : value;
    }
    return row;
  };
  const db: any = {
    $queryRaw: jest.fn(),
    $transaction: (fn: any) => fn(db),
    payment: {
      findUniqueOrThrow: ({ where }) => payments.find(p => p.id === where.id),
      update: ({ where, data }) => update(payments.find(p => p.id === where.id), data),
    },
    creditLot: {
      update: ({ data }) => update(lot, data),
      updateMany: ({ data }) => update(lot, data),
    },
    creditRefundRequest: {
      findUniqueOrThrow: async ({ where }) => {
        const r = requests.find(item => item.id === where.id)!;
        return { ...r, receipt: await db.paymentReceipt.findFirst({ where: { id: r.receiptId } }), lot: r.lotId ? lot : null };
      },
      findMany: async ({ where }) => Promise.all(requests.filter(r =>
        where.status.in.includes(r.status) && (!where.operationId || where.operationId === r.operationId) &&
        (where.stripeRefundId !== null || !r.stripeRefundId)).map(r => db.creditRefundRequest.findUniqueOrThrow({ where: { id: r.id } }))),
      update: ({ where, data }) => update(requests.find(r => r.id === where.id), data),
      updateMany: ({ where, data }) => {
        const row = requests.find(r => r.id === where.id && r.status === where.status);
        if (row) Object.assign(row, data, { updatedAt: new Date() });
        return { count: row ? 1 : 0 };
      },
    },
  };
  const ledger = attachLedgerStore(db, () => payments);
  db.paymentReceipt.findUniqueOrThrow = db.paymentReceipt.findFirst;
  const receipts = db.paymentReceipt.findMany;
  db.paymentReceipt.findMany = args => args.where.payment
    ? ledger.receipts.filter(r => args.where.payment.type.in.includes(payments[r.paymentId - 1].type))
    : receipts(args);
  db.paymentRefund.create = async ({ data: { allocations, ...refund } }) => {
    await db.paymentRefund.upsert({ where: { id: refund.id }, create: refund });
    await db.paymentRefundAllocation.create({ data: { refundId: refund.id, ...allocations.create } });
  };
  for (const p of payments) {
    ledger.receipts.push({
      id: p.id, paymentId: p.id, baseAmount: money(100), amount: money(103), surchargeAmount: money(3),
      sourceKey: 'stripe:ch_1:' + p.id, stripeChargeId: p.id === 4 ? 'ch_2' : 'ch_1', stripePaymentIntentId: 'pi_1',
      currency: 'usd', get creditRefundRequests() { return requests.filter(r => r.receiptId === p.id).map(r => ({ ...r })); },
    });
  }
  const refunds: Stripe.Refund[] = [];
  const create = jest.fn(async args => {
    const row = { ...args, created: 1700000000, id: 're_' + args.metadata.creditRefundRequestId, status: 'succeeded', currency: 'usd' };
    refunds.push(row);
    return row;
  });
  const sync = jest.fn(async id => {
    const charge = { id, currency: 'usd', payment_intent: 'pi_1', amount_captured: id === 'ch_1' ? 30900 : 10300 } as Stripe.Charge;
    return reconcileChargeRefunds(db, charge, refunds.filter(r => r.charge === id));
  });
  const run = () => submitCreditRefunds(db, { refunds: { create } } as any, 'op', async id => { await sync(id); });
  return { ...ledger, db, payments, request, requests, lot, remote: refunds, sync, create, run };
}

describe('return an already approved project reduction', () => {
  it('returns $42.59 to the original charge once, with no further discount, surcharge, delivery, or extra return', async () => {
    const f = fixture();
    await f.run(); await f.run(); await f.sync('ch_1');
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.create).toHaveBeenCalledWith({
      amount: 4259, charge: 'ch_1', metadata: { creditRefundRequestId: 'req-1', creditRefundOperationId: 'op' },
    }, expect.objectContaining({ idempotencyKey: 'project-credit-refund:req-1' }));
    expect(f.request).toMatchObject({ status: 'SUCCEEDED', stripeRefundId: 're_req-1' });
    expect(f.refunds).toHaveLength(1);
    expect(f.refunds[0]).toMatchObject({ reviewedAt: expect.any(Date), reviewedById: 3 });
    expect(f.allocations).toHaveLength(1);
    expect(f.allocations[0].baseAmount.toFixed(2)).toBe('42.59');
    expect(f.payments.map(p => p.netPaidBaseAmount.toFixed(2))).toEqual(['57.41', '100.00', '100.00', '100.00']);
    expect(f.payments[0].refundReviewPending).toBe(false);
    expect(f.payments[0].refundCreditAmount.isZero()).toBe(true);
    expect(f.lot.frozen).toBe(false);
  });

  it('keeps each source distinct when two cards funded the same project', async () => {
    const f = fixture();
    f.request.amount = money(21.30);
    f.requests.push({ ...f.request, receiptId: 4, id: 'req-2', amount: money(21.29) });
    await f.run();
    expect(f.remote.map(r => [r.charge, r.amount])).toEqual([['ch_1', 2130], ['ch_2', 2129]]);
    expect(f.requests.map(r => r.status)).toEqual(['SUCCEEDED', 'SUCCEEDED']);
  });

  it('honors a webhook racing the create response and restores lot after a bank reversal once', async () => {
    const f = fixture();
    f.request.lotId = 'lot';
    f.payments[0].creditTransferred = money(42.59);
    f.create.mockImplementationOnce(async args => {
      const row = { ...args, id: 're_1', status: 'pending', currency: 'usd', created: 1700000000 };
      f.remote.push(row);
      expect((await f.sync('ch_1')).newRefundIds).toEqual([]);
      return row;
    });
    await f.run(); await f.run();
    expect(f.request.status).toBe('PENDING');
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.lot.available.toNumber()).toBe(0);
    expect(f.payments[0].netPaidBaseAmount.toNumber()).toBe(100);
    f.remote[0].status = 'succeeded';
    await f.sync('ch_1'); await f.sync('ch_1');
    expect(f.lot.returned.toNumber()).toBe(42.59);
    expect(f.payments[0].creditTransferred.toNumber()).toBe(0);
    f.remote[0].status = 'failed';
    await f.sync('ch_1'); await f.sync('ch_1');
    expect(f.lot.returned.toNumber()).toBe(0);
    expect(f.lot.available.toNumber()).toBe(42.59);
    expect(f.lot.frozen).toBe(false);
    expect(f.payments[0].creditTransferred.toNumber()).toBe(42.59);
    expect(f.payments[0].netPaidBaseAmount.toNumber()).toBe(100);
  });

  it('holds an ambiguous response, retries only with the same key and stops before key expiration', async () => {
    const f = fixture();
    f.create.mockRejectedValue(new Error('network timeout'));
    await f.run(); await f.run();
    expect(f.request.status).toBe('PENDING');
    expect(f.create).toHaveBeenCalledTimes(1);
    f.request.updatedAt = new Date(0);
    await f.run();
    expect(f.create.mock.calls[1]).toEqual(f.create.mock.calls[0]);
    f.request.createdAt = f.request.updatedAt = new Date(0);
    await f.run();
    expect(f.create).toHaveBeenCalledTimes(2);
    expect(f.request.status).toBe('REVIEW');
  });

  it('releases only the definitely rejected reservation', async () => {
    const f = fixture();
    f.request.lotId = 'lot';
    f.create.mockRejectedValue({ type: 'StripeInvalidRequestError', statusCode: 400 });
    await f.run(); await f.run();
    expect(f.request.status).toBe('FAILED');
    expect(f.lot.available.toNumber()).toBe(42.59);
    expect(f.refunds).toHaveLength(0);
  });

  it('does not send after another installment was refunded outside the system', async () => {
    const f = fixture();
    f.remote.push({ id: 'external', currency: 'usd', amount: 4259, charge: 'ch_2', status: 'succeeded', created: 1700000000 } as Stripe.Refund);
    await f.run();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.request.status).toBe('FAILED');
    expect(f.lot.frozen).toBe(true);
    expect(f.payments[3].refundReviewPending).toBe(true);
  });

  it('does not hold material credit for a separate delivery refund', async () => {
    const f = fixture();
    f.receipts[3].paymentId = 2;
    f.remote.push({ id: 'delivery', currency: 'usd', amount: 4259, charge: 'ch_2', status: 'succeeded', created: 1700000000 } as Stripe.Refund);
    expect((await f.sync('ch_2')).newRefundIds).toEqual(['delivery']);
    expect(f.request.status).toBe('RESERVED');
    expect(f.lot.frozen).toBe(false);
    expect(f.payments[1].refundReviewPending).toBe(true);
  });

  it('holds a conflicting known Stripe ID for review instead of approving another amount', async () => {
    const f = fixture();
    f.request.status = 'PENDING';
    f.request.stripeRefundId = 're_mismatch';
    f.remote.push({ id: 're_mismatch', currency: 'usd', amount: 300, charge: 'ch_1', status: 'succeeded', created: 1700000000 } as Stripe.Refund);
    expect((await f.sync('ch_1')).newRefundIds).toEqual(['re_mismatch']);
    expect(f.request.status).toBe('REVIEW');
    expect(f.refunds[0].reviewedAt).toBeNull();
    expect(f.lot.frozen).toBe(true);
  });

  it('reconciles a timeout by metadata before resending, even if Stripe completed before the response arrived', async () => {
    const f = fixture();
    f.create.mockImplementationOnce(async args => {
      f.remote.push({ ...args, id: 're_1', status: 'succeeded', currency: 'usd', created: 1700000000 });
      throw new Error('response dropped');
    });
    await f.run(); await f.run();
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.request.status).toBe('SUCCEEDED');
    expect(f.lot.frozen).toBe(false);
  });

  it('never auto-reviews a mismatched amount even with matching metadata', async () => {
    const f = fixture();
    f.request.status = 'PENDING';
    f.remote.push({ id: 'external', currency: 'usd', amount: 4258, charge: 'ch_1', status: 'succeeded', created: 1700000000,
      metadata: { creditRefundRequestId: f.request.id, creditRefundOperationId: f.request.operationId } } as unknown as Stripe.Refund);
    expect((await f.sync('ch_1')).newRefundIds).toEqual(['external']);
    expect(f.request.status).toBe('REVIEW');
    expect(f.refunds[0].reviewedAt).toBeNull();
    expect(f.lot.frozen).toBe(true);
  });

  it('requires an original manual source and a reference and never creates a Stripe refund for it', async () => {
    const f = fixture();
    const record = () => recordManualCreditRefund(f.db, f.request);
    f.request.manualReference = 'bank receipt 78';
    await expect(record()).rejects.toThrow(ConflictException);
    Object.assign(f.receipts[0], { sourceKey: 'manual:abc', stripeChargeId: null, stripePaymentIntentId: null });
    f.request.manualReference = ' ';
    await expect(record()).rejects.toThrow(ConflictException);
    f.request.manualReference = 'bank receipt 78';
    await record();
    expect(f.request.status).toBe('SUCCEEDED');
    expect(f.refunds[0]).toMatchObject({ id: 'manual:req-1', reviewNote: expect.stringContaining('bank receipt 78') });
    expect(f.payments[0].netPaidBaseAmount.toFixed(2)).toBe('57.41');
    expect(f.create).not.toHaveBeenCalled();
  });
});
