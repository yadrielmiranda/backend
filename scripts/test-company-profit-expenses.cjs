// Called by the MySQL suite with its loopback-only, uniquely named disposable database.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const Decimal = require('decimal.js');

const root = '/company-profits';
const date = '2026-12-07';
const money = n => new Decimal(n).toFixed(2);
const add = (a, b) => new Decimal(a).plus(b).toFixed(2);
const sum = rows => rows.reduce((n, row) => n.plus(row.amount), new Decimal(0)).toFixed(2);
const expense = (scope, amount, concept, portions = {}) => ({ scope, amount, concept, date, ...portions });
const shared = (amount, authenticAmount, impactPlusAmount, concept) =>
  expense('SHARED', amount, concept, { authenticAmount, impactPlusAmount });

function api(http) {
  const post = (actor, path, data) => http.post(root + path).set('fixture-actor', actor).send(data);
  const get = (actor, path) => http.get(root + path).set('fixture-actor', actor);
  const preview = (data, actor = 'admin') => post(actor, '/expenses/preview', data);
  const save = (data, actor = 'admin') => post(actor, '/expenses', data);
  const payout = (data, actor = 'admin') => post(actor, '/payouts', data);
  const admin = async () => (await get('admin2', '/admin').expect(200)).body;
  const mine = async actor => (await get(actor, '/me').expect(200)).body;
  const history = async (beneficiary, userId) => (await get('admin2', '/admin/payouts?' +
    new URLSearchParams({ beneficiary, ...(userId == null ? {} : { userId: String(userId) }) })).expect(200)).body;
  return { get, preview, save, payout, admin, mine, history };
}

function compareAllocations(allocations, expected) {
  assert.deepEqual(allocations.map(a => [a.beneficiary, a.userId, money(a.amount)]).sort((a, b) => a[0].localeCompare(b[0])),
    expected.sort((a, b) => a[0].localeCompare(b[0])));
}

function accounting(row) {
  const net = new Decimal(row.earned).minus(row.expenses).minus(row.paid);
  assert.equal(money(row.balance), Decimal.max(net, 0).toFixed(2));
  assert.equal(money(row.carryforward), Decimal.max(net.negated(), 0).toFixed(2));
  return row;
}

async function checkMigration({ db, http, users, migrate }) {
  const a = api(http);
  const legacy = { beneficiary: 'YADRIEL', userId: users.yadriel.id, amount: '0.43',
    reference: 'Synthetic settlement from the previous schema', requestKey: randomUUID() };
  const paid = (await a.payout(legacy).expect(201)).body;
  const prior = await a.admin();
  assert.equal(prior.expensesAvailable, false);
  assert(prior.balances.some(b => b.beneficiary === 'YADRIEL' && money(b.balance) === '2.07'));
  const oldPayouts = await db.companyProfitPayout.findMany({ orderBy: { id: 'asc' } });
  const data = expense('IMPACT_PLUS', '1.00', 'Schema pending');
  await a.preview(data).expect(503);
  await a.save({ ...data, requestKey: randomUUID() }).expect(503);
  migrate();
  const current = await a.admin();
  assert.equal(current.expensesAvailable, true);
  assert.deepEqual(current.balances, prior.balances);
  assert.deepEqual(current.payouts, prior.payouts);
  assert.deepEqual(current.expenses, []);
  assert.deepEqual(await db.companyProfitPayout.findMany({ orderBy: { id: 'asc' } }), oldPayouts);
  assert.equal(await db.companyProfitExpense.count(), 0);
  // The existing upgrade fixture removes its own legacy order before the fresh-enrollment tests.
  await db.companyProfitPayout.delete({ where: { id: paid.id } });
  console.log('PASS additive expense migration preserves existing earnings, payable balance and manual payout');
}

async function checkUnlinked({ db, http, users }) {
  const a = api(http);
  assert.equal(await db.companyProfitPlan.count(), 0);
  const expected = { expectedYadrielUserId: users.yadriel.id, expectedAnthonyUserId: users.anthony.id };
  for (const data of [expense('AUTHENTIC', '3.01', 'Missing linked users'), shared('3.01', '2.00', '1.01', 'No partial shared charge')]) {
    await a.preview(data).expect(409);
    await a.save({ ...data, ...expected, requestKey: randomUUID() }).expect(409);
  }
  assert.equal(await db.companyProfitExpense.count(), 0);
  assert.equal(await db.companyProfitExpenseAllocation.count(), 0);
  const data = expense('IMPACT_PLUS', '1.11', 'Impact only before account setup');
  compareAllocations((await a.preview(data).expect(201)).body.allocations, [['IMPACT_PLUS', null, '1.11']]);
  const saved = (await a.save({ ...data, requestKey: randomUUID() }, 'admin2').expect(201)).body;
  assert.equal(saved.recordedById, users.admin2.id);
  const balance = accounting((await a.admin()).balances.find(b => b.beneficiary === 'IMPACT_PLUS'));
  assert.equal(balance.expenses, '1.11'); assert.equal(balance.balance, '0.00'); assert.equal(balance.carryforward, '1.11');
  assert.equal(await db.companyProfitPayout.count(), 0);
  console.log('PASS Impact-only expense works before any plan; missing Authentic accounts block both sides atomically');
}

async function checkLegacyRules({ http, users, plan }) {
  assert.equal(plan.authenticYadrielBps, 3000);
  const a = api(http);
  const data = expense('AUTHENTIC', '1.01', 'Expense under a legacy profit plan');
  const preview = (await a.preview(data).expect(201)).body;
  const saved = (await a.save({ ...data, expectedYadrielUserId: users.yadriel.id,
    expectedAnthonyUserId: users.anthony.id, expectedOddCentBeneficiary: preview.oddCentBeneficiary, requestKey: randomUUID() }).expect(201)).body;
  for (const row of [preview, saved]) compareAllocations(row.allocations,
    [['YADRIEL', users.yadriel.id, '0.51'], ['ANTHONY', users.anthony.id, '0.50']]);
  console.log('PASS Authentic expense uses equal shares under a pre-existing 30/70 Authentic earnings plan');
}

async function run({ db, http, users, cutoff, createOrder, makeCharge, run: reconcile }) {
  const a = api(http);
  const ids = { expectedYadrielUserId: users.yadriel.id, expectedAnthonyUserId: users.anthony.id };
  const allocations = (i, y, t) => [
    ...(i == null ? [] : [['IMPACT_PLUS', null, i]]),
    ...(y == null ? [] : [['YADRIEL', users.yadriel.id, y], ['ANTHONY', users.anthony.id, t]]),
  ];
  const saveData = async (data, expected, actor = 'admin2') => {
    const preview = (await a.preview(data, actor).expect(201)).body;
    assert.equal(preview.date, data.date); assert.equal(preview.concept, data.concept);
    assert.equal(money(preview.amount), sum(preview.allocations)); compareAllocations(preview.allocations, expected);
    const payload = { ...data, ...(data.scope === 'IMPACT_PLUS' ? {} : ids),
      expectedOddCentBeneficiary: preview.oddCentBeneficiary, requestKey: randomUUID() };
    const saved = (await a.save(payload, actor).expect(201)).body;
    assert(saved.id > 0 && saved.createdAt && saved.recordedById === users[actor].id);
    compareAllocations(saved.allocations, expected); assert.equal(sum(saved.allocations), money(data.amount));
    const found = (await a.admin()).expenses.find(e => e.id === saved.id);
    assert(found && found.date === data.date && found.concept === data.concept && found.scope === data.scope);
    assert.equal(found.recordedById, users[actor].id); compareAllocations(found.allocations, expected);
    return { payload, saved };
  };
  const perAccount = (view, beneficiary, userId = null) => accounting(view.balances.find(b => b.beneficiary === beneficiary && b.userId === userId));
  const sample = shared('100.00', '50.00', '50.00', 'Fixture shared total');
  await http.post(root + '/expenses/preview').send(sample).expect(401);
  await http.post(root + '/expenses').send({ ...sample, ...ids, requestKey: randomUUID() }).expect(401);
  for (const actor of ['dealer', 'client', 'yadriel', 'anthony', 'partnerB', 'tech']) {
    await a.preview(sample, actor).expect(403);
    await a.save({ ...sample, ...ids, requestKey: randomUUID() }, actor).expect(403);
  }
  const oldCount = await db.companyProfitExpense.count();
  for (const invalid of [
    { scope: 'DEALER' }, { amount: '0.00' }, { amount: '-1.00' }, { amount: '100.001' }, { concept: '   ' },
    { date: '2026-02-29' }, { date: '2026-12-07T00:00:00Z' }, { authenticAmount: '0.00', impactPlusAmount: '100.00' },
    { authenticAmount: '100.00', impactPlusAmount: '0.00' }, { authenticAmount: '49.99' }, { impactPlusAmount: undefined },
    { scope: 'IMPACT_PLUS' },
  ]) {
    await a.preview({ ...sample, ...invalid }).expect(400);
    await a.save({ ...sample, ...invalid, ...ids, requestKey: randomUUID() }).expect(400);
  }
  await a.save({ ...sample, ...ids, expectedYadrielUserId: users.client.id, requestKey: randomUUID() }).expect(409);
  const missingPreview = await a.save({ ...sample, requestKey: randomUUID() });
  assert([400, 409].includes(missingPreview.status));
  assert.equal(await db.companyProfitExpense.count(), oldCount);
  console.log('PASS expense roles, strict dates, valid positive portions, exact totals and revalidated preview accounts');

  const operationSnapshot = async () => ({
    payouts: await db.companyProfitPayout.findMany({ orderBy: { id: 'asc' } }),
    payments: await db.payment.findMany({ orderBy: { id: 'asc' } }),
    entries: await db.companyProfitEntry.findMany({ orderBy: { id: 'asc' } }),
    refunds: await db.paymentRefund.findMany({ orderBy: { id: 'asc' } }),
  });
  const before = await a.admin();
  const operational = await operationSnapshot();
  await saveData(expense('IMPACT_PLUS', '3.08', 'Impact office expense'), allocations('3.08', null, null));
  await saveData(expense('AUTHENTIC', '0.01', 'Odd penny'), allocations(null, '0.01', '0.00'));
  const unequal = await saveData(shared('8.35', '5.13', '3.22', 'Unequal split'), allocations('3.22', '2.56', '2.57'));
  const half = await saveData(sample, allocations('50.00', '25.00', '25.00'), 'admin');
  assert.deepEqual(await operationSnapshot(), operational);
  const now = await a.admin();
  for (const [beneficiary, userId, change] of [['IMPACT_PLUS', null, '56.30'], ['YADRIEL', users.yadriel.id, '27.57'],
      ['ANTHONY', users.anthony.id, '27.57'], ['DEALER', users.dealer.id, '0.00']]) {
    const was = perAccount(before, beneficiary, userId), is = perAccount(now, beneficiary, userId);
    assert.equal(is.earned, was.earned); assert.equal(is.paid, was.paid); assert.equal(is.expenses, add(was.expenses, change));
  }
  console.log('PASS Impact-only, Authentic-only, $100 shared 50/50 and unequal company portions preserve cents and leave earnings/payments/refunds intact');

  for (const [actor, beneficiary, slice] of [['yadriel', 'YADRIEL', '2.56'], ['anthony', 'ANTHONY', '2.57']]) {
    const personal = await a.mine(actor);
    const line = personal.expenses.find(e => e.id === unequal.saved.id);
    assert(line && line.beneficiary === beneficiary && line.concept === unequal.saved.concept && line.date === date);
    assert.equal(money(line.amount), slice);
    assert(Object.keys(line).every(k => ['id', 'concept', 'date', 'amount', 'beneficiary', 'userId', 'createdAt'].includes(k)));
    assert(!personal.expenses.some(e => e.concept === 'Impact office expense'));
    const detail = await a.history(beneficiary, users[actor].id);
    assert.equal(money(detail.expenses.find(e => e.id === unequal.saved.id).amount), slice);
    assert(detail.expenses.every(e => e.beneficiary === beneficiary));
    assert.deepEqual(detail.balances, personal.balances);
  }
  const impact = await a.history('IMPACT_PLUS', null);
  assert.equal(money(impact.expenses.find(e => e.id === half.saved.id).amount), '50.00');
  assert.deepEqual((await a.mine('dealer')).expenses, []);
  for (const actor of ['client', 'admin', 'admin2', 'partnerA']) await a.get(actor, '/me').expect(403);
  assert.deepEqual((await a.history('DEALER', users.dealer.id)).expenses, []);
  console.log('PASS admin expense and per-account history, personal own portion only, no admin-role or internal-dealer entitlement');

  const concurrent = { ...sample, amount: '0.03', authenticAmount: '0.02', impactPlusAmount: '0.01',
    ...ids, concept: 'Concurrent authenticated receipt', requestKey: randomUUID() };
  const submissions = await Promise.all(Array.from({ length: 6 }, () => a.save(concurrent, 'admin2').expect(201)));
  assert(submissions.every(r => r.body.id === submissions[0].body.id));
  assert.equal(await db.companyProfitExpenseAllocation.count({ where: { expenseId: submissions[0].body.id } }), 3);
  await a.save(concurrent, 'admin').expect(409);
  await a.save({ ...concurrent, concept: 'Different expense' }, 'admin2').expect(409);
  assert.equal(await db.companyProfitExpense.count(), oldCount + 5);
  console.log('PASS concurrent same-key expense saves record one header and one set of deductions; conflicting replays rejected');

  const earning = async (label, sale, material) => {
    const project = await createOrder('EXP-' + label, { sale, material, rate: '0.00', real: '0.00' });
    const item = await makeCharge(project, 'expense_' + label, cutoff, [{ parts: { material } }]);
    await reconcile(project, item);
  };
  await earning('fund', '1000.00', '1070.00');
  const newPayout = amount => ({ beneficiary: 'IMPACT_PLUS', amount, reference: 'Fixture manual record', requestKey: randomUUID() });
  const alreadyPaid = newPayout('2.00');
  const originalPayment = (await a.payout(alreadyPaid).expect(201)).body;
  const recordedPayouts = await db.companyProfitPayout.findMany({ orderBy: { id: 'asc' } });
  assert.equal(recordedPayouts.length, operational.payouts.length + 1);
  const available = perAccount(await a.admin(), 'IMPACT_PLUS');
  assert(new Decimal(available.balance).gt(0));
  const overspend = add(available.balance, '3.17');
  await saveData(expense('IMPACT_PLUS', overspend, 'Exceeds accrued earnings'), allocations(overspend, null, null));
  const held = perAccount(await a.admin(), 'IMPACT_PLUS');
  assert.equal(held.balance, '0.00'); assert.equal(held.carryforward, '3.17');
  await a.payout(newPayout('0.01')).expect(400);
  assert.equal((await a.payout(alreadyPaid).expect(201)).body.id, originalPayment.id);
  await a.payout(alreadyPaid, 'admin2').expect(409);
  assert.deepEqual(await db.companyProfitPayout.findMany({ orderBy: { id: 'asc' } }), recordedPayouts);
  await earning('cover', '100.00', '107.00');
  const covered = perAccount(await a.admin(), 'IMPACT_PLUS');
  assert.equal(covered.carryforward, '0.00'); assert.equal(covered.paid, held.paid);
  assert.equal(covered.balance, new Decimal(covered.earned).minus(held.earned).minus('3.17').toFixed(2));
  console.log('PASS deficits carry forward at a zero payable floor, reject payment and offset later earnings without reimbursement');

  const balance = covered.balance;
  const entry = { ...expense('IMPACT_PLUS', balance, 'Concurrent with manual payment'), requestKey: randomUUID() };
  const payment = newPayout(balance);
  let release;
  const waitForRelease = new Promise(resolve => { release = resolve; });
  let ready;
  const locked = new Promise(resolve => { ready = resolve; });
  const blocker = db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM company_profit_plan_lock WHERE id = 1 FOR UPDATE`;
    ready();
    await waitForRelease;
  }, { timeout: 20000 });
  let finished = 0;
  await locked;
  const execute = p => p.then(res => { finished++; return res; });
  const writes = Promise.all([execute(a.save(entry, 'admin2')), execute(a.payout(payment)), execute(a.payout(payment))]);
  try {
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(finished, 0, 'Both expense and payment writers must wait for the shared settlement lock');
  } finally { release(); await blocker; }
  const [expenseResult, one, retry] = await writes;
  assert.equal(expenseResult.status, 201, JSON.stringify(expenseResult.body));
  assert([201, 400].includes(one.status) && [201, 400].includes(retry.status));
  const stored = await db.companyProfitPayout.findMany({ where: { requestKey: payment.requestKey } });
  assert.equal(stored.length, one.status === 201 || retry.status === 201 ? 1 : 0);
  if (stored.length) {
    assert.equal(one.body.id, retry.body.id);
    assert.equal((await a.payout(payment).expect(201)).body.id, stored[0].id);
  }
  const result = perAccount(await a.admin(), 'IMPACT_PLUS');
  assert.equal(result.balance, '0.00');
  assert.equal(result.carryforward, stored.length ? balance : '0.00');
  await a.payout(newPayout('0.01')).expect(400);
  console.log('PASS expense and manual payment share a serialization lock; retries never duplicate settlements or spend a reduced balance');

  const odd = expense('AUTHENTIC', '0.03', 'Competing odd-cent expense');
  const oldRows = await db.companyProfitExpense.findMany({ orderBy: { id: 'asc' }, include: { allocations: true } });
  const previews = await Promise.all([a.preview(odd, 'admin').expect(201), a.preview(odd, 'admin2').expect(201)]);
  assert(previews.every(p => p.body.oddCentBeneficiary === 'YADRIEL'));
  await a.save({ ...odd, ...ids, requestKey: randomUUID() }).expect(409);
  const requests = ['admin', 'admin2'].map((actor, i) => ({ actor, payload: { ...odd, ...ids,
    expectedOddCentBeneficiary: previews[i].body.oddCentBeneficiary, requestKey: randomUUID() } }));
  const competing = await Promise.all(requests.map(({ actor, payload }) => a.save(payload, actor)));
  const winner = competing.findIndex(r => r.status === 201), stale = competing.findIndex(r => r.status === 409);
  assert(winner >= 0 && stale >= 0); assert.equal(competing[stale].body.code, 'EXPENSE_PREVIEW_CHANGED');
  compareAllocations(competing[winner].body.allocations, allocations(null, '0.02', '0.01'));
  assert.equal(await db.companyProfitExpense.count(), oldRows.length + 1);
  const original = requests[winner];
  const retries = await Promise.all(Array.from({ length: 4 }, () => a.save(original.payload, original.actor).expect(201)));
  assert(retries.every(r => r.body.id === competing[winner].body.id));
  const review = (await a.preview(odd, requests[stale].actor).expect(201)).body;
  assert.equal(review.oddCentBeneficiary, 'ANTHONY');
  compareAllocations(review.allocations, allocations(null, '0.01', '0.02'));
  const retried = (await a.save({ ...requests[stale].payload, expectedOddCentBeneficiary: review.oddCentBeneficiary },
    requests[stale].actor).expect(201)).body;
  compareAllocations(retried.allocations, allocations(null, '0.01', '0.02'));
  for (let i = 0; i < 6; i++) {
    const split = i % 2 ? ['0.01', '0.02'] : ['0.02', '0.01'];
    await saveData(shared('0.08', '0.03', '0.05', 'Alternating expense ' + i), allocations('0.05', ...split));
  }
  assert.equal((await a.preview(odd).expect(201)).body.oddCentBeneficiary, 'YADRIEL');
  assert.deepEqual(await db.companyProfitExpense.findMany({
    where: { id: { in: oldRows.map(row => row.id) } }, orderBy: { id: 'asc' }, include: { allocations: true },
  }), oldRows);
  console.log('PASS independent odd expense turns, stale concurrent preview rejected, reconfirmation and idempotent replay preserve each cent and prior deductions');
}

module.exports = { checkMigration, checkUnlinked, checkLegacyRules, run };
