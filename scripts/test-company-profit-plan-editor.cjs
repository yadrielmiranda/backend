// Called only by test-company-profits-mysql.cjs after it creates a new loopback schema.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

async function response(call, allowed = [200, 201]) {
  const res = await call;
  assert(allowed.includes(res.status), 'Unexpected HTTP ' + res.status + ' ' + JSON.stringify(res.body));
  return res.body;
}

function assertShares(row, [material, installation, impact, yadriel, anthony]) {
  assert.deepEqual([row.material, row.installation, row.impactPlus, row.yadriel, row.anthony].map(n => n.toFixed(2)),
    [material, installation, impact, yadriel, anthony]);
}

module.exports.run = async function runEditorTests({ db, http, users, cutoff, createOrder, makeCharge, run, capture, entries, ledger }) {
  const [{ name }] = await db.$queryRawUnsafe('SELECT DATABASE() AS name');
  assert.match(name, /^impact_split_test_[a-f0-9]{32}$/);
  const base = '/company-profits/plans';
  const get = (actor, path) => http.get(path).set('fixture-actor', actor);
  const post = (actor, path, body) => http.post(path).set('fixture-actor', actor).send(body);
  const editor = actor => get(actor, base + '/editor');
  const save = (actor, body) => post(actor, base + '/drafts', body);
  const publish = (actor, draft, body) => post(actor, base + '/drafts/' + draft.id + '/publish', body);
  const actions = (where = {}) => db.companyProfitPlanAction.findMany({ where, orderBy: { id: 'asc' } });
  const allocation = { yadrielUserId: users.partnerA.id, anthonyUserId: users.partnerB.id };
  const newDraft = { ...allocation, requestKey: randomUUID() };

  const predecessor = await db.companyProfitPlan.findFirstOrThrow({ orderBy: { version: 'desc' } });
  const beforeActions = await db.companyProfitPlanAction.count();
  const beforePlans = await db.companyProfitPlan.count();
  await response(http.get(base + '/editor'), [401]);
  for (const actor of ['dealer', 'tech', 'client', 'partnerB']) {
    await response(editor(actor), [403]);
    await response(save(actor, newDraft), [403]);
    await response(publish(actor, { id: 1 }, {}), [403]);
  }
  const start = await response(editor('admin2'));
  const initialPlan = await db.companyProfitPlan.findUniqueOrThrow({ where: { id: start.firstConfirmedPlanId } });
  const ids = start.accounts.map(a => a.id);
  for (const n of ['partnerA', 'partnerB', 'partnerC', 'admin']) assert(ids.includes(users[n].id));
  for (const n of ['dealer', 'tech', 'inactive', 'deleted']) assert(!ids.includes(users[n].id));
  assert(!JSON.stringify(start).includes('"password"'));
  assert.equal(start.latestPublishedPlanId, predecessor.id);
  for (const id of [users.dealer.id, users.tech.id, users.inactive.id, users.deleted.id, users.partnerA.id, 2000000000]) {
    await response(save('admin', { ...newDraft, anthonyUserId: id, requestKey: randomUUID() }), [400]);
  }
  for (const invalid of [{ materialImpactBps: -1 }, { materialImpactBps: 10001 }, { authenticYadrielBps: 33.33 },
    { installationImpactBps: 9999 }, { materialImpactBps: false }, { anthonyUserId: String(users.partnerB.id) }]) {
    await response(save('admin', { ...newDraft, ...invalid, requestKey: randomUUID() }), [400]);
  }
  assert.equal((await actions()).length, beforeActions);
  console.log('PASS plan editor rejects unauthorized roles, ineligible accounts, duplicate IDs and invalid split rules');

  const [draft, retry] = await Promise.all([response(save('admin', newDraft)), response(save('admin', newDraft))]);
  assert.equal(retry.id, draft.id);
  assert.equal(retry.revision, draft.revision);
  assert.deepEqual([draft.materialImpactBps, draft.authenticYadrielBps, draft.installationImpactBps], [5000, 5000, 10000]);
  const saved = await actions({ requestKey: newDraft.requestKey });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].action, 'DRAFT_SAVED');
  assert.equal(saved[0].actorId, users.admin.id);
  assert.equal(saved[0].draftId, draft.id);
  await response(save('admin', { ...newDraft, materialImpactBps: 9000 }), [409]);
  assert((await response(editor('admin2'))).drafts.some(d => d.id === draft.id));
  assert.equal(await db.companyProfitPlan.count(), beforePlans, 'Saving a draft cannot create a published version');
  console.log('PASS draft is independent of published plans, visible to another admin and idempotently audited');

  const publishData = { revision: draft.revision, expectedLatestPlanId: predecessor.id, requestKey: randomUUID() };
  await response(post('admin', base + '/cutoff-preview', { localDateTime: '2000-01-01T00:00' }), [404]);
  await response(publish('admin', draft, { ...publishData, localDateTime: '2099-01-01T12:00',
    effectiveAt: '2099-01-01T17:00:00.000Z' }), [400]);
  assert.equal(await db.companyProfitPlan.count(), beforePlans, 'A stale scheduling screen must not publish immediately');
  await db.user.update({ where: { id: allocation.anthonyUserId }, data: { isActive: false } });
  await response(publish('admin', draft, { ...publishData, requestKey: randomUUID() }), [400, 409]);
  await db.user.update({ where: { id: allocation.anthonyUserId }, data: { isActive: true } });
  const published = await response(publish('admin', draft, publishData));
  const repeated = await response(publish('admin', draft, publishData));
  assert.equal(repeated.id, published.id);
  assert(published.id !== predecessor.id);
  const publicationLog = await actions({ requestKey: publishData.requestKey });
  assert.equal(publicationLog.length, 1);
  assert.equal(publicationLog[0].action, 'PUBLISHED');
  assert.equal(publicationLog[0].planId, published.id);
  assert.equal(publicationLog[0].actorId, users.admin.id);
  await response(publish('admin2', draft, publishData), [409]);
  await response(save('admin', { ...newDraft, draftId: draft.id, revision: draft.revision, requestKey: randomUUID() }), [404, 409]);
  const order = await createOrder('SPLIT-EDITOR-BOUNDARY');
  const before = await makeCharge(order, 'editor_before', new Date(+cutoff - 1000), [{ parts: { material: '26.75' } }]);
  const firstChargeSecond = new Date(Math.ceil(Date.parse(published.effectiveAt) / 1000) * 1000);
  const at = await makeCharge(order, 'editor_boundary', firstChargeSecond, [{ parts: { material: '53.50' } }]);
  await run(order, before);
  await run(order, at);
  await run(order, before);
  const frozen = () => db.companyProfitOrder.findUniqueOrThrow({ where: { estimateId: order.estimate.id } });
  const assigned = await frozen();
  assert.equal(assigned.planId, published.id);
  assert.equal(assigned.yadrielUserId, users.partnerA.id);
  assert.equal(assigned.anthonyUserId, users.partnerB.id);
  assert.equal(await db.companyProfitCapture.count({ where: { stripeChargeId: before.charge.id } }), 0);
  assertShares(await capture(at), ['10.00', '0.00', '5.00', '2.50', '2.50']);
  const originalEntries = await entries(at);
  console.log('PASS account revalidation on confirmation, server-selected effective time, effective receipt cutoff and old-order installments');

  const proposed = { yadrielUserId: users.partnerC.id, anthonyUserId: users.partnerD.id };
  const originalDraft = await response(save('admin2', { ...proposed, requestKey: randomUUID() }));
  const percentages = { materialImpactBps: 6200, authenticYadrielBps: 2500, installationImpactBps: 10000 };
  const update = { ...proposed, ...percentages, draftId: originalDraft.id, revision: originalDraft.revision, requestKey: randomUUID() };
  const updated = await response(save('admin2', update));
  assert.equal(updated.id, originalDraft.id);
  assert.equal(updated.revision, originalDraft.revision + 1);
  await response(save('admin', { ...update, materialImpactBps: 3000, requestKey: randomUUID() }), [409]);
  const contender = await response(save('admin', { ...proposed, ...percentages, requestKey: randomUUID() }));
  const candidates = [updated, contender].map((d, i) => ({ d, actor: ['admin2', 'admin'][i],
    payload: { revision: d.revision, expectedLatestPlanId: published.id, requestKey: randomUUID() } }));
  const beforeAudit = await db.companyProfitPlanAction.count({ where: { action: 'PUBLISHED' } });
  const beforeVersions = await db.companyProfitPlan.count();
  const raceOrder = await createOrder('SPLIT-REPEATABLE-READ');
  const snapshotReady = Promise.withResolvers();
  const committed = Promise.withResolvers();
  const overlapping = db.$transaction(async tx => {
    const old = await tx.companyProfitPlan.findFirstOrThrow({ orderBy: { version: 'desc' } });
    assert.equal(old.id, published.id);
    snapshotReady.resolve();
    const stamp = await committed.promise;
    if (!stamp) return;
    const instant = new Date(Math.ceil(Date.parse(stamp) / 1000) * 1000);
    const item = await makeCharge(raceOrder, 'rr_latest_plan', instant, [{ parts: { permit: '1.00' } }], 0, tx);
    await ledger.reconcileCompanyProfit(tx, raceOrder.estimate.id, item.descriptor);
  }, { isolationLevel: 'RepeatableRead', timeout: 30000 }).catch(error => { snapshotReady.reject(error); throw error; });
  let results;
  try {
    await snapshotReady.promise;
    results = await Promise.all(candidates.map(c => publish(c.actor, c.d, c.payload)));
  } finally {
    committed.resolve(results?.find(r => r.status === 201)?.body.effectiveAt);
    await overlapping;
  }
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409], JSON.stringify(results.map(r => r.body)));
  const winnerIndex = results.findIndex(r => r.status === 201);
  const winner = candidates[winnerIndex], next = results[winnerIndex].body;
  const raceTerms = await db.companyProfitOrder.findUniqueOrThrow({ where: { estimateId: raceOrder.estimate.id } });
  assert.equal(raceTerms.planId, next.id, 'An older transaction snapshot cannot miss the plan published before its charge');
  assert(+new Date(next.effectiveAt) >= +new Date(published.effectiveAt));
  assert.equal(await db.companyProfitPlan.count(), beforeVersions + 1);
  assert.equal(await db.companyProfitPlanAction.count({ where: { action: 'PUBLISHED' } }), beforeAudit + 1);
  assert.equal((await actions({ requestKey: candidates[1 - winnerIndex].payload.requestKey })).length, 0);
  assert.equal((await response(publish(winner.actor, winner.d, winner.payload))).id, next.id);
  const validUntil = await db.companyProfitPlan.findUniqueOrThrow({ where: { id: published.id } });
  assert.equal(validUntil.retiredAt.toISOString(), next.effectiveAt);
  assert.equal(validUntil.effectiveAt.toISOString(), published.effectiveAt);
  assert.deepEqual([validUntil.yadrielUserId, validUntil.anthonyUserId], [users.partnerA.id, users.partnerB.id]);
  const audit = (await actions({ requestKey: winner.payload.requestKey }))[0];
  assert.equal(audit.actorId, users[winner.actor].id);
  assert.equal(audit.draftId, winner.d.id);
  assert.equal(audit.planId, next.id);
  assert.equal(audit.result.effectiveAt, next.effectiveAt);
  assert.equal(audit.payload.expectedLatestPlanId, published.id);
  for (const [field, value] of Object.entries({ ...proposed, ...percentages })) assert.equal(audit.result[field], value);
  console.log('PASS optimistic draft revision and concurrent publication produce one successor, one server-dated audited confirmation');

  const nextCut = new Date(Math.ceil(Date.parse(next.effectiveAt) / 1000) * 1000);
  const last = await makeCharge(order, 'editor_old_version', nextCut, [{ parts: { material: '26.75' } }]);
  await run(order, last);
  assert.deepEqual(await frozen(), assigned, 'New plan cannot rewrite an order snapshot');
  assert.deepEqual(await entries(at), originalEntries);
  assertShares(await capture(last), ['5.00', '0.00', '2.50', '1.25', '1.25']);
  const newOrder = await createOrder('SPLIT-EDITOR-NEW', { installation: '20.00' });
  const all = await makeCharge(newOrder, 'editor_new_version', nextCut, [{
    parts: { material: '107.00', installation: '20.00' }, installShare: { quote: newOrder.quote },
  }]);
  await run(newOrder, all);
  const modern = await db.companyProfitOrder.findUniqueOrThrow({ where: { estimateId: newOrder.estimate.id } });
  assert.equal(modern.planId, next.id);
  assert.equal(modern.yadrielUserId, users.partnerC.id);
  assert.equal(modern.anthonyUserId, users.partnerD.id);
  for (const [field, value] of Object.entries(percentages)) assert.equal(modern[field], value);
  assertShares(await capture(all), ['20.00', '8.00', '20.40', '1.90', '5.70']);
  console.log('PASS frozen accounts and rules persist on later installments; new-order material split excludes provider cost');

  const versions = await db.companyProfitPlan.findMany({ orderBy: { version: 'asc' } });
  const auditCount = await db.companyProfitPlanAction.count();
  const firstEndpoint = base + '/accounts';
  const resolved = await response(post('admin2', firstEndpoint, { yadrielUserId: initialPlan.yadrielUserId,
    anthonyUserId: initialPlan.anthonyUserId, requestKey: randomUUID() }));
  assert.equal(resolved.id, initialPlan.id);
  await response(post('admin2', firstEndpoint, { ...proposed, requestKey: randomUUID() }), [409]);
  assert.deepEqual(await db.companyProfitPlan.findMany({ orderBy: { version: 'asc' } }), versions);
  assert.equal(await db.companyProfitPlanAction.count(), auditCount);
  assert.deepEqual(await frozen(), assigned);
  console.log('PASS a stale initial form can only resolve the original accounts after later versions have been published');

  const payout = { beneficiary: 'YADRIEL', userId: users.partnerC.id, amount: '0.70',
    requestKey: randomUUID(), reference: 'Synthetic plan editor partial settlement' };
  await response(post('admin2', '/company-profits/payouts', payout));
  const statement = await response(get('admin', '/company-profits/admin/payouts?beneficiary=YADRIEL&userId=' + users.partnerC.id));
  const personal = statement.balances.find(b => b.beneficiary === 'YADRIEL');
  assert.deepEqual([personal.earned, personal.paid, personal.balance], ['1.90', '0.70', '1.20']);
  assert.equal(statement.payouts[0].reference, payout.reference);
  await get('partnerC', '/company-profits/me').expect(403);
  await get('admin', '/company-profits/me').expect(403);
  console.log('PASS admins retain the settlement history of each version; a version alone does not grant personal access');
};
