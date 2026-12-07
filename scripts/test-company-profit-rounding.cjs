// Exercises the real reconciliation transaction using the runner's disposable MySQL schema.
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const Decimal = require('decimal.js');

const cash = cents => new Decimal(cents).div(100).toFixed(2);
const cents = amount => new Decimal(amount).mul(100).toNumber();
const fields = ['material', 'impactPlus', 'yadriel', 'anthony', 'dealer', 'installation', 'subdealer'];
const shares = row => [row.impactPlus, row.yadriel, row.anthony].map(cents);
const totals = rows => rows.reduce((sum, row) => shares(row).map((value, i) => value + sum[i]), [0, 0, 0]);

async function worker(payload) {
  // Child process starts a separate client with no prior module state or connections.
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.protocol, 'mysql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/impact_split_test_[0-9a-f]{32}$/);
  require('ts-node/register/transpile-only');
  require('tsconfig-paths/register');
  const { PrismaClient } = require('@prisma/client');
  const { reconcileCompanyProfit } = require('../src/company-profits/company-profit-ledger');
  const db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  try {
    assert.equal((await db.$queryRaw`SELECT DATABASE() AS name`)[0].name, url.pathname.slice(1));
    await Promise.all(payload.map(({ estimateId, stripeChargeId, effectiveAt }) =>
      db.$transaction(tx => reconcileCompanyProfit(tx, estimateId, {
        stripeChargeId, effectiveAt: new Date(effectiveAt),
      }), { maxWait: 30000, timeout: 30000 })));
  } finally { await db.$disconnect(); }
}

function restartAndProcess(items) {
  const payload = items.map(({ order, item }) => ({ estimateId: order.estimate.id, ...item.descriptor }));
  return promisify(execFile)(process.execPath, [__filename, '--worker', JSON.stringify(payload)]);
}

async function run({ db, http, users, cutoff, createOrder, makeCharge, reviewedRefund, run: reconcile, capture, entries, migrate }) {
  const accounts = { yadrielUserId: users.yadriel.id, anthonyUserId: users.anthony.id };
  const when = seconds => new Date(+cutoff + seconds * 1000);
  const base = await db.companyProfitPlan.create({ data: { version: 1, enabled: true, validatedAt: cutoff,
    effectiveAt: cutoff, ...accounts } });
  await db.companyProfitEnrollment.update({ where: { id: 1 }, data: { firstConfirmedPlanId: base.id } });
  const sale = gross => ({ sale: cash(gross), material: cash(gross), rate: '0.00' });
  const charge = (order, name, gross, sec) =>
    makeCharge(order, name, when(sec), [{ parts: { material: cash(gross) } }]);
  async function prepare(name, gross, sec) {
    const order = await createOrder('RND-' + name, sale(gross));
    return { order, item: await charge(order, name, gross, sec) };
  }
  const book = ({ order, item }) => reconcile(order, item);
  const readRows = batch => Promise.all(batch.map(({ item }) => capture(item)));
  const post = (path, body) => http.post('/company-profits/' + path).set('fixture-actor', 'admin').send(body);

  const expenseQuery = { include: { allocations: { orderBy: { beneficiary: 'asc' } } } };
  const historicExpense = await db.companyProfitExpense.create({ ...expenseQuery, data: {
    date: cutoff, scope: 'AUTHENTIC', concept: 'Pre-upgrade expense', amount: '0.01',
    impactPlusAmount: '0.00', authenticAmount: '0.01', recordedById: users.admin.id, requestKey: randomUUID(),
    allocations: { create: [
      { beneficiary: 'YADRIEL', userId: accounts.yadrielUserId, amount: '0.01' },
      { beneficiary: 'ANTHONY', userId: accounts.anthonyUserId, amount: '0.00' },
    ] },
  } });
  const legacy = [];
  for (let n = 0; n < 4; ++n) {
    const record = await prepare('old' + n, 6, n + 1);
    await book(record);
    assert.deepEqual(shares(await capture(record.item)), [2, 1, 0], 'Old rule booked the odd cents to Impact and Yadriel');
    legacy.push({ ...record, journal: await entries(record.item), snapshot: await capture(record.item) });
  }
  const legacyCorrection = await prepare('old-cost-correction', 6, 6);
  await book(legacyCorrection);
  const oldHigh = await capture(legacyCorrection.item);
  assert.deepEqual(shares(oldHigh), [2, 1, 0]);
  await db.order.update({ where: { id: legacyCorrection.order.order.id }, data: { rateReal: '0.02' } });
  await reconcile(legacyCorrection.order);
  const oldLow = await capture(legacyCorrection.item);
  assert.deepEqual(shares(oldLow), [1, 1, 0]);
  const oldLowJournal = await entries(legacyCorrection.item);
  assert.equal(oldLowJournal.length, 2);
  // Legacy rounding was cumulative within the order. The second receipt therefore began
  // at an odd material offset, even though its isolated four-cent target looks perfectly even.
  const legacyAbonos = await createOrder('RND-historical-installments', sale(10));
  const opening = await charge(legacyAbonos, 'legacy-opening', 2, 7);
  await reconcile(legacyAbonos, opening);
  const remainder = await charge(legacyAbonos, 'legacy-remainder', 8, 8);
  await reconcile(legacyAbonos, remainder);
  const openingJournal = await entries(opening);
  const remainderJournal = await entries(remainder);
  assert.deepEqual(shares(await capture(opening)), [1, 0, 0]);
  assert.deepEqual(shares(await capture(remainder)), [2, 1, 1]);
  const legacyChangedPrefix = await createOrder('RND-prefix-changed', sale(10));
  const priorOpening = await charge(legacyChangedPrefix, 'old-offset-opening', 2, 7);
  await reconcile(legacyChangedPrefix, priorOpening);
  const priorRemainder = await charge(legacyChangedPrefix, 'old-offset-remainder', 8, 8);
  await reconcile(legacyChangedPrefix, priorRemainder);
  const stableRemainder = await entries(priorRemainder);
  await reviewedRefund(legacyChangedPrefix, priorOpening, 're_round_old_prefix_pre_upgrade', 2);
  assert.deepEqual(shares(await capture(priorOpening)), [0, 0, 0]);
  assert.deepEqual(shares(await capture(priorRemainder)), [2, 1, 1]);
  assert.deepEqual(await entries(priorRemainder), stableRemainder);
  // Imported legacy figures that cannot be reproduced from the frozen rule. Use a
  // different account pair to test its fallback without tainting the verified opening.
  const importedTerms = { yadrielUserId: users.future1.id, anthonyUserId: users.future2.id,
    materialImpactBps: 0, authenticYadrielBps: 5000 };
  const importedPlan = await db.companyProfitPlan.create({ data: { version: 92, enabled: false,
    effectiveAt: cutoff, validatedAt: cutoff, ...importedTerms } });
  const bindImported = ({ order }) => db.companyProfitOrder.create({ data: {
    estimateId: order.estimate.id, planId: importedPlan.id, planVersion: importedPlan.version,
    effectiveAt: cutoff, dealerUserId: users.dealer.id, ...importedTerms,
  } });
  const imported = await prepare('imported-uncertain', 8, 9);
  await bindImported(imported);
  await book(imported);
  await db.$transaction([
    db.companyProfitCapture.update({ where: { stripeChargeId: imported.item.charge.id }, data: { yadriel: '0.01', anthony: '0.03' } }),
    db.companyProfitEntry.updateMany({ where: { stripeChargeId: imported.item.charge.id }, data: { yadriel: '0.01', anthony: '0.03' } }),
  ]);
  const importedJournal = await entries(imported.item);
  migrate();
  assert.deepEqual(await db.companyProfitExpense.findUniqueOrThrow({ where: { id: historicExpense.id },
    ...expenseQuery }), historicExpense);
  for (const record of legacy) {
    await book(record);
    assert.deepEqual(await entries(record.item), record.journal);
    assert.deepEqual(await capture(record.item), record.snapshot);
  }
  await reconcile(legacyAbonos, remainder);
  assert.deepEqual(await entries(opening), openingJournal);
  assert.deepEqual(await entries(remainder), remainderJournal);
  console.log('PASS rounding migration and old webhooks leave six historical receipts and their entries intact');

  const probes = [];
  const roundingState = () => db.companyProfitRoundingState.findMany({ orderBy: { scope: 'asc' } });
  for (let n = 0; n < 4; ++n) {
    const record = await prepare('probe' + n, 6, 10 + n);
    await book(record);
    probes.push(record);
    const [i, y, a] = totals(await readRows(probes));
    assert(Math.abs(i - y - a) <= 1 && Math.abs(y - a) <= 1, 'New flow remains balanced despite a historical bias of several cents');
    if (n === 1) {
      const prior = await roundingState();
      const outer = prior.find(row => row.scope === 'MATERIAL');
      assert.equal(outer.newBias, 0n);
      assert(outer.historicalBias > 0n, 'A new tied award would favor Authentic after two interleaved orders');
      await db.order.update({ where: { id: legacyCorrection.order.order.id }, data: { rateReal: '0.00' } });
      await book(legacyCorrection);
      assert.deepEqual(shares(await capture(legacyCorrection.item)), shares(oldHigh), 'The pre-upgrade third material cent belongs to Impact');
      const restored = await entries(legacyCorrection.item);
      assert.deepEqual(restored.slice(0, 2), oldLowJournal);
      assert.equal(restored.length, 3);
      for (const key of fields) assert.equal(cents(restored[1][key]) + cents(restored[2][key]), 0);
      const after = await roundingState();
      assert.deepEqual(after.map(r => [r.scope, r.newBias]), prior.map(r => [r.scope, r.newBias]));
      assert.equal(after.find(r => r.scope === 'MATERIAL').historicalBias, outer.historicalBias + 1n);
      await book(legacyCorrection);
      assert.deepEqual(await entries(legacyCorrection.item), restored);
      assert.deepEqual(await roundingState(), after);
    }
  }
  assert.deepEqual(shares(await capture(probes[0].item)), [1, 1, 1], 'Historical outer tie favors Authentic');
  assert.deepEqual(shares(await capture(probes[1].item)), [2, 0, 1], 'Historical inner tie favors Anthony');
  assert.deepEqual(shares(await capture(probes[2].item)), [1, 1, 1], 'The next genuinely new odd cent still goes to Authentic');
  console.log('PASS pre-migration 3 → 2 and post-migration 2 → 3 restores Impact without advancing new rounding or duplicating a revision');
  console.log('PASS historical bias breaks ties independently; every forward prefix stays within one cent at both levels');

  const even = await prepare('even', 8, 20);
  await book(even);
  assert.deepEqual(shares(await capture(even.item)), [2, 1, 1]);
  const batch = [];
  for (let n = 0; n < 16; ++n) batch.push(await prepare('concurrent' + n, 6, 30 + n));
  // Two independent processes share one duplicate receipt while booking distinct orders.
  await Promise.all([restartAndProcess(batch.slice(0, 8)), restartAndProcess(batch.slice(7))]);
  const rows = await readRows(batch);
  for (const row of rows) {
    assert.equal(cents(row.material), 3);
    assert.equal(cents(row.dealer), 3);
    assert.equal(shares(row).reduce((a, b) => a + b), 3);
  }
  assert.deepEqual(totals(rows), [24, 12, 12]);
  const initialJournals = await Promise.all(batch.map(({ item }) => entries(item)));
  assert(initialJournals.every(journal => journal.length === 1));
  await restartAndProcess(batch.slice(5, 9));
  assert.deepEqual(await Promise.all(batch.map(({ item }) => entries(item))), initialJournals);
  console.log('PASS equal even split, sixteen simultaneous odd awards in two processes, restart and duplicate receipt delivery');

  const expense = { scope: 'AUTHENTIC', amount: '0.01', concept: 'Separate expense rounding', date: '2026-12-07' };
  const preview = async () => (await post('expenses/preview', expense).expect(201)).body;
  const beforeExpense = await preview();
  assert.equal(beforeExpense.oddCentBeneficiary, 'YADRIEL', 'Migration preserves historical expenses and initializes new expense rounding independently');
  const first = await prepare('interleave1', 4, 50);
  await book(first);
  assert.deepEqual((await preview()).allocations, beforeExpense.allocations, 'Profit award cannot alter an expense preview');
  const saved = (await post('expenses', { ...expense, expectedYadrielUserId: accounts.yadrielUserId,
    expectedAnthonyUserId: accounts.anthonyUserId, expectedOddCentBeneficiary: beforeExpense.oddCentBeneficiary,
    requestKey: randomUUID() }).expect(201)).body;
  assert.deepEqual(saved.allocations.map(a => [a.beneficiary, a.amount]).sort(),
    beforeExpense.allocations.map(a => [a.beneficiary, a.amount]).sort());
  await post('payouts', { beneficiary: 'YADRIEL', userId: users.yadriel.id, amount: '0.01',
    reference: 'Separate manual payment', requestKey: randomUUID() }).expect(201);
  const second = await prepare('interleave2', 4, 51);
  await book(second);
  assert.deepEqual(totals(await readRows([first, second])), [2, 1, 1], 'Expense and payout cannot advance profit rounding');
  console.log('PASS interleaved odd expense and manual payout leave the earnings series independent');

  const installment = await createOrder('RND-installment', sale(12));
  const initial = await charge(installment, 'installment1', 6, 60);
  await reconcile(installment, initial);
  const original = await entries(initial);
  const later = await charge(installment, 'installment2', 6, 61);
  await reconcile(installment, later);
  assert.deepEqual(await entries(initial), original);
  const untouched = await entries(later);
  await reviewedRefund(installment, initial, 're_round_first', 6);
  const reversed = await entries(initial);
  assert.equal(reversed.length, 2);
  for (const key of fields) {
    assert.equal(cents(reversed[0][key]) + cents(reversed[1][key]), 0, key + ' exact reversal on original receipt');
    assert.equal(cents((await capture(initial))[key]), 0);
  }
  assert.deepEqual(await entries(later), untouched, 'A refund cannot reassign a neighboring installment');
  await reviewedRefund(installment, initial, 're_round_first', 6);
  await Promise.all([reconcile(installment), reconcile(installment, initial)]);
  assert.deepEqual(await entries(initial), reversed);
  assert.deepEqual(await entries(later), untouched);
  const old = legacy[0];
  await reviewedRefund(old.order, old.item, 're_round_old_partial', 2);
  assert.deepEqual(shares(await capture(old.item)), [1, 1, 0], 'Legacy partial refund returns the third material cent to its original source');
  assert.deepEqual((await entries(old.item)).slice(0, 1), old.journal);
  const oldFull = legacy[1];
  await reviewedRefund(oldFull.order, oldFull.item, 're_round_old_full', 6);
  assert.deepEqual(shares(await capture(oldFull.item)), [0, 0, 0]);
  assert.deepEqual((await entries(oldFull.item)).slice(0, 1), oldFull.journal);
  await reviewedRefund(legacyAbonos, opening, 're_round_old_opening', 2);
  const reversedOpening = await entries(opening);
  assert.deepEqual(shares(await capture(opening)), [0, 0, 0]);
  assert.deepEqual(reversedOpening.slice(0, 1), openingJournal);
  assert.deepEqual(await entries(remainder), remainderJournal);
  await reviewedRefund(legacyAbonos, remainder, 're_round_old_offset', 2);
  assert.deepEqual(shares(await capture(remainder)), [1, 1, 1], 'Legacy partial reversal uses the original order prefix');
  assert.deepEqual((await entries(remainder)).slice(0, 1), remainderJournal);
  assert.deepEqual(await entries(opening), reversedOpening);
  await reviewedRefund(legacyChangedPrefix, priorRemainder, 're_round_historical_moved_prefix', 2);
  assert.deepEqual(shares(await capture(priorRemainder)), [1, 1, 1],
    'A pre-migration refund removed the old opening, but the immutable journal identifies the original prefix');
  assert.deepEqual((await entries(priorRemainder)).slice(0, 1), stableRemainder);
  console.log('PASS installments, exact full reversal, refund replay, unchanged neighbor and pre-migration partial/full refunds');

  async function changePlan(version, sec, materialImpactBps, authenticYadrielBps) {
    return db.companyProfitPlan.create({ data: { version, enabled: true, validatedAt: cutoff, effectiveAt: when(sec),
      materialImpactBps, authenticYadrielBps, ...accounts } });
  }
  const historicalIds = new Set([...legacy.map(r => r.item.charge.id), opening.charge.id, remainder.charge.id,
    priorOpening.charge.id, priorRemainder.charge.id, legacyCorrection.item.charge.id]);
  async function actualBias(level) {
    const outer = level === 'outer';
    const conditions = outer ? { materialImpactBps: 5000 } : { authenticYadrielBps: 5000, ...accounts };
    const rows = await db.companyProfitCapture.findMany({ where: { order: conditions } });
    const bias = { historical: 0, current: 0 };
    for (const row of rows) {
      const [i, y, a] = shares(row);
      const difference = outer ? i - cents(row.installation) - y - a : y - a;
      bias[historicalIds.has(row.stripeChargeId) ? 'historical' : 'current'] += difference;
    }
    return bias;
  }
  function assertOddDecision(level, opening, diff) {
    const basis = opening.current || opening.historical;
    const tie = level === 'outer' ? 1 : -1;
    assert.equal(diff, basis ? -Math.sign(basis) : tie, level + ' extra cent follows the actual eligible opening balance');
    assert(Math.abs(opening.current + diff) <= Math.max(1, Math.abs(opening.current) - 1));
  }
  await changePlan(2, 100, 6000, 5000);
  const outerOpening = await actualBias('outer');
  for (let n = 0; n < 4; ++n) {
    const start = await actualBias('inner');
    const record = await prepare('rateouter' + n, 6, 101 + n);
    await book(record);
    const row = await capture(record.item);
    assert.equal(cents(row.impactPlus), 2, '60% of three cents retains existing nearest-cent rounding');
    assertOddDecision('inner', start, cents(row.yadriel) - cents(row.anthony));
  }
  assert.deepEqual(await actualBias('outer'), outerOpening, '60/40 outside never advances the equal outer level');
  await changePlan(3, 110, 5000, 3000);
  const innerOpening = await actualBias('inner');
  for (let n = 0; n < 4; ++n) {
    const start = await actualBias('outer');
    const record = await prepare('rateinner' + n, 6, 111 + n);
    await book(record);
    const row = await capture(record.item);
    const [i, y] = shares(row);
    assert.equal(y, Math.round((3 - i) * 0.30), '30% of the actual Authentic subtotal uses the agreed rate');
    assertOddDecision('outer', start, i - (3 - i));
  }
  assert.deepEqual(await actualBias('inner'), innerOpening, '30/70 inside never advances the equal inner level');
  const unequalInstallments = await createOrder('RND-unequal-abonos', sale(8));
  const pieces = [];
  for (let n = 0; n < 2; ++n) {
    const item = await charge(unequalInstallments, 'unequal-abono' + n, 4, 120 + n);
    await reconcile(unequalInstallments, item);
    pieces.push(await capture(item));
  }
  assert.deepEqual(totals(pieces), [2, 1, 1], 'Unequal level retains cumulative entitlement across installments');
  await book(legacy[2]);
  assert.deepEqual(await entries(legacy[2].item), legacy[2].journal);
  console.log('PASS 60/40 outer and 30/70 inner versions, independent 50/50 levels and cumulative non-50% installments');

  await reviewedRefund(imported.order, imported.item, 're_round_unknown', 2);
  const held = await capture(imported.item);
  assert.deepEqual(shares(held), [0, 1, 3]);
  assert.equal(held.status, 'PROVISIONAL');
  assert.match(held.reason, /MATERIAL_ROUNDING_REVIEW/);
  const heldJournal = await entries(imported.item);
  assert.deepEqual(heldJournal.slice(0, 1), importedJournal);
  await book(imported);
  assert.deepEqual(await entries(imported.item), heldJournal);
  const freshPair = await prepare('unknown-pair-new', 6, 125);
  await bindImported(freshPair);
  await book(freshPair);
  assert.deepEqual(shares(await capture(freshPair.item)), [0, 1, 2], 'Unverifiable historical bias starts the new pair with Anthony');
  console.log('PASS uncertain historical partial reversal is held for review, replay and fresh-pair fallback to Anthony');

  await changePlan(4, 130, 5000, 5000);
  const adjusted = await createOrder('RND-late-cost', { ...sale(10), real: '0.08' });
  const item = await charge(adjusted, 'late-cost', 10, 131);
  await reconcile(adjusted, item);
  const basis = await capture(item);
  assert.equal(cents(basis.material), 1);
  const basisJournal = await entries(item);
  await db.order.update({ where: { id: adjusted.order.id }, data: { rateReal: '0.04' } });
  await reconcile(adjusted);
  assert.equal(cents((await capture(item)).material), 3);
  const other = await prepare('other-gain', 6, 132);
  await book(other);
  const otherJournal = await entries(other.item);
  await db.order.update({ where: { id: adjusted.order.id }, data: { rateReal: '0.08' } });
  await reconcile(adjusted);
  const realigned = await entries(item);
  assert.deepEqual(shares(await capture(item)), shares(basis), 'Reversing an incremental adjustment restores every original beneficiary cent');
  assert.deepEqual(realigned.slice(0, 1), basisJournal);
  assert.equal(realigned.length, 3);
  for (const key of fields) assert.equal(cents(realigned[1][key]) + cents(realigned[2][key]), 0);
  await reconcile(adjusted, item);
  assert.deepEqual(await entries(item), realigned);
  assert.deepEqual(await entries(other.item), otherJournal);
  console.log('PASS late factory cost, exact inverse of incremental signed entries, interleaved order and replay');

  // Refunding only one side's original extra cents necessarily takes the remaining
  // stream out of balance. Reversals must stay exact, and subsequent odd awards repair it.
  const starting = await actualBias('outer');
  const removedSign = starting.current < 0 ? 1 : -1;
  const chosen = batch.filter((_, index) => {
    const [i, y, a] = shares(rows[index]);
    return i - y - a === removedSign;
  }).slice(0, 4);
  assert.equal(chosen.length, 4);
  for (const { order, item } of chosen) {
    const prior = await capture(item);
    const refundId = 're_selective_' + order.estimate.id;
    await reviewedRefund(order, item, refundId, 6);
    const journal = await entries(item);
    for (const key of fields) assert.equal(cents(prior[key]) + cents(journal.at(-1)[key]), 0);
    await reviewedRefund(order, item, refundId, 6);
    assert.deepEqual(await entries(item), journal);
  }
  let outstanding = (await actualBias('outer')).current;
  assert.equal(outstanding, starting.current - 4 * removedSign);
  assert(Math.abs(outstanding) > 1);
  for (let n = 0, count = Math.abs(outstanding) - 1; n < count; ++n) {
    const fresh = await prepare('repair' + n, 6, 150 + n);
    await book(fresh);
    const result = (await actualBias('outer')).current;
    assert.equal(Math.abs(result), Math.abs(outstanding) - 1);
    outstanding = result;
  }
  assert.equal(Math.abs(outstanding), 1);
  console.log('PASS targeted refunds undo the original extra cents; succeeding odd awards repair the resulting net difference');

  async function restoreCostCent(level, sec) {
    const corrected = await prepare('restore-cost-' + level, 6, sec);
    await book(corrected);
    const full = await capture(corrected.item);
    assert.equal(cents(full.material), 3);
    await db.order.update({ where: { id: corrected.order.order.id }, data: { rateReal: '0.02' } });
    await reconcile(corrected.order);
    const reduced = await capture(corrected.item);
    assert.equal(cents(reduced.material), 2);
    const firstSide = level === 'outer' ? 'impactPlus' : 'yadriel';
    const removed = cents(full[firstSide]) - cents(reduced[firstSide]);
    assert([0, 1].includes(removed));
    const nextFresh = async () => {
      const { current, historical } = await actualBias(level);
      const bias = current || historical;
      return bias ? Number(bias < 0) : Number(level === 'outer');
    };
    let interleaved = 0;
    do {
      await book(await prepare('restore-neighbor-' + level + interleaved, 6, sec + 1 + interleaved));
      ++interleaved;
    } while (interleaved < 8 && await nextFresh() === removed);
    assert.notEqual(await nextFresh(), removed, 'A genuinely new cent would now go to the other side');
    const reducedJournal = await entries(corrected.item);
    await db.order.update({ where: { id: corrected.order.order.id }, data: { rateReal: '0.00' } });
    await restartAndProcess([corrected]);
    const recoveredJournal = await entries(corrected.item);
    assert.deepEqual(shares(await capture(corrected.item)), shares(full), 'Restored 3-cent target returns the original extra cent');
    assert.deepEqual(recoveredJournal.slice(0, 2), reducedJournal);
    assert.equal(recoveredJournal.length, 3);
    for (const key of fields) assert.equal(cents(recoveredJournal[1][key]) + cents(recoveredJournal[2][key]), 0);
    await book(corrected);
    assert.deepEqual(await entries(corrected.item), recoveredJournal);
  }
  await restoreCostCent('outer', 170);
  await changePlan(5, 190, 0, 5000);
  await restoreCostCent('inner', 191);
  console.log('PASS restored 3 → 2 → 3 targets return original cents at EACH level after interleaved awards change the tiebreak and a process restarts');
}

module.exports = { run };
if (require.main === module) {
  assert.equal(process.argv[2], '--worker');
  worker(JSON.parse(process.argv[3])).catch(error => { console.error(error); process.exitCode = 1; });
}
