// Invoked by test-company-profits-mysql.cjs --earnings-access on its disposable database.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

exports.run = async ({ http, db, users, cutoff, createOrder, makeCharge, run }) => {
  const get = (actor, route) => http.get('/company-profits' + route).set('fixture-actor', actor);
  const foreignAccount = '?userId=' + users.partnerC.id + '&beneficiary=YADRIEL';
  async function check(actor, allowed) {
    const access = await get(actor, '/me/access' + foreignAccount).expect(200);
    assert.deepEqual(access.body, { canViewMyEarnings: allowed }, actor);
    assert.match(access.headers['cache-control'], /no-store/);
    const result = await get(actor, '/me' + foreignAccount).expect(allowed ? 200 : 403);
    if (!allowed) {
      for (const field of ['orders', 'entries', 'balances', 'payouts', 'expenses']) assert(!Object.hasOwn(result.body, field), actor);
    }
    return result.body;
  }
  function atZero(statement) {
    assert.deepEqual(statement.orders, []);
    assert.deepEqual(statement.payouts, []);
    assert.deepEqual(statement.expenses, []);
    assert(statement.balances.every(row => Number(row.balance) === 0));
  }
  await http.get('/company-profits/me/access').expect(401);
  await http.get('/company-profits/me').expect(401);
  await db.companyProfitPlanDraft.create({ data: { yadrielUserId: users.partnerA.id, anthonyUserId: users.partnerC.id } });
  for (const actor of ['partnerA', 'partnerC', 'admin', 'client']) await check(actor, false);
  for (const actor of ['internalDealerZero', 'internalSubdealer']) atZero(await check(actor, true));
  console.log('PASS zero-income internal dealer and subdealer before setup; login required and draft gives no personal access');

  await http.post('/company-profits/plans/accounts').set('fixture-actor', 'admin').send({
    yadrielUserId: users.partnerA.id, anthonyUserId: users.partnerC.id, requestKey: randomUUID(),
  }).expect(201);
  for (const actor of ['partnerA', 'partnerC', 'dealer', 'internalDealerZero', 'internalSubdealer']) atZero(await check(actor, true));
  for (const actor of ['client', 'externalDealer', 'externalSubdealer', 'distributor', 'operator', 'tech', 'admin']) {
    await check(actor, false);
  }
  await get('admin', '/admin').expect(200);
  await get('partnerC', '/admin').expect(200);
  for (const actor of ['client', 'partnerA', 'internalSubdealer']) await get(actor, '/admin').expect(403);
  console.log('PASS both explicit beneficiaries at zero, all excluded roles, and independent administrative access');

  const order = await createOrder('EARNINGS-ACCESS');
  const payment = await makeCharge(order, 'personal_access', cutoff, [{ parts: { material: '53.50' } }]);
  await run(order, payment);
  for (const [actor, role] of [['partnerA', 'YADRIEL'], ['partnerC', 'ANTHONY'], ['dealer', 'DEALER']]) {
    const personal = await check(actor, true);
    assert(!Object.hasOwn(personal, 'entries'));
    assert.equal(personal.orders.length, 1);
    assert.equal(personal.orders[0].orderNumber, order.order.number);
    assert.equal(personal.balances.length, 1);
    assert.equal(personal.balances[0].beneficiary, role);
    assert.equal(personal.balances[0].userId, users[actor].id);
    assert(Number(personal.balances[0].earned) > 0);
    assert.equal(personal.orders[0].amount, personal.balances[0].earned);
    assert.equal(personal.orders[0].charges[0].movements[0].amount, personal.orders[0].amount);
  }
  const second = await makeCharge(order, 'second', new Date(+cutoff + 1000), [{ parts: { material: '53.50' } }]);
  await run(order, second);
  const latest = new Date(+cutoff + 2000);
  for (let i = 0; i < 40; i++) {
    const next = await createOrder('PAGE-' + i, i === 39 ? { real: null } : {});
    const item = await makeCharge(next, 'page_' + i, latest, [{ parts: { material: '107.00' } }]);
    await run(next, item);
  }
  const firstPage = await check('dealer', true);
  const lastPage = (await get('dealer', '/me?page=2').expect(200)).body;
  assert.equal(firstPage.orders.length, 40);
  assert.equal(firstPage.hasMore, true);
  assert.equal(firstPage.orders[0].status, 'PROVISIONAL');
  assert.deepEqual(firstPage.orders[0].charges, []);
  assert.equal(lastPage.hasMore, false);
  assert.equal(lastPage.orders.length, 1);
  assert.equal(lastPage.orders[0].orderNumber, order.order.number);
  assert.equal(lastPage.orders[0].charges.length, 2);
  assert.equal(new Set([...firstPage.orders, ...lastPage.orders].map(o => o.estimateId)).size, 41);
  assert.deepEqual(firstPage.summary, lastPage.summary);
  console.log('PASS 41 orders across two pages, tied timestamps, pending without zero reviews, two charges in one row');
  await db.user.update({ where: { id: users.dealer.id }, data: { dealerMode: 'EXTERNAL' } });
  await check('dealer', false);
  const adminView = (await get('admin', '/admin').expect(200)).body;
  assert(adminView.balances.some(row => row.userId === users.dealer.id && Number(row.earned) > 0));
  console.log('PASS a request for another ID returns only the signed-in account; dealer history does not retain access after a mode change');
};
