// Exercise real MySQL locking, migrations and HTTP permissions with synthetic local receipts.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Decimal = require('decimal.js');
const expenseTests = require('./test-company-profit-expenses.cjs');
const creditTests = process.argv.includes('--credit') ? require('./test-company-profit-credit.cjs') : null;

process.chdir(path.resolve(__dirname, '..'));
const source = process.env.DATABASE_URL || require('dotenv').parse(fs.readFileSync('.env')).DATABASE_URL;
const url = new URL(source);
assert.equal(url.protocol, 'mysql:');
assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Loopback MySQL required');
const database = 'impact_split_test_' + randomUUID().replaceAll('-', '');
assert.match(database, /^impact_split_test_[a-f0-9]{32}$/);
url.hostname = '127.0.0.1';
url.pathname = '/' + database;
url.search = '';
url.hash = '';
process.env.DATABASE_URL = url.toString();
function sql(statement, inFixture = true) {
  const binary = process.env.MYSQL_BIN || (process.platform === 'win32'
    ? 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysql.exe' : 'mysql');
  return execFileSync(binary, ['--no-defaults', '--protocol=tcp', '--host=127.0.0.1',
    '--port=' + (url.port || '3306'), '--user=' + decodeURIComponent(url.username),
    '--batch', '--skip-column-names', ...(inFixture ? [database] : [])], {
    input: statement, env: { ...process.env, MYSQL_PWD: decodeURIComponent(url.password) },
    stdio: ['pipe', 'pipe', 'pipe'],
  }).toString().trim();
}

const cutoff = new Date('2026-12-07T05:00:00.000Z');
const before = new Date(+cutoff - 1000);
const after = new Date(+cutoff + 1000);
const users = {};
let created = false, db, app, ledger, components, captureProcessing, receipts, planTools;
let estimateStatus, orderStatus;
const money = value => new Decimal(value).toFixed(2);
const cents = value => new Decimal(value).mul(100).toNumber();
const total = amounts => Object.values(amounts).reduce((sum, next) => sum.plus(next), new Decimal(0));
const stripe = { balanceTransactions: { retrieve: () => { throw new Error('Unexpected processor lookup in fixture'); } } };

async function createAccount(name, role, dealerMode, parentDealerId) {
  const r = await db.role.upsert({ where: { name: role }, create: { name: role }, update: {} });
  users[name] = await db.user.create({ data: {
    username: 'split-test-' + name, firstName: 'Fixture', lastName: name,
    password: 'unused', idRole: r.id, dealerMode, parentDealerId,
  }, include: { role: true } });
}

async function createOrder(name, options = {}) {
  const sale = options.sale ?? '100.00', material = options.material ?? '107.00';
  const rate = options.rate ?? '60.00', real = options.real === undefined ? rate : options.real;
  const amounts = { material, installation: options.installation ?? '0.00', permit: options.permit ?? '0.00', city: options.city ?? '0.00' };
  const withInstallation = Number(amounts.installation) > 0;
  const steps = [{ milestone: 'ORDER', percent: 50 }, { milestone: 'RELEASE', percent: 50 }];
  const definition = {
    withInstallation: steps.map(step => ({ ...step, basis: 'PROJECT' })),
    withoutInstallation: steps.map(step => ({ ...step, basis: 'MATERIAL' })),
  };
  const snapshot = { version: 1, name: 'Fixture installments', planId: null, definition };
  const rows = planTools.planRows(snapshot, amounts, withInstallation);
  const dealerTerms = { version: 2, name: 'Fixture dealer plan', planId: 1, revision: 1, basis: 'REAL_PROFIT', percent: '50' };
  const estimate = await db.estimate.create({ data: {
    number: name, name, units: 1, date: before, statusId: estimateStatus.id, idUser: users.dealer.id,
    dealerModeSnapshot: 'INTERNAL', dealerEarningsPlanSnapshot: dealerTerms,
    rateT: rate, priceT: sale, customerPriceT: sale, totalPayable: material, customerTotalPayable: material,
    taxRate: new Decimal(material).minus(sale).div(sale).toFixed(4), customerTaxRate: new Decimal(material).minus(sale).div(sale).toFixed(4),
    taxAmount: money(new Decimal(material).minus(sale)), customerTaxAmount: money(new Decimal(material).minus(sale)),
    netProfit: money(new Decimal(sale).minus(rate)), paymentPlanSnapshot: { ...snapshot, locked: { amounts, rows, at: before.toISOString() } },
  } });
  const paid = await db.payment.create({ data: {
    idEst: estimate.id, userId: users.dealer.id, type: 'MATERIAL', status: 'PAID', amount: '0', paidAt: before,
  } });
  const order = await db.order.create({ data: {
    number: name, date: before, units: 1, amount: material, price: sale, saleSubtotal: sale, rate,
    rateReal: real, netProfit: estimate.netProfit, dealerModeSnapshot: 'INTERNAL',
    idEst: estimate.id, statusId: orderStatus.id, userId: users.dealer.id, paymentId: paid.id,
  } });
  let quote;
  if (withInstallation) {
    const job = await db.installationJob.create({ data: { estimateId: estimate.id, requestedById: users.dealer.id } });
    quote = await db.installationQuote.create({ data: {
      jobId: job.id, version: 1, status: 'APPROVED', createdById: users.admin.id, total: options.installationQuoteTotal ?? amounts.installation,
      profileNameSnapshot: 'Fixture installation', providerCostSnapshot: { schema: 1, total: '12.00' },
    } });
  }
  return { estimate, order, quote, sequence: 0 };
}

// Write through the real receipt, refund, and processing-cost functions. Stripe objects are in memory.
async function makeCharge(order, id, at, portions, fee = 0, transaction) {
  const charge = { id: 'ch_split_' + id, created: at.getTime() / 1000, currency: 'usd',
    paid: true, status: 'succeeded', captured: true, amount_captured: 0, payment_intent: 'pi_split_' + id,
    payment_method_details: { type: 'card' },
    balance_transaction: fee == null ? null : { id: 'txn_split_' + id, currency: 'usd', fee } };
  const sessionId = 'cs_split_' + id;
  const payments = [];
  for (const { parts, installShare, missing, surchargeAmount = '0.00' } of portions) {
    const baseAmount = money(total(parts));
    const amount = money(new Decimal(baseAmount).plus(surchargeAmount));
    charge.amount_captured += cents(amount);
    const all = { ...components.singleProcessingComponent('material', '0'), ...parts };
    const allocated = installShare ? components.withInstallationProcessingShare(all, components.buildInstallationProcessingShare(installShare)) : all;
    const frozen = components.freezeProcessingCostSnapshot({ baseAmount, surchargeAmount, totalAmount: amount, processingComponents: allocated });
    payments.push(await (transaction ?? db).payment.create({ data: {
      idEst: order.estimate.id, userId: users.dealer.id, type: 'INSTALLMENT', sequence: ++order.sequence,
      status: 'PAID', amount, baseAmount, surchargeAmount, paidAt: at, paymentMethod: 'CARD',
      stripeSessionId: sessionId, stripePaymentIntentId: charge.payment_intent, ...(!missing ? { processingCostSnapshot: frozen } : {}),
    } }));
  }
  const writeReceipts = async tx => {
    for (const payment of payments) {
      await receipts.recordStripeReceipt(tx, payment, charge, sessionId);
      await receipts.refreshPaymentAccounting(tx, payment.id);
    }
    await captureProcessing(tx, stripe, charge, []);
  };
  if (transaction) await writeReceipts(transaction);
  else await db.$transaction(writeReceipts);
  return { charge, descriptor: { stripeChargeId: charge.id, effectiveAt: at }, payments };
}

async function reviewedRefund(order, item, id, amount, fee = 0, reconcile = true) {
  const refund = { id, amount, created: after.getTime() / 1000 + 1, status: 'succeeded',
    currency: 'usd', balance_transaction: { id: 'txn_' + id, currency: 'usd', fee } };
  await db.$transaction(async tx => {
    await receipts.reconcileChargeRefunds(tx, item.charge, [refund]);
    await captureProcessing(tx, stripe, item.charge, [refund]);
    await tx.paymentRefund.update({ where: { id }, data: { reviewedAt: after, reviewedById: users.admin.id, reviewNote: 'Reopen fixture principal' } });
    for (const payment of item.payments) await receipts.refreshPaymentAccounting(tx, payment.id);
    if (reconcile) await ledger.reconcileCompanyProfit(tx, order.estimate.id);
  });
  return id;
}

const run = (order, item) => db.$transaction(tx => ledger.reconcileCompanyProfit(tx, order.estimate.id, item?.descriptor), { timeout: 20000 });
const capture = item => db.companyProfitCapture.findUniqueOrThrow({ where: { stripeChargeId: item.charge.id } });
const entries = item => db.companyProfitEntry.findMany({ where: { stripeChargeId: item.charge.id }, orderBy: { revision: 'asc' } });

function assertCapture(row, material, installation) {
  assert.equal(row.material.toFixed(2), material);
  assert.equal(row.installation.toFixed(2), installation);
  assert.equal(row.impactPlus.plus(row.yadriel).plus(row.anthony).toFixed(2), new Decimal(material).plus(installation).toFixed(2),
    'Only the three payable shares contribute to the total');
}

async function accountingTests(plan) {
  const legacy = await createOrder('SPLIT-CUTOFF');
  const oldCharge = await makeCharge(legacy, 'before', before, [{ parts: { material: '53.50' } }]);
  const eligible = await makeCharge(legacy, 'at', cutoff, [{ parts: { material: '53.50' } }]);
  await run(legacy, oldCharge);
  assert.equal(await db.companyProfitOrder.count({ where: { estimateId: legacy.estimate.id } }), 0);
  await Promise.all(Array.from({ length: 6 }, () => run(legacy, eligible)));
  await run(legacy, oldCharge);
  assert.equal(await db.companyProfitCapture.count({ where: { estimateId: legacy.estimate.id } }), 1);
  assert.equal((await entries(eligible)).length, 1, 'Concurrent replays journal one event');
  const split = await capture(eligible);
  assertCapture(split, '10.00', '0.00');
  assert.equal(split.impactPlus.toFixed(2), '5.00');
  assert.equal(split.yadriel.toFixed(2), '2.50');
  assert.equal(split.anthony.toFixed(2), '2.50');
  assert.equal(split.dealer.toFixed(2), '10.00');
  console.log('PASS effective cutoff on old order, old replay and six concurrent retries');

  const mixed = await createOrder('SPLIT-MIXED', { installation: '30.00', installationQuoteTotal: '20.00', permit: '5.00', city: '3.00', real: null });
  const portions = [{ parts: { material: '53.50' } }, { parts: { material: '53.50', installation: '30.00', permit: '5.00', city: '3.00' },
    installShare: { quote: mixed.quote, dealerAdditions: '10.00' } }];
  // $1.45 on $145: $1.07 material fee, $0.08 on Company installation, $0.10 on dealer installation.
  const both = await makeCharge(mixed, 'mixed', after, portions, 145);
  const operationalBefore = await db.paymentReceipt.findMany({ where: { stripeChargeId: both.charge.id }, orderBy: { id: 'asc' } });
  await run(mixed, both);
  let current = await capture(both);
  assert.equal(current.status, 'PROVISIONAL');
  assertCapture(current, '0.00', '7.92');
  assert.equal(current.dealer.toFixed(2), '9.90');
  await db.order.update({ where: { id: mixed.order.id }, data: { rateReal: '60.00000000' } });
  await run(mixed);
  current = await capture(both);
  assert.equal(current.status, 'SETTLED');
  assertCapture(current, '19.46', '7.92'); // Real profit $38.93 minus $19.47 dealer earnings.
  assert.equal(current.dealer.toFixed(2), '29.37');
  assert.deepEqual(await db.paymentReceipt.findMany({ where: { stripeChargeId: both.charge.id }, orderBy: { id: 'asc' } }), operationalBefore);
  const journal = await entries(both);
  assert.equal(journal.length, 2, 'Cost arriving later appends a revision');
  await run(mixed);
  assert.deepEqual(await entries(both), journal, 'Rereading final facts appends nothing');
  console.log('PASS mixed receipts, post-dealer Company profit, supplier, tax, permit, city and single fee deduction');

  const odd = await createOrder('SPLIT-ROUNDING', { sale: '0.12', material: '0.12', rate: '0.00' });
  const pennies = [];
  for (let i = 0; i < 3; i++) {
    const item = await makeCharge(odd, 'round_' + i, new Date(after.getTime() + i * 1000), [{ parts: { material: '0.04' } }]);
    await run(odd, item);
    pennies.push(item);
  }
  const balances = await Promise.all(pennies.map(capture));
  const sum = field => balances.reduce((value, row) => value.plus(row[field]), new Decimal(0));
  assert.equal(sum('material').toFixed(2), '0.06');
  assert.equal(sum('impactPlus').toFixed(2), '0.03');
  assert.equal(sum('yadriel').plus(sum('anthony')).toFixed(2), '0.03');
  assert(sum('yadriel').minus(sum('anthony')).abs().lte('0.01'), 'Odd cents split fairly over installments');
  console.log('PASS cent conservation and equal beneficiary rounding over three charges');

  const originalJournal = await entries(eligible);
  const refundId = await reviewedRefund(legacy, eligible, 're_split_half', 2675);
  assertCapture(await capture(eligible), '5.00', '0.00');
  const refundJournal = await entries(eligible);
  assert.equal(refundJournal.length, originalJournal.length + 1);
  assert.deepEqual(refundJournal.slice(0, originalJournal.length), originalJournal);
  assert.equal(refundJournal.at(-1).material.toFixed(2), '-5.00');
  assert.equal(refundJournal.at(-1).kind, 'REFUND');
  assert(refundJournal.at(-1).evidence.refundIds.includes(refundId));
  await Promise.all([run(legacy), run(legacy, eligible)]);
  assert.deepEqual(await entries(eligible), refundJournal);
  console.log('PASS partial refund, immutable original, one signed adjustment and replay');

  const incomplete = await createOrder('SPLIT-INCOMPLETE');
  const unclear = await makeCharge(incomplete, 'missing', after, [{ parts: { material: '107.00' }, missing: true }]);
  await run(incomplete, unclear);
  assert.equal((await capture(unclear)).status, 'PROVISIONAL');
  assertCapture(await capture(unclear), '0.00', '0.00');
  const revisedAt = new Date(after.getTime() + 1000);
  const plan2 = await db.companyProfitPlan.create({ data: { version: plan.version + 1, effectiveAt: revisedAt, validatedAt: after,
    enabled: true, yadrielUserId: users.future1.id, anthonyUserId: users.future2.id } });
  const later = await makeCharge(legacy, 'later', revisedAt, [{ parts: { material: '26.75' } }]);
  await run(legacy, later);
  const frozen = await db.companyProfitOrder.findUniqueOrThrow({ where: { estimateId: legacy.estimate.id } });
  assert.equal(frozen.planId, plan.id);
  assert.equal(frozen.yadrielUserId, users.yadriel.id);
  assertCapture(await capture(later), '5.00', '0.00');
  assert.equal(await db.companyProfitPayout.count(), 0);
  console.log('PASS incomplete evidence held, replacement capture after refund and frozen per-order plan');

  const referral = await createOrder('SPLIT-REFERRAL');
  const profile = await db.referralProfile.create({ data: { code: 'split-test', userId: users.client.id } });
  const attribution = await db.referralAttribution.create({ data: { profileId: profile.id, referredUserId: users.dealer.id } });
  await db.referralReward.create({ data: { profileId: profile.id, attributionId: attribution.id, orderId: referral.order.id,
    terms: { version: 1, mode: 'CUSTOM_PERCENT', percent: '25' } } });
  const historical = await makeCharge(referral, 'ref_pre', before, [{ parts: { material: '53.50' } }], 200);
  const withFee = await makeCharge(referral, 'ref_fee', after, [{ parts: { material: '53.50' } }], 200);
  await run(referral, historical);
  await run(referral, withFee);
  // Company $20 less $10 referral, at 50% of material collected, less the new fee's $1 Company share.
  assertCapture(await capture(withFee), '4.00', '0.00');
  assert.equal(await db.companyProfitCapture.count({ where: { estimateId: referral.estimate.id } }), 1);
  await reviewedRefund(referral, withFee, 're_split_full', 5350);
  assertCapture(await capture(withFee), '-1.00', '0.00'); // Nonrefunded processor fee persists.
  assert.equal((await entries(withFee)).at(-1).material.toFixed(2), '-5.00');
  console.log('PASS prior fee excluded, referral deducted once, full refund retains the actual processor fee');

  for (const fee of [0, 1]) {
    const delayed = await createOrder('SPLIT-OPEN-FEE-' + fee, { installation: '20.00' });
    const prior = await makeCharge(delayed, 'open_fee_prior_' + fee, before, [{ parts: { material: '53.50' } }], null);
    const active = await makeCharge(delayed, 'open_fee_new_' + fee, after, [{
      parts: { material: '53.50', installation: '20.00' }, installShare: { quote: delayed.quote },
    }], fee);
    await run(delayed, active);
    const held = await capture(active);
    assertCapture(held, fee ? '0.00' : '10.00', '8.00');
    assert.equal(held.dealer.toFixed(2), fee ? '0.00' : '10.00');
    assert.equal(held.status, fee ? 'PROVISIONAL' : 'SETTLED');
    prior.charge.balance_transaction = { id: 'txn_resolved_' + fee, fee: 1, currency: 'usd' };
    await db.$transaction(async tx => {
      await captureProcessing(tx, stripe, prior.charge, []);
      await ledger.reconcileCompanyProfit(tx, delayed.estimate.id, prior.descriptor);
    });
    const reconciled = await capture(active);
    assert.equal(reconciled.status, 'SETTLED');
    assertCapture(reconciled, '10.00', '8.00');
    assert.equal(reconciled.dealer.toFixed(2), fee ? '9.99' : '10.00');
    assert.equal(await db.companyProfitCapture.count({ where: { estimateId: delayed.estimate.id } }), 1);
  }
  console.log('PASS unknown pre-cutoff fee holds only affected earnings until confirmed, prior charge earns nothing');

  const surcharged = await createOrder('SPLIT-SURCHARGE');
  const covered = await makeCharge(surcharged, 'cover', after, [{ parts: { material: '107.00' }, surchargeAmount: '1.00' }], 100);
  await run(surcharged, covered);
  assertCapture(await capture(covered), '20.00', '0.00');
  await reviewedRefund(surcharged, covered, 're_split_fee_returned', 10800, -100);
  const reversed = await capture(covered);
  assert.equal(reversed.status, 'SETTLED');
  for (const key of ['material', 'installation', 'dealer', 'subdealer', 'impactPlus', 'yadriel', 'anthony'])
    assert.equal(reversed[key].toFixed(2), '0.00', 'Refund of all principal, surcharge and processor fee: ' + key);
  console.log('PASS one matched surcharge and full reversal including reimbursed processor fee');

  const waiting = await createOrder('SPLIT-REFUND-STATES');
  await db.referralReward.create({ data: { profileId: profile.id, attributionId: attribution.id, orderId: waiting.order.id,
    terms: { version: 1, mode: 'CUSTOM_PERCENT', percent: '25' } } });
  const neighbor = await makeCharge(waiting, 'refund_untouched', after, [{ parts: { material: '53.50' } }]);
  await run(waiting, neighbor);
  const original = await makeCharge(waiting, 'refund_states', after, [{ parts: { material: '53.50' } }]);
  await run(waiting, original);
  assertCapture(await capture(neighbor), '5.00', '0.00');
  assertCapture(await capture(original), '5.00', '0.00');
  const pending = { id: 're_split_pending', status: 'pending', amount: 2675, currency: 'usd',
    created: after.getTime() / 1000 + 1, balance_transaction: null };
  const syncRefunds = refunds => db.$transaction(async tx => {
    await receipts.reconcileChargeRefunds(tx, original.charge, refunds);
    await captureProcessing(tx, stripe, original.charge, refunds);
    await ledger.reconcileCompanyProfit(tx, waiting.estimate.id);
  });
  await syncRefunds([pending]);
  const reserved = await capture(original);
  assert.equal(reserved.status, 'PROVISIONAL');
  assertCapture(reserved, '5.00', '0.00');
  assertCapture(await capture(neighbor), '5.00', '0.00');
  assert.equal((await entries(original)).at(-1).kind, 'REVIEW');
  assert(reserved.evidence.refunds.some(r => r.id === pending.id && r.status === 'pending'));
  const failed = { ...pending, status: 'failed' };
  await syncRefunds([failed]);
  const unchanged = await capture(original);
  assert.equal(unchanged.status, 'SETTLED');
  assertCapture(unchanged, '5.00', '0.00');
  const secondPending = { ...pending, id: 're_split_partial_success' };
  await syncRefunds([failed, secondPending]);
  assertCapture(await capture(original), '5.00', '0.00');
  const successful = { ...secondPending, status: 'succeeded',
    balance_transaction: { id: 'txn_partial_success', fee: 0, currency: 'usd' } };
  await syncRefunds([failed, successful]);
  assertCapture(await capture(original), '2.50', '0.00');
  assertCapture(await capture(neighbor), '5.00', '0.00');
  const adjustments = await entries(original);
  assert.deepEqual(adjustments.map(e => e.material.toFixed(2)), ['5.00', '0.00', '0.00', '0.00', '-2.50']);
  console.log('PASS pending and failed refunds preserve settled principal, success reverses only the refunded share');

  const outOfOrder = await createOrder('SPLIT-UNORDERED');
  await db.companyProfitPlan.update({ where: { id: plan.id }, data: { enabled: false, retiredAt: revisedAt } });
  const first = await makeCharge(outOfOrder, 'v1_capture', after, [{ parts: { material: '53.50' } }]);
  const second = await makeCharge(outOfOrder, 'v2_capture', revisedAt, [{ parts: { material: '53.50' } }]);
  await run(outOfOrder, second);
  await run(outOfOrder, first);
  const v2 = await db.companyProfitOrder.findUniqueOrThrow({ where: { estimateId: outOfOrder.estimate.id } });
  assert.equal(v2.planId, plan2.id);
  assert.equal(v2.yadrielUserId, users.future1.id);
  assertCapture(await capture(first), '10.00', '0.00');
  assertCapture(await capture(second), '10.00', '0.00');
  const ignored = await makeCharge(outOfOrder, 'pre_v1', before, [{ parts: { permit: '1.00' } }]);
  await run(outOfOrder, ignored);
  assert.equal(await db.companyProfitCapture.count({ where: { estimateId: outOfOrder.estimate.id } }), 2);
  console.log('PASS out-of-order delivery across two plan versions and rejection before first valid plan');
}

async function createHttpFixture() {
  const { Test } = require('@nestjs/testing');
  const { Reflector } = require('@nestjs/core');
  const { ValidationPipe, UnauthorizedException } = require('@nestjs/common');
  const { CompanyProfitsModule } = require('../src/company-profits/company-profits.module');
  const { PrismaService } = require('../src/prisma/prisma.service');
  const { JwtAuthGuard } = require('../src/auth/guards/auth/auth.guard');
  const { RolesGuard } = require('../src/auth/guards/roles/roles.guard');
  const { ResponsePrivacyInterceptor } = require('../src/common/response-privacy.interceptor');
  const auth = { canActivate(context) {
    const req = context.switchToHttp().getRequest();
    req.user = users[req.get('fixture-actor')];
    if (!req.user) throw new UnauthorizedException();
    return true;
  } };
  const module = await Test.createTestingModule({ imports: [CompanyProfitsModule], ...(creditTests?.paymentRoutes(db)) })
    .overrideProvider(PrismaService).useValue(db).overrideGuard(JwtAuthGuard).useValue(auth).compile();
  app = module.createNestApplication();
  app.useGlobalGuards(auth, new RolesGuard(module.get(Reflector)));
  app.useGlobalInterceptors(new ResponsePrivacyInterceptor());
  app.useGlobalPipes(new ValidationPipe({
    transform: true, whitelist: true, forbidNonWhitelisted: false,
    transformOptions: { enableImplicitConversion: true },
  }));
  await app.init();
  return require('supertest')(app.getHttpServer());
}

async function permissionTests(http) {
  const base = '/company-profits';
  const get = (actor, route) => http.get(base + route).set('fixture-actor', actor);
  const post = (actor, body) => http.post(base + '/payouts').set('fixture-actor', actor).send(body);
  const review = (actor, estimateId) => http.post(base + '/review/' + estimateId).set('fixture-actor', actor);
  const payout = { beneficiary: 'YADRIEL', userId: users.yadriel.id, amount: '1.00', reference: 'Fixture cash payment', requestKey: randomUUID() };
  await http.get(base + '/admin').expect(401);
  await get('dealer', '/admin').expect(403);
  await get('client', '/admin').expect(403);
  await post('dealer', payout).expect(403);
  await post('client', payout).expect(403);
  await post('admin', { ...payout, beneficiary: 'AUTHENTIC', requestKey: randomUUID() }).expect(400);
  for (const actor of ['admin', 'admin2']) {
    const all = (await get(actor, '/admin').expect(200)).body;
    assert.equal(all.plans.length, 2);
    assert(all.captures.length >= 5);
    assert(all.balances.some(item => item.beneficiary === 'IMPACT_PLUS'));
    await get(actor, '/me').expect(403);
  }
  const own = (await get('yadriel', '/me').expect(200)).body;
  assert(own.orders.length > 0 && own.balances.length === 1);
  assert.equal(own.balances[0].userId, users.yadriel.id);
  assert.equal(own.balances[0].beneficiary, 'YADRIEL');
  const internal = (await get('dealer', '/me?userId=' + users.yadriel.id).expect(200)).body;
  assert(internal.orders.length > 0 && internal.balances.length === 1);
  assert.equal(internal.balances[0].beneficiary, 'DEALER');
  assert.equal(internal.balances[0].userId, users.dealer.id);
  const mixed = await db.estimate.findUniqueOrThrow({ where: { number: 'SPLIT-MIXED' } });
  const originalCount = await db.companyProfitEntry.count();
  await review('dealer', mixed.id).expect(403);
  await review('admin', mixed.id).expect(201);
  await review('admin2', mixed.id).expect(201);
  assert.equal(await db.companyProfitEntry.count(), originalCount);
  const priorOnly = await createOrder('SPLIT-REVIEW-PRIOR');
  await makeCharge(priorOnly, 'review_prior', before, [{ parts: { material: '53.50' } }]);
  await review('admin', priorOnly.estimate.id).expect(201);
  assert.equal(await db.companyProfitCapture.count({ where: { estimateId: priorOnly.estimate.id } }), 0);
  assert.equal(await db.companyProfitOrder.count({ where: { estimateId: priorOnly.estimate.id } }), 0);
  console.log('PASS admin review is idempotent, dealer access denied, review cannot enroll historical receipts');
  const serviceAndMaterial = internal.orders.filter(e => e.estimateId === mixed.id);
  assert.equal(serviceAndMaterial.length, 1);
  assert.equal(serviceAndMaterial[0].amount, '29.37');
  const movements = serviceAndMaterial[0].charges.flatMap(c => c.movements);
  assert(movements.every(m => m.amount !== '0.00' && m.kind !== 'REVIEW'));
  assert.equal(movements.reduce((sum, e) => sum.plus(e.amount), new Decimal(0)).toFixed(2), '29.37');
  const reversed = internal.orders.find(o => o.orderNumber === 'SPLIT-SURCHARGE');
  assert.equal(reversed.amount, '0.00');
  assert.deepEqual(reversed.charges[0].movements.map(m => m.kind), ['RECOGNITION', 'REFUND']);
  assert.equal(internal.orders.find(o => o.orderNumber === 'SPLIT-CUTOFF').charges.length, 2);
  for (const field of ['yadriel', 'anthony', 'impactPlus', 'material', 'installation', 'evidence', 'authentic', 'stripeChargeId']) {
    assert(!JSON.stringify(internal).includes('"' + field + '":'), 'Private field exposed by dealer projection: ' + field);
  }
  await get('client', '/me').expect(403);
  const attempts = await Promise.all([post('admin2', payout), post('admin2', payout)]);
  assert(attempts.every(r => r.status === 200 || r.status === 201), JSON.stringify(attempts.map(r => r.body)));
  assert.equal(await db.companyProfitPayout.count(), 1);
  const stored = await db.companyProfitPayout.findUniqueOrThrow({ where: { requestKey: payout.requestKey } });
  assert.equal(stored.recordedById, users.admin2.id);
  const paid = (await get('yadriel', '/me').expect(200)).body;
  assert.equal(paid.payouts.length, 1);
  assert.equal(money(paid.balances[0].paid), '1.00');
  assert.equal(money(paid.balances[0].balance), new Decimal(own.balances[0].balance).minus(1).toFixed(2));
  assert.equal((await get('anthony', '/me').expect(200)).body.payouts.length, 0);
  await post('admin', { ...payout, amount: '0.50' }).expect(409);
  const tooMuch = await post('admin', { ...payout, amount: '999.99', requestKey: randomUUID() });
  assert([400, 409].includes(tooMuch.status));
  assert.equal(await db.companyProfitPayout.count(), 1);
  const dealerBalance = money(internal.balances[0].balance);
  const manual = { beneficiary: 'DEALER', userId: users.dealer.id, amount: dealerBalance, reference: 'Fixture dealer settlement' };
  const competing = await Promise.all([post('admin2', { ...manual, requestKey: randomUUID() }), post('admin', { ...manual, requestKey: randomUUID() })]);
  assert.equal(competing.filter(r => [200, 201].includes(r.status)).length, 1, 'Only one admin can pay the remaining balance');
  assert(competing.some(r => [400, 409].includes(r.status)));
  const dealerPaid = (await get('dealer', '/me').expect(200)).body;
  assert.equal(money(dealerPaid.balances[0].balance), '0.00');
  assert.equal(dealerPaid.payouts.length, 1);
  const history = (actor, beneficiary, userId, page) => get(actor, '/admin/payouts?' + new URLSearchParams({
    beneficiary, ...(userId == null ? {} : { userId }), ...(page == null ? {} : { page }),
  }));
  for (const actor of ['dealer', 'client', 'yadriel']) await history(actor, 'YADRIEL', users.yadriel.id).expect(403);
  for (const [type, id] of [['AUTHENTIC', null], ['IMPACT_PLUS', users.yadriel.id], ['DEALER', null], ['DEALER', '01']])
    await history('admin', type, id).expect(400);
  await history('admin', 'DEALER', users.dealer.id, '0').expect(400);
  for (const [type, id, refs] of [
    ['DEALER', users.dealer.id, [manual.reference]], ['YADRIEL', users.yadriel.id, [payout.reference]],
    ['ANTHONY', users.anthony.id, []], ['IMPACT_PLUS', null, []],
  ]) {
    const view = (await history('admin2', type, id).expect(200)).body;
    assert.deepEqual(view.account, { beneficiary: type, userId: id });
    assert.deepEqual(view.payouts.map(row => row.reference), refs);
    assert(view.payouts.every(row => row.recordedById && row.createdAt && row.amount && !row.requestKey));
  }
  console.log('PASS account payout history is admin-only and isolates all four beneficiary types');
  console.log('PASS two uninvolved administrators, account isolation, dealer history, manual payout contention and maximum balance');
}

async function checkUpgrade(http, applyAutomaticMigration, applyExpenseMigration) {

  const legacy = await createOrder('SPLIT-LEGACY');
  const original = await makeCharge(legacy, 'frozen_legacy', before, [{ parts: { material: '53.50' } }]);
  const plan = await db.companyProfitPlan.create({ data: { version: 9001, enabled: false,
    effectiveAt: before, validatedAt: before, retiredAt: new Date(+before + 1000),
    yadrielUserId: users.yadriel.id, anthonyUserId: users.anthony.id } });
  await db.companyProfitOrder.create({ data: { estimateId: legacy.estimate.id, planId: plan.id, planVersion: plan.version,
    effectiveAt: before, yadrielUserId: users.yadriel.id, anthonyUserId: users.anthony.id, dealerUserId: users.dealer.id } });
  await db.companyProfitCapture.create({ data: { estimateId: legacy.estimate.id, ...original.descriptor } });
  await run(legacy);
  const journal = await entries(original);
  assertCapture(await capture(original), '10.00', '0.00');
  assert.equal(journal.length, 1);
  const previousView = (await http.get('/company-profits/admin').set('fixture-actor', 'admin').expect(200)).body;
  assert(previousView.balances.some(b => b.beneficiary === 'YADRIEL' && b.balance === '2.50'));
  const editor = (await http.get('/company-profits/plans/editor').set('fixture-actor', 'admin').expect(200)).body;
  assert.equal(editor.schemaPending, true);

  applyAutomaticMigration();
  const enrollment = await db.companyProfitEnrollment.findUniqueOrThrow({ where: { id: 1 } });
  assert.equal(enrollment.cutoffAt.toISOString(), cutoff.toISOString());
  assert.equal(await db.companyProfitPendingCapture.count(), 0);
  const { recoverCompanyProfitReceipts } = require('../src/company-profits/company-profit-recovery');
  await recoverCompanyProfitReceipts(db, 1);
  assert.equal(await db.companyProfitPendingCapture.count(), 3, 'All pre-upgrade eligible groups across single-receipt pages');
  const nextView = (await http.get('/company-profits/admin').set('fixture-actor', 'admin').expect(200)).body;
  assert.deepEqual(nextView.balances, previousView.balances);
  await run(legacy, original);
  assert.deepEqual(await entries(original), journal);
  await expenseTests.checkMigration({ http, users, db, migrate: applyExpenseMigration });
  await db.$transaction([
    db.companyProfitEntry.deleteMany({ where: { stripeChargeId: original.charge.id } }),
    db.companyProfitCapture.delete({ where: { stripeChargeId: original.charge.id } }),
    db.companyProfitOrder.delete({ where: { estimateId: legacy.estimate.id } }),
    db.companyProfitPlan.delete({ where: { id: plan.id } }),
  ]);
  console.log('PASS upgrade preserves prior frozen allocations and journal; durable cutoff is 2026-12-07 midnight Miami');
}

async function seedHandoff() {
  const order = await createOrder('SPLIT-HANDOFF');
  const prior = await makeCharge(order, 'handoff_prior', before, [{ parts: { material: '26.75' } }]);
  const at = await makeCharge(order, 'handoff_at', cutoff, [{ parts: { material: '26.75' } }]);
  const later = await makeCharge(order, 'handoff_later', after, [{ parts: { material: '26.75' } }, { parts: { material: '26.75' } }]);
  // The previous handler wrote the receipt and the fee for "at", without calling the new ledger.
  await reviewedRefund(order, later, 're_handoff_before_plan', 2675);
  const pendingFeeOrder = await createOrder('SPLIT-PENDING-FEE');
  const pendingFee = await makeCharge(pendingFeeOrder, 'pending_fee', after, [{ parts: { material: '107.00' } }], null);
  const corruptOrder = await createOrder('SPLIT-INCONSISTENT-RECEIPTS');
  const corrupt = await makeCharge(corruptOrder, 'inconsistent_handoff', after, [{ parts: { material: '53.50' } }, { parts: { material: '53.50' } }]);
  await db.paymentReceipt.update({ where: { sourceKey: 'stripe:' + corrupt.charge.id + ':' + corrupt.payments[0].id },
    data: { paidAt: before } });
  const invalid = await makeCharge(corruptOrder, 'handoff_identity', after, [{ parts: { material: '1.07' } }]);
  await db.paymentReceipt.update({ where: { sourceKey: 'stripe:' + invalid.charge.id + ':' + invalid.payments[0].id },
    data: { sourceKey: 'missing-confirmation-evidence' } });
  const unverifiedOrder = await createOrder('SPLIT-NO-RECEIPT');
  const unverified = await db.payment.create({ data: { idEst: unverifiedOrder.estimate.id, userId: users.dealer.id,
    type: 'INSTALLMENT', sequence: ++unverifiedOrder.sequence, amount: '1.00', status: 'PAID', paidAt: after,
    stripeSessionId: 'cs_split_no_proof', stripePaymentIntentId: 'pi_split_no_proof' } });
  return { order, prior, at, later, pendingFee, corruptOrder, corrupt, invalid, unverified };
}

async function firstAccountAssignment(http, handoff) {
  const base = '/company-profits/plans';
  const post = (path, body, actor = 'admin') => http.post(base + path).set('fixture-actor', actor).send(body);
  const adminView = async () => (await http.get('/company-profits/admin').set('fixture-actor', 'admin').expect(200)).body;
  const initial = (await http.get(base + '/editor').set('fixture-actor', 'admin').expect(200)).body;
  assert.equal(initial.latestPublishedPlanId, null);
  const { order, prior, at, later, pendingFee, corruptOrder, corrupt, invalid, unverified } = handoff;
  await Promise.all([run(order, prior), run(order, later), run(order, later)]);
  // The old handler writes a receipt after the original sweep, while the new application is offline.
  await app.close();
  const lateOrder = await createOrder('SPLIT-AFTER-MIGRATION');
  const lateHandoff = await makeCharge(lateOrder, 'late_handler_handoff', after, [{ parts: { material: '107.00' } }]);
  const lateWhere = { where: { stripeChargeId: lateHandoff.charge.id } };
  assert.equal(await db.companyProfitPendingCapture.count(lateWhere), 0);
  await db.$disconnect();
  http = await createHttpFixture();
  const deadline = Date.now() + 6000;
  while (!(await db.companyProfitPendingCapture.count(lateWhere)) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await db.companyProfitPendingCapture.count(lateWhere), 1, 'Startup alone recovers the receipt before any HTTP request');
  const view = await adminView();
  assert.equal(view.cutoffAt, cutoff.toISOString());
  assert.equal(view.pendingCount, 4);
  assert(view.receiptReviewCount >= 2);
  assert(view.receiptReviews.some(r => r.stripeChargeId === corrupt.charge.id && r.reason === 'RECEIPT_TIME_CONFLICT'));
  assert(view.receiptReviews.some(r => r.stripeChargeId === invalid.charge.id && r.reason === 'RECEIPT_IDENTITY'));
  assert(view.unverifiedPayments.some(p => p.paymentId === unverified.id));
  const unverifiedLedger = () => db.companyProfitUnverifiedPayment.findMany({ where: { paymentId: unverified.id } });
  const recorded = await unverifiedLedger();
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stripeReference, unverified.stripePaymentIntentId);
  assert.equal(recorded[0].recordedPaidAt.toISOString(), unverified.paidAt.toISOString());
  await db.payment.update({ where: { id: unverified.id }, data: { status: 'PENDING', paidAt: null,
    stripePaymentIntentId: 'pi_split_reused', stripeSessionId: 'cs_split_reused' } });
  const reused = (await adminView()).unverifiedPayments.filter(p => p.paymentId === unverified.id);
  assert.equal(reused.length, 1, 'Changing the operational payment cannot hide the original missing receipt');
  assert.equal(reused[0].stripeReference, unverified.stripePaymentIntentId);
  assert.deepEqual(await unverifiedLedger(), recorded);
  const expected = [at, later, pendingFee, lateHandoff];
  for (const item of expected) {
    const p = view.pendingCaptures.find(row => row.stripeChargeId === item.charge.id);
    assert(p && p.effectiveAt === item.descriptor.effectiveAt.toISOString());
  }
  assert.equal(await db.companyProfitCapture.count(), 0);
  assert.equal(await db.companyProfitEntry.count(), 0);
  assert.equal(await db.companyProfitPendingCapture.count({ where: { stripeChargeId: corrupt.charge.id } }), 0);
  await run(corruptOrder, corrupt);
  await run(corruptOrder, invalid);
  assert.equal(await db.companyProfitPendingCapture.count({ where: { stripeChargeId: corrupt.charge.id } }), 0,
    'A conflicting group previously flagged for review cannot be enrolled on a later replay');
  assert.equal(await db.companyProfitPendingCapture.count({ where: { stripeChargeId: invalid.charge.id } }), 0);
  assert.equal(await db.companyProfitPendingCapture.count({ where: { stripeChargeId: prior.charge.id } }), 0);
  const terms = { yadrielUserId: users.yadriel.id, anthonyUserId: users.anthony.id };
  const key = { ...terms, requestKey: randomUUID() };
  const draft = await db.companyProfitPlanDraft.create({ data: { yadrielUserId: users.partnerC.id,
    anthonyUserId: users.partnerD.id, materialImpactBps: 3000, authenticYadrielBps: 7500 } });
  const draftSave = { ...terms, materialImpactBps: 9000, requestKey: randomUUID() };
  await post('/drafts', draftSave).expect(409);
  await post('/drafts', { ...draftSave, draftId: draft.id, revision: draft.revision }).expect(409);
  await post('/drafts/' + draft.id + '/publish', { revision: draft.revision,
    expectedLatestPlanId: null, requestKey: randomUUID() }).expect(409);
  await http.post(base + '/accounts').send(key).expect(401);
  for (const actor of ['dealer', 'tech', 'client', 'partnerB']) await post('/accounts', key, actor).expect(403);
  for (const id of [terms.yadrielUserId, users.dealer.id, users.tech.id, users.inactive.id, users.deleted.id,
    2000000000, '2', true, 1.5, 0, null, undefined]) {
    await post('/accounts', { ...key, anthonyUserId: id }).expect(400);
  }
  for (const extra of [{ materialImpactBps: 7000 }, { authenticYadrielBps: 2500 }, { installationImpactBps: 5000 },
    { effectiveAt: '2000-01-01T00:00:00.000Z' }, { requestKey: 'invalid' }]) {
    await post('/accounts', { ...key, ...extra }).expect(400);
  }
  assert.equal(await db.companyProfitPlan.count(), 0);
  assert.equal(await db.companyProfitPlanAction.count(), 0);
  assert.equal(await db.companyProfitPlanDraft.count(), 1);
  assert.equal((await adminView()).pendingCount, 4);
  console.log('PASS first setup rejects unauthorized actors, invalid account IDs, client rates/dates and the prior draft endpoints');
  const receiptState = await db.paymentReceipt.findMany({ orderBy: { id: 'asc' } });
  const paymentState = await db.payment.findMany({ orderBy: { id: 'asc' } });
  const [first, retried] = await Promise.all([post('/accounts', key).expect(201), post('/accounts', key).expect(201)]);
  assert.deepEqual(first.body, retried.body);
  assert.equal(first.body.effectiveAt, cutoff.toISOString());
  assert.deepEqual([first.body.yadrielUserId, first.body.anthonyUserId], [terms.yadrielUserId, terms.anthonyUserId]);
  assert.deepEqual([first.body.materialImpactBps, first.body.authenticYadrielBps, first.body.installationImpactBps], [5000, 5000, 10000]);
  assert.equal((await post('/accounts', { ...terms, requestKey: randomUUID() }, 'admin2').expect(201)).body.id, first.body.id);
  await post('/accounts', key, 'admin2').expect(409);
  await post('/accounts', { ...key, anthonyUserId: users.partnerB.id }).expect(409);
  await post('/accounts', { ...key, anthonyUserId: users.partnerB.id, requestKey: randomUUID() }).expect(409);
  assert.equal(await db.companyProfitPlan.count(), 1);
  const actions = await db.companyProfitPlanAction.findMany();
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, 'ACCOUNTS_SAVED');
  assert.equal(actions[0].requestKey, key.requestKey);
  assert.equal(actions[0].actorId, users.admin.id);
  assert.equal(actions[0].planId, first.body.id);
  assert.deepEqual(actions[0].result, first.body);
  assert.deepEqual(await db.companyProfitPlanDraft.findUniqueOrThrow({ where: { id: draft.id } }), draft);
  assert.equal((await db.companyProfitEnrollment.findUniqueOrThrow({ where: { id: 1 } })).firstConfirmedPlanId, first.body.id);
  console.log('PASS one account save creates the fixed base, preserves an unrelated draft and audits concurrent/retried requests once');
  assert.equal(await db.companyProfitPendingCapture.count(), 0);
  assert.equal(await db.companyProfitCapture.count(), 4);
  assert.equal(await db.companyProfitOrder.count({ where: { estimateId: unverified.idEst } }), 0,
    'Neither the old unverified payment nor the reused row creates payable earnings');
  assert.deepEqual(await unverifiedLedger(), recorded);
  assert.equal(await db.companyProfitCapture.count({ where: { stripeChargeId: prior.charge.id } }), 0);
  assert.equal(await db.companyProfitCapture.count({ where: { stripeChargeId: corrupt.charge.id } }), 0);
  assertCapture(await capture(at), '5.00', '0.00');
  assertCapture(await capture(later), '5.00', '0.00');
  assert((await capture(later)).evidence.refundIds.includes('re_handoff_before_plan'));
  assert.equal((await capture(pendingFee)).status, 'PROVISIONAL');
  const frozen = await db.companyProfitOrder.findUniqueOrThrow({ where: { estimateId: order.estimate.id } });
  assert.equal(frozen.planId, first.body.id);
  assert.deepEqual(await db.paymentReceipt.findMany({ orderBy: { id: 'asc' } }), receiptState);
  assert.deepEqual(await db.payment.findMany({ orderBy: { id: 'asc' } }), paymentState);
  assert.equal(await db.companyProfitPayout.count(), 0);
  const journal = await entries(later);
  await Promise.all([run(order, prior), run(order, at), run(order, later), adminView()]);
  assert.deepEqual(await entries(later), journal);
  pendingFee.charge.balance_transaction = { id: 'txn_late_after_binding', fee: 100, currency: 'usd' };
  await db.$transaction(async tx => {
    await captureProcessing(tx, stripe, pendingFee.charge, []);
  });
  assert.equal((await capture(pendingFee)).status, 'PROVISIONAL');
  await reviewedRefund(order, at, 're_handoff_after_booking', 2675, 0, false);
  assertCapture(await capture(at), '5.00', '0.00');
  const { refreshCompanyProfitBatch } = require('../src/company-profits/company-profit-recovery');
  await refreshCompanyProfitBatch(db, 25);
  assert.equal((await capture(pendingFee)).status, 'SETTLED');
  assertCapture(await capture(pendingFee), '19.50', '0.00');
  assertCapture(await capture(at), '0.00', '0.00');
  assert.equal((await entries(at)).at(-1).kind, 'REFUND');
  const updated = await entries(at);
  await refreshCompanyProfitBatch(db, 25);
  assert.deepEqual(await entries(at), updated);
  const priorPosting = await entries(lateHandoff);
  const contradictory = { descriptor: { ...lateHandoff.descriptor, effectiveAt: new Date(+after + 1000) } };
  await run(lateOrder, contradictory);
  const held = await capture(lateHandoff);
  assert.equal(held.status, 'PROVISIONAL');
  assertCapture(held, '20.00', '0.00');
  const heldJournal = await entries(lateHandoff);
  assert.deepEqual(heldJournal.slice(0, -1), priorPosting);
  assert.equal(heldJournal.at(-1).kind, 'REVIEW');
  assert.equal(heldJournal.at(-1).material.toFixed(2), '0.00');
  await run(lateOrder, contradictory);
  assert.deepEqual(await entries(lateHandoff), heldJournal);
  console.log('PASS conflicting replay after settlement holds the audited amount with one zero-value review entry');
  console.log('PASS unverified Stripe payment remains visible with its original reference after its payment row is reused');
  console.log('PASS restart recovers coherent old-handler receipts at/after cutoff, rejects pre-cutoff replay and inconsistent receipts');
  console.log('PASS a single account assignment reconciles pending charges while retaining the refund and provisional fee');
  console.log('PASS exactly-once allocation with unchanged operational payments; worker recovers old handler late fee and refund after booking');
  return { http, plan: first.body };
}

async function legacyPlanIntervals(http, migrate) {
  const base = '/company-profits/plans';
  const save = (actor, body) => http.post(base + '/accounts').set('fixture-actor', actor).send(body);
  const confirmed = process.argv.includes('--legacy-confirmed');
  const covered = confirmed || process.argv.includes('--legacy-covered');
  const [{ now }] = await db.$queryRaw`SELECT UTC_TIMESTAMP(3) AS now`;
  const future = new Date(Math.ceil(Math.max(+now, +after) / 1000) * 1000 + 86400000);
  const oldAccounts = { yadrielUserId: users.yadriel.id, anthonyUserId: users.anthony.id };
  const current = await db.companyProfitPlan.create({ data: { version: 8, validatedAt: before, enabled: true,
    effectiveAt: covered ? before : after, retiredAt: future, ...oldAccounts,
    ...(confirmed ? { materialImpactBps: 6200, authenticYadrielBps: 3000 } : {}) } });
  const scheduled = await db.companyProfitPlan.create({ data: { version: 9, validatedAt: before, enabled: true,
    effectiveAt: future, yadrielUserId: users.future1.id, anthonyUserId: users.future2.id } });
  const gapOrder = await createOrder('SPLIT-LEGACY-GAP');
  const at = await makeCharge(gapOrder, 'legacy_gap', cutoff, [{ parts: { material: '53.50' } }]);
  const inheritedOrder = await createOrder('SPLIT-LEGACY-CURRENT');
  const active = await makeCharge(inheritedOrder, 'legacy_current', after, [{ parts: { material: '53.50' } }]);
  migrate();
  let oldAction;
  if (confirmed) {
    // Reproduce the existing two-step editor's committed version and audit record before the new endpoint runs.
    const draft = await db.companyProfitPlanDraft.create({ data: { ...oldAccounts, publishedPlanId: current.id,
      materialImpactBps: current.materialImpactBps, authenticYadrielBps: current.authenticYadrielBps } });
    oldAction = await db.companyProfitPlanAction.create({ data: { action: 'PUBLISHED', actorId: users.admin.id,
      draftId: draft.id, planId: current.id, requestKey: randomUUID(), payload: { draftId: draft.id, revision: 1, expectedLatestPlanId: null },
      result: JSON.parse(JSON.stringify(current)) } });
    await db.companyProfitEnrollment.update({ where: { id: 1 }, data: { firstConfirmedPlanId: current.id } });
  }
  const { recoverCompanyProfitReceipts } = require('../src/company-profits/company-profit-recovery');
  await recoverCompanyProfitReceipts(db, 1);
  const bound = order => db.companyProfitOrder.findUnique({ where: { estimateId: order.estimate.id } });
  assert.equal((await bound(gapOrder))?.planId ?? null, covered ? current.id : null);
  assert.equal((await bound(inheritedOrder)).planId, current.id);
  assert.equal(await db.companyProfitPendingCapture.count(), covered ? 0 : 1);
  const history = await entries(active);
  const originalBinding = await bound(inheritedOrder);
  let first;
  if (covered) {
    first = (await save('admin2', { ...oldAccounts, requestKey: randomUUID() }).expect(201)).body;
    assert.equal(first.id, current.id);
    await save('admin', { ...oldAccounts, anthonyUserId: users.client.id, requestKey: randomUUID() }).expect(409);
    assert.equal(await db.companyProfitPlan.count(), 2);
    if (confirmed) assert.deepEqual(await db.companyProfitPlanAction.findMany(), [oldAction]);
    else assert.equal(await db.companyProfitPlanAction.count({ where: { action: 'ACCOUNTS_SAVED', planId: current.id } }), 1);
  } else {
    const attempts = [
      { actor: 'admin', terms: { yadrielUserId: users.client.id, anthonyUserId: users.future2.id, requestKey: randomUUID() } },
      { actor: 'admin2', terms: { yadrielUserId: users.future1.id, anthonyUserId: users.client.id, requestKey: randomUUID() } },
    ];
    const race = await Promise.all(attempts.map(a => save(a.actor, a.terms)));
    assert.deepEqual(race.map(r => r.status).sort(), [201, 409], JSON.stringify(race.map(r => r.body)));
    const winner = race.findIndex(r => r.status === 201);
    first = race[winner].body;
    assert.equal(first.yadrielUserId, attempts[winner].terms.yadrielUserId);
    assert.equal(first.anthonyUserId, attempts[winner].terms.anthonyUserId);
    assert.equal(first.effectiveAt, cutoff.toISOString());
    assert.equal(first.retiredAt, current.effectiveAt.toISOString());
    assert.equal(await db.companyProfitPlan.count(), 3);
    const audit = await db.companyProfitPlanAction.findMany({ where: { action: 'ACCOUNTS_SAVED' } });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actorId, users[attempts[winner].actor].id);
    assert.equal(audit[0].requestKey, attempts[winner].terms.requestKey);
  }
  assert.equal((await db.companyProfitEnrollment.findUniqueOrThrow({ where: { id: 1 } })).firstConfirmedPlanId, first.id);
  assert.equal(await db.companyProfitPendingCapture.count(), 0);
  assert.equal((await bound(gapOrder)).planId, first.id);
  assert.deepEqual(await bound(inheritedOrder), originalBinding);
  assert.deepEqual(await entries(active), history);
  assertCapture(await capture(at), '10.00', '0.00');
  assert.deepEqual(await db.companyProfitPlan.findUnique({ where: { id: current.id } }), current);
  assert.deepEqual(await db.companyProfitPlan.findUnique({ where: { id: scheduled.id } }), scheduled);
  const futureOrder = await createOrder('SPLIT-LEGACY-SCHEDULED');
  const next = await makeCharge(futureOrder, 'legacy_future', future, [{ parts: { material: '53.50' } }]);
  await run(futureOrder, next);
  assert.equal((await bound(futureOrder)).planId, scheduled.id);
  if (confirmed) {
    console.log('PASS already-confirmed legacy accounts, custom percentages, version, audit and assigned orders remain intact');
    await expenseTests.checkLegacyRules({ http, users, plan: current });
  }
  else if (covered) console.log('PASS matching legacy plan covering the inclusive cutoff is reused without changing historical terms or orders');
  else console.log('PASS competing admins with different accounts produce one base for the gap while preserving active and future legacy versions');
}

async function main() {
  sql('CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci', false);
  created = true;
  assert.equal(sql('SELECT DATABASE()'), database);
  const migrations = fs.readdirSync('prisma/migrations', { withFileTypes: true })
    .filter(item => item.isDirectory()).map(item => item.name).sort();
  // Upgrade only the profit tables in stages. Seeding with the current Prisma client
  // already needs the latest user and payment columns, including header visibility.
  migrations.sort((a, b) => Number(a.includes('company_profit')) - Number(b.includes('company_profit')));
  const feature = migrations.findIndex(name => name.includes('company_profit'));
  assert(feature > 0);
  const migrate = names => sql(names.map(name => fs.readFileSync(path.join('prisma/migrations', name, 'migration.sql'), 'utf8')).join('\n'));
  migrate(migrations.slice(0, feature));
  require('ts-node/register/transpile-only');
  require('tsconfig-paths/register');
  const { PrismaService } = require('../src/prisma/prisma.service');
  db = new PrismaService({ datasources: { db: { url: url.toString() } } });
  const target = await db.$queryRawUnsafe('SELECT DATABASE() AS name');
  assert.equal(target[0].name, database);
  ledger = require('../src/company-profits/company-profit-ledger');
  components = require('../src/payments/processing-cost-snapshot');
  receipts = require('../src/payments/payment-ledger');
  captureProcessing = require('../src/payments/processing-costs').reconcileStripeProcessingCost;
  planTools = require('../src/payment-plans/payment-plan');
  for (const [name, role, mode] of [['admin', 'admin'], ['admin2', 'admin'], ['yadriel', 'client'],
    ['anthony', 'client'], ['dealer', 'dealer', 'INTERNAL'], ['client', 'client'],
    ['future1', 'client'], ['future2', 'client']]) await createAccount(name, role, mode);
  estimateStatus = await db.estimateStatus.upsert({ where: { name: 'Ordered' }, create: { name: 'Ordered' }, update: {} });
  orderStatus = await db.orderStatus.upsert({ where: { name: 'In process' }, create: { name: 'In process' }, update: {} });
  const http = await createHttpFixture();
  for (const [route, actor] of [['admin', 'admin'], ['me', 'dealer']]) {
    const unopened = await http.get('/company-profits/' + route).set('fixture-actor', actor).expect(200);
    assert.equal(unopened.body.schemaPending, true);
    assert.deepEqual(unopened.body.balances, []);
  }
  console.log('PASS read access before feature migrations');
  const editor = migrations.findIndex(name => name.includes('company_profit_plan_editor'));
  const automatic = migrations.findIndex((name, index) => index > editor && name.includes('company_profit'));
  const expenses = migrations.findIndex(name => name.endsWith('_company_profit_expenses'));
  assert(editor > feature && automatic > editor && expenses > automatic);
  migrate(migrations.slice(feature, automatic));
  if (process.argv.includes('--rounding')) {
    const rounding = migrations.findIndex(name => name.endsWith('_company_profit_rounding'));
    assert(rounding > expenses, 'An additive rounding migration must follow expenses');
    migrate(migrations.slice(automatic, rounding));
    await require('./test-company-profit-rounding.cjs').run({
      db, http, users, cutoff, createOrder, makeCharge, reviewedRefund, run, capture, entries,
      migrate: () => migrate(migrations.slice(rounding)),
    });
    return;
  }
  if (process.argv.some(arg => ['--legacy', '--legacy-covered', '--legacy-confirmed'].includes(arg))) {
    await legacyPlanIntervals(http, () => migrate(migrations.slice(automatic)));
    return;
  }
  const browser = process.argv.includes('--browser');
  const personalAccess = process.argv.includes('--earnings-access');
  const cleanSetup = browser || personalAccess || creditTests;
  const handoff = cleanSetup ? null : await seedHandoff();
  if (cleanSetup) {
    migrate(migrations.slice(automatic));
    assert.equal((await db.companyProfitEnrollment.findUniqueOrThrow({ where: { id: 1 } })).cutoffAt.toISOString(),
      cutoff.toISOString());
  } else await checkUpgrade(http, () => migrate(migrations.slice(automatic, expenses)), () => migrate(migrations.slice(expenses)));
  console.log('PASS applied ' + migrations.length + ' migrations to new loopback schema');
  for (const [name, role] of [['partnerA', 'client'], ['partnerB', 'operator'],
    ['partnerC', 'admin'], ['partnerD', 'client'], ['tech', 'technician'], ['inactive', 'client'], ['deleted', 'client']]) {
    await createAccount(name, role);
  }
  await db.user.update({ where: { id: users.inactive.id }, data: { isActive: false } });
  await db.user.update({ where: { id: users.deleted.id }, data: { deletedAt: new Date() } });
  const fixture = { app, db, http, users, cutoff, createOrder, makeCharge, run, capture, entries, ledger };
  if (creditTests) return creditTests.run(fixture);
  if (browser || personalAccess) {
    await createAccount('operator', 'operator');
    await createAccount('internalDealerZero', 'dealer', 'INTERNAL');
    await createAccount('internalSubdealer', 'dealer', 'INTERNAL', users.internalDealerZero.id);
    await createAccount('externalDealer', 'dealer', 'EXTERNAL');
    await createAccount('externalSubdealer', 'dealer', 'EXTERNAL', users.internalDealerZero.id);
    await createAccount('distributor', 'dealer', 'EXTERNAL', users.internalSubdealer.id);
  }
  if (personalAccess) {
    await require('./test-company-earnings-access.cjs').run(fixture);
    return;
  }
  if (browser) {
    await require('../../frontend/scripts/test-company-profit-plan-browser.cjs').run(fixture);
    return;
  }
  await expenseTests.checkUnlinked({ http, users, db });
  const first = await firstAccountAssignment(http, handoff);
  await accountingTests(first.plan);
  await permissionTests(first.http);
  await require('./test-company-profit-plan-editor.cjs').run({ ...fixture, app, http: first.http });
  await expenseTests.run({ ...fixture, app, http: first.http });
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  try {
    try { if (app) await app.close(); }
    finally { if (db) await db.$disconnect(); }
  } finally {
    if (created) {
      sql('DROP DATABASE ' + database, false);
      assert.equal(sql("SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = '" + database + "'", false), '0');
      console.log('Removed the disposable schema.');
    }
  }
});
