// Run on the disposable schema with node scripts/test-company-profits-mysql.cjs --credit.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const charges = new Map();
const refunds = [];
const notifications = [];
const adminNotices = [];
const refundAttempts = [];
const timeouts = new Set();

function recordStripeSuccess(data) {
  const id = 're_credit_' + refunds.length;
  const charge = charges.get(data.charge);
  const refund = { ...data, id, payment_intent: charge.payment_intent,
    created: 1800000000 + refunds.length, currency: 'usd', status: 'succeeded',
    balance_transaction: { id: 'txn_' + id, fee: 0, currency: 'usd' } };
  refunds.push(refund);
  charge.amount_refunded += data.amount;
  charge.refunded = charge.amount_refunded === charge.amount;
  return refund;
}

exports.paymentRoutes = function paymentRoutes(db) {
  const { PaymentsController } = require('../src/payments/payments.controller');
  const { PaymentsService } = require('../src/payments/payments.service');
  const service = new PaymentsService(db, { get: () => 'sk_test_fixture' }, {}, {
    createAndSend: async message => notifications.push(message),
    createAndSendToRoles: async (roles, message) => { adminNotices.push({ roles, ...message }); return []; },
  });
  service.stripe = {
    charges: { retrieve: async id => { assert(charges.has(id)); return charges.get(id); } },
    refunds: {
      list: async ({ charge }) => ({ data: refunds.filter(r => r.charge === charge), has_more: false }),
      create: async data => {
        refundAttempts.push(data);
        if (timeouts.has(data.charge)) throw new Error('Simulated network timeout');
        return recordStripeSuccess(data);
      },
    },
  };
  return { controllers: [PaymentsController], providers: [{ provide: PaymentsService, useValue: service }] };
};

// Let the real refund worker retire an ambiguous request. The check and resolution
// endpoints may inspect Stripe again, but neither may create another refund.
async function createReview({ db, http, service, payment, order, path, project, lot }, amount) {
  const attempts = refundAttempts.length;
  const chargeId = payment.charge.id;
  const receiptId = lot?.receiptId ?? project.sources[0].receiptId;
  timeouts.add(chargeId);
  try {
    await http.post(path + '/refund').set('fixture-actor', 'admin').send({
      version: project.version, reason: 'Ambiguous refund',
      allocations: [{ receiptId, lotId: lot?.id, amount }],
    }).expect(201);
  } finally {
    timeouts.delete(chargeId);
  }
  assert.equal(refundAttempts.length, attempts + 1);
  const id = refundAttempts[attempts].metadata.creditRefundRequestId;
  const request = () => db.creditRefundRequest.findUniqueOrThrow({ where: { id } });
  assert.equal((await request()).status, 'PENDING');
  const old = new Date(Date.now() - 30 * 3600000);
  await db.creditRefundRequest.update({ where: { id }, data: { createdAt: old, updatedAt: old } });
  await service.reconcileCreditRefunds();
  const held = await request();
  assert.equal(held.status, 'REVIEW');
  assert.equal(held.stripeRefundId, null);
  const notice = adminNotices.find(message => message.dedupeKey === 'credit-refund-review:' + id);
  assert.deepEqual(notice?.roles, ['admin']);
  assert.equal(notice.inAppOnly, true);
  assert.equal(notice.actionUrl, '/orders/' + order.order.id + '#refund-review');
  return { id, receiptId, request, attempts, chargeId, endpoint: path + '/refunds/' + id };
}

async function verifyReviewRelease(fixture) {
  const { db, http, users, payment, order, entries, path, lot } = fixture;
  const estimateId = order.estimate.id;
  const before = await entries(payment);
  const { id, receiptId, request, attempts, chargeId, endpoint } = await createReview(fixture, 42.59);
  // A separate external refund may have put the lot on hold until the last
  // pending review is settled. The hold itself must not deadlock the review.
  if (lot) await db.creditLot.update({ where: { id: lot.id }, data: { frozen: true } });
  const read = async actor => (await http.get(path).set('fixture-actor', actor).expect(200)).body;
  const blocked = await read('admin');
  assert.equal(blocked.project.canTransfer, false);
  assert.equal(blocked.project.pending, '42.59');
  assert.equal(blocked.project.review, true);
  assert.equal(blocked.project.reviews.length, 1);
  const review = blocked.project.reviews[0];
  assert.equal(review.id, id);
  assert.equal(review.receiptId, receiptId);
  assert.equal(review.fromCredit, Boolean(lot));
  assert.equal(review.amount, '42.59');
  assert.equal(blocked.account.available, '0.00');
  assert.equal(blocked.account.reserved, lot ? '42.59' : '0.00');
  assert.equal((await read('dealer')).project, null);
  const post = (actor, action, body) => http.post(endpoint + '/' + action).set('fixture-actor', actor).send(body);
  const check = async actor => {
    const { body } = await post(actor, 'check', {}).expect(201);
    assert.equal(body.outcome, 'NOT_FOUND');
    assert.equal(body.summary.project.pending, '42.59');
    assert(body.verification);
    return body.verification;
  };
  for (const actor of ['dealer', 'client', 'partnerB', 'tech']) {
    await post(actor, 'check', {}).expect(403);
    await post(actor, 'resolve', {}).expect(403);
  }
  await check('admin');
  if (lot) assert.equal((await db.creditLot.findUniqueOrThrow({ where: { id: lot.id } })).frozen, true);
  const reason = 'Verified absence with Stripe support';
  const resolve = (actor, verification, extra = {}) => post(actor, 'resolve', { verification, reason, confirmed: true, ...extra });
  const first = await check('admin');
  await resolve('admin2', first).expect(409);
  await resolve('admin', first, { reason: '  ' }).expect(400);
  await resolve('admin', first, { confirmed: 'false' }).expect(400);
  assert.equal((await request()).status, 'REVIEW');
  const second = await check('admin2');
  const results = await Promise.all([resolve('admin', first), resolve('admin2', second)]);
  assert(results.some(r => r.status === 201 && r.body.outcome === 'RELEASED'));
  assert(results.every(r => r.status === 409 || (r.status === 201 && r.body.outcome === 'RELEASED')));
  const stale = await resolve('admin', first);
  assert(stale.status === 409 || (stale.status === 201 && stale.body.outcome === 'RELEASED'));
  assert.equal((await request()).status, 'RELEASED');
  const audit = await db.eventLog.findMany({ where: { action: 'CREDIT_REFUND_RELEASED', entityType: 'PaymentReceipt',
    entityId: receiptId, message: { contains: id } } });
  assert.equal(audit.length, 1);
  assert([users.admin.id, users.admin2.id].includes(audit[0].userId));
  assert(audit[0].message.includes('42.59') && audit[0].message.includes(reason));
  const released = await read('admin');
  assert.equal(released.project.review, false);
  assert.equal(released.project.pending, '0.00');
  assert.equal(released.project.excess, lot ? '0.00' : '42.59');
  assert.equal(released.project.canTransfer, !lot);
  assert.equal(released.account.available, lot ? '42.59' : '0.00');
  assert.equal(released.account.reserved, '0.00');
  if (lot) {
    assert.equal((await db.creditLot.findUniqueOrThrow({ where: { id: lot.id } })).frozen, false);
    assert.equal(released.account.entries.find(row => row.id === id).kind, 'REFUND_RELEASED');
  }
  assert.equal(await db.creditLot.count({ where: { estimateId } }), lot ? 1 : 0);
  assert.equal(refundAttempts.length, attempts + 1);
  assert.equal(await db.paymentRefund.count({ where: { stripeChargeId: chargeId } }), 0);
  assert.deepEqual(await entries(payment), before);
  console.log('PASS concurrent admins resolve one unprocessed ' + (lot ? 'account credit' : 'overpayment') +
    ' refund without a second dispatch, duplicate balance or profit change');
  return released.project;
}

async function verifyLateSuccess(fixture) {
  const { db, http, path, lot } = fixture;
  const { id, receiptId, request, attempts, chargeId, endpoint } = await createReview(fixture, 10);
  const { body } = await http.post(endpoint + '/check').set('fixture-actor', 'admin').send({}).expect(201);
  assert.equal(body.outcome, 'NOT_FOUND');
  assert(body.verification);
  // The original timed-out attempt becomes visible after the admin's first check.
  const refund = recordStripeSuccess(refundAttempts[attempts]);
  const resolve = () => http.post(endpoint + '/resolve').set('fixture-actor', 'admin').send({
    verification: body.verification, reason: 'No refund on initial check', confirmed: true,
  });
  assert.equal((await resolve().expect(201)).body.outcome, 'SUCCEEDED');
  const stale = await resolve();
  assert(stale.status === 409 || (stale.status === 201 && stale.body.outcome === 'SUCCEEDED'));
  const final = await request();
  assert.equal(final.status, 'SUCCEEDED');
  assert.equal(final.stripeRefundId, refund.id);
  assert.equal(refundAttempts.length, attempts + 1);
  assert.equal(await db.eventLog.count({ where: { action: 'CREDIT_REFUND_RELEASED', entityType: 'PaymentReceipt',
    entityId: receiptId, message: { contains: id } } }), 0);
  const results = await db.paymentRefund.findMany({ where: { stripeChargeId: chargeId }, include: { allocations: true } });
  assert.equal(results.length, 1);
  assert.equal(results[0].id, refund.id);
  assert.equal(results[0].status, 'succeeded');
  assert.equal(results[0].allocations.length, 1);
  assert.equal(results[0].allocations[0].receiptId, receiptId);
  assert.equal(results[0].allocations[0].baseAmount.toFixed(2), '10.00');
  const stored = await db.creditLot.findUniqueOrThrow({ where: { id: lot.id } });
  assert.equal(stored.returned.toFixed(2), '10.00');
  assert.equal(stored.available.toFixed(2), '32.59');
  const { project, account } = (await http.get(path).set('fixture-actor', 'admin').expect(200)).body;
  assert.equal(project.pending, '0.00');
  assert.equal(project.transferred, '32.59');
  assert.equal(project.excess, '0.00');
  assert.equal(account.available, '32.59');
  assert.equal(account.reserved, '0.00');
  console.log('PASS Stripe success between check and resolution consumes the reserved credit exactly once');
}

exports.run = async ({ app, db, http, users, cutoff, createOrder, makeCharge, run, capture, entries }) => {
  const service = app.get(require('../src/payments/payments.service').PaymentsService);
  const { Prisma } = require('@prisma/client');
  const { refreshCompanyProfitBatch } = require('../src/company-profits/company-profit-recovery');
  const { reserveAccountCredit, consumeAccountCredit } = require('../src/payments/account-credit');
  const { synchronizeScheduleChanges, buildPaymentSchedule, scheduleInclude } = require('../src/payment-plans/payment-schedule');
  await db.user.update({ where: { id: users.dealer.id }, data: { dealerMode: 'EXTERNAL' } });
  await http.post('/company-profits/plans/accounts').set('fixture-actor', 'admin').send({
    yadrielUserId: users.yadriel.id, anthonyUserId: users.anthony.id, requestKey: randomUUID(),
  }).expect(201);

  // Two installments collected by one charge. The PO becomes known after the sale is reduced.
  for (const existing of [false, true]) {
    const name = existing ? 'CREDIT-EXISTING' : 'CREDIT-TRANSFER';
    const original = '3917.16', revised = '3874.57', credit = '42.59';
    const order = await createOrder(name, { material: original, sale: original, rate: original, real: null });
    const estimateId = order.estimate.id;
    await db.estimate.update({ where: { id: estimateId },
      data: { dealerModeSnapshot: 'EXTERNAL', dealerEarningsPlanSnapshot: Prisma.DbNull } });
    await db.order.update({ where: { id: order.order.id }, data: { dealerModeSnapshot: 'EXTERNAL' } });
    const payment = await makeCharge(order, name, cutoff, [
      { parts: { material: '1958.58' } }, { parts: { material: '1958.58' } },
    ], 11390);
    charges.set(payment.charge.id, { ...payment.charge, amount: payment.charge.amount_captured, amount_refunded: 0,
      disputed: false, refunded: false });
    await run(order, payment);
    await db.$transaction(async tx => {
      const revision = await tx.materialRevision.create({ data: {
        estimateId, version: 1, status: 'APPLIED', activeSlot: null, createdById: users.admin.id,
        baseHash: 'a'.repeat(64), reason: 'Approved reduction', items: [], appliedAt: cutoff,
        originalSummary: { material: original }, revisedSummary: { material: revised },
      } });
      await tx.estimate.update({ where: { id: estimateId }, data: {
        totalPayable: revised, customerTotalPayable: revised, rateT: revised, priceT: revised, customerPriceT: revised,
      } });
      await tx.order.update({ where: { id: order.order.id }, data: {
        amount: revised, saleSubtotal: revised, price: revised, rate: revised, rateReal: '2638.88',
      } });
      await synchronizeScheduleChanges(tx, estimateId, { approvedMaterialRevision: true, materialRevisionId: revision.id });
    });
    await run(order);
    const pending = await capture(payment);
    assert.equal(pending.status, 'PROVISIONAL');
    assert.match(pending.reason, /MATERIAL_REVIEW/);
    const path = '/payments/estimates/' + estimateId + '/credit';
    const review = () => http.post('/company-profits/review/' + estimateId).set('fixture-actor', 'admin').expect(201);
    const { project } = (await http.get(path).set('fixture-actor', 'admin').expect(200)).body;
    assert.equal(project.excess, credit);
    assert.equal(project.canTransfer, true);
    if (existing) {
      // A transfer recorded before the fix still has a provisional profit entry.
      const paymentId = payment.payments[1].id;
      const receipt = await db.paymentReceipt.findFirstOrThrow({ where: { paymentId } });
      await db.$transaction([
        db.creditLot.create({ data: { estimateId, accountId: users.dealer.id, receiptId: receipt.id,
          actorId: users.admin.id, reason: 'Previously transferred', amount: credit, available: credit } }),
        db.payment.update({ where: { id: paymentId }, data: { creditTransferred: credit } }),
      ]);
      await refreshCompanyProfitBatch(db);
    } else {
      const restored = await verifyReviewRelease({ db, http, users, service, payment, order, entries, path, project });
      const transfer = actor => http.post(path + '/transfer').set('fixture-actor', actor)
        .send({ version: restored.version, reason: 'Approved reduction' });
      await transfer('dealer').expect(403);
      const result = (await transfer('admin').expect(201)).body;
      assert.equal(result.account.available, credit);
      assert.equal(result.project.transferred, credit);
      assert.equal(result.project.excess, '0.00');
      await transfer('admin').expect(409);
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].recipientId, users.dealer.id);
    }
    const current = await capture(payment);
    assert.equal(current.status, 'SETTLED', current.reason);
    assert.equal(current.evidence.materialCreditTransferred, credit);
    assert.equal(current.evidence.materialPrincipal, revised);
    assert.equal(current.evidence.companyMaterialBeforeFees, '1235.69');
    assert.equal(current.material.toFixed(2), '1121.79');
    assert.equal(current.dealer.plus(current.subdealer).toFixed(2), '0.00');
    assert.equal(current.impactPlus.plus(current.yadriel).plus(current.anthony).toFixed(2), '1121.79');
    for (const [part, share] of [[current.impactPlus, '0.50'], [current.yadriel, '0.25'], [current.anthony, '0.25']])
      assert(part.minus(current.material.mul(share)).abs().lte('0.01'));
    const journal = await entries(payment);
    await review();
    await run(order, payment);
    assert.deepEqual(await entries(payment), journal);
    const estimate = await db.estimate.findUniqueOrThrow({ where: { id: estimateId }, include: scheduleInclude });
    const schedule = buildPaymentSchedule(estimate);
    assert.equal(estimate.materialProcessingCost.toFixed(2), '113.90');
    assert.equal(schedule.paid, revised);
    assert.equal(schedule.balance, '0.00');
    assert.equal(schedule.creditBalance, '0.00');
    assert.equal(await db.creditLot.count({ where: { estimateId } }), 1);
    console.log('PASS ' + name + ' recognized $1121.79 once, retained fee and account credit, zero project balance');
    const lot = await db.creditLot.findFirstOrThrow({ where: { estimateId } });
    if (existing) {
      const next = await createOrder('CREDIT-SPENT');
      await db.$transaction(async tx => {
        const target = await tx.payment.create({ data: { idEst: next.estimate.id, userId: users.dealer.id,
          type: 'INSTALLMENT', sequence: 1, amount: 0, baseAmount: 0, creditReserved: credit, status: 'PAID' } });
        await reserveAccountCredit(tx, next.estimate.id, [target], [{ accountCreditApplied: lot.available }], [lot]);
        await consumeAccountCredit(tx, target, null);
      });
      await review();
      assert.deepEqual(await entries(payment), journal);
      console.log('PASS using the credit on a later estimate does not change the source earnings');
    } else {
      const latest = await http.get(path).set('fixture-actor', 'admin').expect(200);
      await verifyReviewRelease({ db, http, users, service, payment, order, entries, path, project: latest.body.project, lot });
      for (const [amount, remaining] of [[10, '32.59'], [32.59, '0.00']]) {
        const { project } = (await http.get(path).set('fixture-actor', 'admin').expect(200)).body;
        if (amount === 10) {
          await verifyLateSuccess({ db, http, service, payment, order, path, project, lot });
        } else {
          await http.post(path + '/refund').set('fixture-actor', 'admin').send({
            version: project.version, reason: 'Return unused credit',
            allocations: [{ receiptId: lot.receiptId, lotId: lot.id, amount }],
          }).expect(201);
        }
        await review();
        const after = await capture(payment);
        assert.equal(after.status, 'SETTLED', after.reason);
        assert.equal(after.evidence.materialCreditTransferred ?? '0.00', remaining);
        assert.equal(after.evidence.materialPrincipal, revised);
        for (const key of ['material', 'impactPlus', 'yadriel', 'anthony'])
          assert.equal(after[key].toFixed(2), current[key].toFixed(2));
      }
      console.log('PASS partial and full credit refunds leave each share unchanged');
    }
  }
};
