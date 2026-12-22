// Run on the disposable schema with node scripts/test-company-profits-mysql.cjs --credit.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const charges = new Map();
const refunds = [];
const notifications = [];

exports.paymentRoutes = function paymentRoutes(db) {
  const { PaymentsController } = require('../src/payments/payments.controller');
  const { PaymentsService } = require('../src/payments/payments.service');
  const service = new PaymentsService(db, { get: () => 'sk_test_fixture' }, {}, {
    createAndSend: async message => notifications.push(message),
  });
  service.stripe = {
    charges: { retrieve: async id => { assert(charges.has(id)); return charges.get(id); } },
    refunds: {
      list: async ({ charge }) => ({ data: refunds.filter(r => r.charge === charge), has_more: false }),
      create: async data => {
        const id = 're_credit_' + refunds.length;
        const refund = { ...data, id, created: 1800000000 + refunds.length, currency: 'usd', status: 'succeeded',
          balance_transaction: { id: 'txn_' + id, fee: 0, currency: 'usd' } };
        refunds.push(refund);
        return refund;
      },
    },
  };
  return { controllers: [PaymentsController], providers: [{ provide: PaymentsService, useValue: service }] };
};

exports.run = async ({ db, http, users, cutoff, createOrder, makeCharge, run, capture, entries }) => {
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
    charges.set(payment.charge.id, payment.charge);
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
      const transfer = actor => http.post(path + '/transfer').set('fixture-actor', actor)
        .send({ version: project.version, reason: 'Approved reduction' });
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
      for (const [amount, remaining] of [[10, '32.59'], [32.59, '0.00']]) {
        const { project } = (await http.get(path).set('fixture-actor', 'admin').expect(200)).body;
        await http.post(path + '/refund').set('fixture-actor', 'admin').send({
          version: project.version, reason: 'Return unused credit',
          allocations: [{ receiptId: lot.receiptId, lotId: lot.id, amount }],
        }).expect(201);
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
