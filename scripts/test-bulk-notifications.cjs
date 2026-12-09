// Integration and browser fixtures use only a freshly created MySQL schema on loopback.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
process.chdir(path.resolve(__dirname, '..'));
const source = process.env.DATABASE_URL || require('dotenv').parse(fs.readFileSync('.env')).DATABASE_URL;
const url = new URL(source);
assert(url.protocol === 'mysql:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
const schema = 'impact_bulk_test_' + randomUUID().replaceAll('-', '');
assert.match(schema, /^impact_bulk_test_[a-f0-9]{32}$/);
url.hostname = '127.0.0.1';
url.pathname = '/' + schema;
url.search = ''; url.hash = '';
process.env.DATABASE_URL = url.toString();

function sql(statement, selected = true) {
  const binary = process.env.MYSQL_BIN || (process.platform === 'win32' ? 'C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysql.exe' : 'mysql');
  return execFileSync(binary, ['--no-defaults', '--protocol=tcp', '--host=127.0.0.1', '--port=' + (url.port || '3306'),
    '--user=' + decodeURIComponent(url.username), '--batch', '--skip-column-names', ...(selected ? [schema] : [])],
  { input: statement, env: { ...process.env, MYSQL_PWD: decodeURIComponent(url.password) }, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
}

const actors = {};
let created = false, app, db, queue, transport;
const delivered = [];
const useMockLive = { production: false, ready: () => true, emailLimit: () => 50, messageForSms: content => content.text,
  email: async (to, content, photo, promotionAddress) => { delivered.push({ channel: 'EMAIL', to, content, photo, promotionAddress }); return { status: 'ACCEPTED' }; },
  sms: async (to, content, mediaUrl) => { delivered.push({ channel: 'SMS', to, content, mediaUrl }); return { status: 'ACCEPTED', providerSid: (mediaUrl ? 'MM' : 'SM') + 'a'.repeat(32) }; },
  smsStatus: async () => ({ status: 'DELIVERED' })
};
async function seed() {
  const { SmsConsentService } = require('../src/sms/sms-consent.service');
  const preferences = new SmsConsentService(db);
  const { version } = await preferences.getProgram();
  async function create(key, role, flags = {}) {
    const record = await db.role.upsert({ where: { name: role }, create: { name: role }, update: {} });
    const serial = Object.keys(actors).length.toString().padStart(2, '0');
    const user = await db.user.create({ data: { username: 'fixture-' + key, firstName: key, lastName: 'Fixture',
      phone: flags.invalid ? null : '+130555501' + serial, email: flags.invalid ? null : key + '@example.invalid', password: 'fixture-unused',
      idRole: record.id, dealerMode: role === 'dealer' ? (flags.mode ?? 'INTERNAL') : undefined,
      parentDealerId: actors[flags.parent]?.id }, include: { role: true } });
    actors[key] = user;
    if (flags.service || flags.promo) await preferences.updatePreferences(user.id, {
      enabled: !!flags.service, promotionsEnabled: !!flags.promo, phone: user.phone, version,
    });
    if (flags.stop) await db.smsPhoneBlock.create({ data: { phone: user.phone } });
    if (flags.inactive) await db.user.update({ where: { id: user.id }, data: { isActive: false } });
  }
  await create('admin', 'admin', { service: true, promo: true });
  await create('operator', 'operator');
  await create('both', 'client', { service: true, promo: true });
  await create('service', 'client', { service: true });
  await create('blocked', 'client', { service: true, promo: true, stop: true });
  await create('inactive', 'client', { service: true, inactive: true });
  await create('invalid', 'client', { invalid: true });
  await create('unconfirmed', 'client');
  await create('dealer', 'dealer', { service: true });
  await create('subdealer', 'dealer', { parent: 'dealer', service: true });
  await create('distributor', 'dealer', { parent: 'subdealer', mode: 'EXTERNAL', service: true });
  return { preferences, version };
}

async function fixture() {
  const { Test } = require('@nestjs/testing');
  const { BulkLiveTransport } = require('../src/bulk-notifications/bulk-live-transport');
  const { BulkDeliveryQueue } = require('../src/bulk-notifications/bulk-delivery-queue');
  const configs = { NODE_ENV: 'development', EMAIL_DELIVERY_ENABLED: 'true', SMS_DELIVERY_ENABLED: 'true',
    NOTIFICATIONS_SMTP_HOST: 'smtp.example.invalid', NOTIFICATIONS_SMTP_USER: 'fixture@example.invalid',
    NOTIFICATIONS_SMTP_PASS: 'fixture-not-a-credential', NOTIFICATIONS_SMTP_FROM_EMAIL: 'fixture@example.invalid',
    TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_API_KEY_SID: 'SK' + 'b'.repeat(32), TWILIO_API_KEY_SECRET: 'fixture',
    TWILIO_MESSAGING_SERVICE_SID: 'MG' + 'c'.repeat(32),
  };
  transport = new BulkLiveTransport({ get: key => configs[key] });
  const configuredProduction = new BulkLiveTransport({ get: key => key === 'NODE_ENV' ? 'production' : configs[key] });
  assert.equal(configuredProduction.ready('EMAIL'), true);
  assert.equal(configuredProduction.ready('SMS'), true);
  const { Reflector } = require('@nestjs/core');
  const { ValidationPipe, UnauthorizedException } = require('@nestjs/common');
  const { BulkMmsMedia } = require('../src/bulk-notifications/bulk-mms-media');
  const { IS_PUBLIC_KEY } = require('../src/auth/public.decorator');
  const { PrismaService } = require('../src/prisma/prisma.service');
  const { BulkNotificationsModule } = require('../src/bulk-notifications/bulk-notifications.module');
  const { JwtAuthGuard } = require('../src/auth/guards/auth/auth.guard');
  const { RolesGuard } = require('../src/auth/guards/roles/roles.guard');
  const { ResponsePrivacyInterceptor } = require('../src/common/response-privacy.interceptor');
  const auth = { canActivate(ctx) {
    if (Reflect.getMetadata(IS_PUBLIC_KEY, ctx.getHandler())) return true;
    const req = ctx.switchToHttp().getRequest();
    const user = actors[req.get('fixture-actor')];
    if (!user) throw new UnauthorizedException();
    req.user = user;
    return true;
  } };
  const module = await Test.createTestingModule({ imports: [BulkNotificationsModule] })
    .overrideProvider(PrismaService).useValue(db)
    .overrideProvider(BulkMmsMedia).useValue(new BulkMmsMedia({ get: () => 'https://api.example.invalid' }))
    .overrideProvider(BulkLiveTransport).useValue(useMockLive).overrideGuard(JwtAuthGuard).useValue(auth).compile();
  queue = module.get(BulkDeliveryQueue);
  app = module.createNestApplication();
  app.setGlobalPrefix('api');
  app.useGlobalGuards(auth, new RolesGuard(module.get(Reflector)));
  app.useGlobalInterceptors(new ResponsePrivacyInterceptor());
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } }));
  await app.init();
  return require('supertest')(app.getHttpServer());
}

async function blockServiceNumber() {
  const phone = actors.service.phone;
  await db.smsPhoneBlock.upsert({ where: { phone }, create: { phone }, update: {} });
}

async function exercise(http, { preferences, version }) {
  const root = '/api/bulk-notifications';
  const post = (route, body, actor = 'admin') => http.post(root + route).set('fixture-actor', actor).send(body);
  const patch = (route, body, actor = 'admin') => http.patch(root + route).set('fixture-actor', actor).send(body);
  const get = (route, actor = 'admin') => http.get(root + route).set('fixture-actor', actor);
  await http.get(root + '/overview').expect(401);
  for (const actor of ['operator', 'both', 'dealer', 'subdealer', 'distributor']) {
    await get('/overview', actor).expect(403);
    await post('/users/search', { role: 'CLIENT', q: 'fixture' }, actor).expect(403);
    await post('/test', { confirmed: true }, actor).expect(403);
    await post('/drafts', {}, actor).expect(403);
    await http.post(root + '/media').set('fixture-actor', actor).expect(403);
  }
  const label = (await post('/labels', { name: 'Horario ficticio' }).expect(201)).body;
  await patch('/labels/' + label.id, { active: false }, 'operator').expect(403);
  const renamed = (await patch('/labels/' + label.id, { name: 'Horario de invierno' }).expect(200)).body;
  assert.deepEqual(renamed, { id: label.id, name: 'Horario de invierno', active: true });
  const search = (await post('/users/search', { role: 'DEALER', q: actors.dealer.email }).expect(201)).body;
  assert(JSON.stringify(search).includes(actors.dealer.username));
  assert(!JSON.stringify(search).includes(actors.dealer.phone));
  const audience = Object.fromEntries(['CLIENT', 'DEALER', 'SUBDEALER', 'DISTRIBUTOR'].map(role => [role, { mode: 'NONE', userIds: [] }]));
  audience.CLIENT.mode = 'ALL';
  audience.DEALER = { mode: 'SELECTED', userIds: [actors.dealer.id] };
  const content = { email: { subject: 'Opening hours', text: 'Visit us on Monday.', link: 'https://example.org/hours' },
    sms: { text: 'Monday hours', link: null }, photoId: null };
  const draft = { title: 'Winter hours', labelId: label.id, purpose: 'SERVICE', audience, content };
  const preview = async d => (await post('/preview', { draft: d }).expect(201)).body;
  const service = await preview(draft);
  assert.equal(service.selected, 7);
  assert.equal(service.channels.EMAIL.eligible, 5);
  assert.equal(service.overlap, 3);
  assert.equal(service.channels.SMS.eligible, 3);
  assert.equal(service.channels.SMS.reasons.INACTIVE, 1);
  assert.equal(service.channels.SMS.reasons.INVALID_DESTINATION, 1);
  assert.equal(service.channels.SMS.reasons.SMS_STOP, 1);
  const promo = await preview({ ...draft, purpose: 'PROMOTION' });
  assert.equal(promo.channels.EMAIL.eligible, 5);
  assert.equal(promo.overlap, 1);
  assert.equal(promo.channels.SMS.eligible, 1);
  assert.equal(promo.channels.SMS.reasons.NO_PROMOTION_CONSENT, 3);
  console.log('PASS admin-only, role search, all clients plus one dealer without descendants, valid email for both purposes, independent SMS consent and overlap');

  const sharp = require('sharp');
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#b6c6d2' } }).png().toBuffer();
  const photo = (await http.post(root + '/media').set('fixture-actor', 'admin').attach('file', png, 'fixture.png').expect(201)).body;
  const photoPath = '/media/' + photo.id;
  const image = await get(photoPath).expect(200);
  assert.equal(image.headers['content-type'], 'image/jpeg');
  assert.match(image.headers['cache-control'], /no-store/);
  assert.equal((await sharp(image.body).metadata()).exif, undefined);
  await get(photoPath, 'operator').expect(403);
  await http.post(root + '/media').set('fixture-actor', 'admin').attach('file', Buffer.from('Not a photo'), 'photo.jpg').expect(400);
  await post('/preview', { draft: { ...draft, content: { ...content, photoId: 'https://example.org' } } }).expect(400);

  const id = randomUUID();
  const reviewPath = '/drafts/' + id + '/review', confirmPath = '/drafts/' + id + '/confirm';
  const message = { ...draft, content: { ...content, photoId: photo.id } };
  const initial = (await post('/drafts', { id, revision: 0, draft: { ...message, purpose: null } }).expect(201)).body;
  await get('/history/' + id).expect(404);
  const missingPurpose = await post(reviewPath, { revision: initial.revision }).expect(400);
  assert.equal(missingPurpose.body.code, 'PURPOSE_REQUIRED');
  const ready = (await post('/drafts', { id, revision: initial.revision, draft: { ...message, title: 'First title' } }).expect(201)).body;
  const firstReview = (await post(reviewPath, { revision: ready.revision }).expect(201)).body;
  const saved = (await post('/drafts', { id, revision: ready.revision, draft: message }).expect(201)).body;
  assert(saved.revision > ready.revision);
  const stale = await post(confirmPath, { reviewId: firstReview.reviewId, revision: ready.revision, confirmed: true }).expect(409);
  assert.equal(stale.body.code, 'STALE_REVIEW');
  assert.equal((await get('/overview').expect(200)).body.history.length, 0);
  const review = (await post(reviewPath, { revision: saved.revision }).expect(201)).body;
  assert.notEqual(firstReview.reviewId, review.reviewId);
  const before = (await get('/overview').expect(200)).body;
  const consentBefore = await db.smsConsent.findMany({ orderBy: { userId: 'asc' } });
  const self = { purpose: 'SERVICE', content, confirmed: true, requestKey: randomUUID() };
  await post('/test', { ...self, confirmed: false }).expect(400);
  await post('/test', { ...self, email: actors.both.email }).expect(400);
  await post('/test', { ...self, phone: actors.both.phone }).expect(400);
  const probes = await Promise.all([post('/test', self), post('/test', self)]);
  assert(probes.every(res => res.status === 201));
  assert.match(probes[0].body.content.sms.text, /^\[PRUEBA\]/);
  assert.match(probes[0].body.content.email.subject, /^\[PRUEBA\]/);
  assert.deepEqual(probes[0].body.channels, ['EMAIL', 'SMS']);
  const withPhoto = await post('/test', { ...self, content: { ...content, photoId: photo.id }, requestKey: randomUUID() }).expect(201);
  assert.deepEqual(withPhoto.body.channels, ['EMAIL', 'SMS']);
  assert.equal(withPhoto.body.content.photoId, photo.id);
  const smsOnly = await post('/test', { ...self, content: { ...content, email: null, photoId: photo.id }, requestKey: randomUUID() }).expect(201);
  assert.deepEqual(smsOnly.body.channels, ['SMS']);
  assert.equal(smsOnly.body.content.photoId, null);
  assert.equal(await db.bulkNotificationSelfTest.count(), 3);
  const after = (await get('/overview').expect(200)).body;
  assert.deepEqual(after.history, before.history);
  assert.deepEqual(after.drafts, before.drafts);
  assert.deepEqual(await db.smsConsent.findMany({ orderBy: { userId: 'asc' } }), consentBefore);
  console.log('PASS private raster photo, email photos and plain SMS, marked self-test and idempotent retries leave audience, draft, history and preferences untouched');

  await blockServiceNumber();
  await db.user.update({ where: { id: actors.unconfirmed.id }, data: { email: 'changed@example.invalid' } });
  await db.user.update({ where: { id: actors.blocked.id }, data: { idRole: actors.operator.idRole } });
  await preferences.updatePreferences(actors.unconfirmed.id, { enabled: true, promotionsEnabled: false, version, phone: actors.unconfirmed.phone });
  const confirmation = { confirmed: true, revision: saved.revision, reviewId: review.reviewId };
  await post(confirmPath, { ...confirmation, confirmed: false }).expect(400);
  const deliveries = await Promise.all([post(confirmPath, confirmation), post(confirmPath, confirmation)]);
  assert(deliveries.every(res => res.status === 201));
  for (const res of deliveries) {
    assert.equal(res.body.summary.channels.SMS.eligible, 2);
    assert.equal(res.body.summary.channels.EMAIL.eligible, 3);
    assert.equal(res.body.summary.channels.EMAIL.reasons.NOT_REVIEWED, 1);
    assert.equal(res.body.summary.channels.EMAIL.reasons.ROLE_CHANGED, 1);
    assert.equal(res.body.summary.overlap, 2);
  }
  assert.deepEqual(deliveries[0].body, deliveries[1].body);
  const history = (await get('/overview').expect(200)).body.history;
  assert.equal(history.length, 1);
  assert.equal(history[0].simulated, true);
  assert.deepEqual(history[0].channels, ['EMAIL', 'SMS']);
  assert(!JSON.stringify(history).includes(actors.both.phone));
  assert(!JSON.stringify(history).includes(actors.both.email));
  assert.equal(await db.bulkNotificationRecipient.count({ where: { simulatedAt: { not: null } } }), 5);
  console.log('PASS reviewed destinations frozen across STOP, email and role changes; concurrent confirmation records one simulation');

  const archived = (await patch('/labels/' + label.id, { active: false }).expect(200)).body;
  assert.deepEqual(archived, { ...renamed, active: false });
  const unavailable = await post('/drafts', { id: randomUUID(), revision: 0, draft: message }).expect(400);
  assert.equal(unavailable.body.code, 'LABEL_UNAVAILABLE');
  const detail = await get('/history/' + id).expect(200);
  assert.match(detail.headers['cache-control'], /no-store/);
  assert.deepEqual(detail.body, { content: message.content });
  await http.get(root + '/history/' + id).expect(401);
  await get('/history/' + id, 'operator').expect(403);
  await get('/drafts/' + id).expect(404);
  await post('/drafts', { id, revision: saved.revision, draft: { ...message, title: 'Attempted overwrite' } }).expect(409);
  await post(reviewPath, { revision: saved.revision }).expect(409);
  assert.deepEqual((await get('/overview').expect(200)).body.history, history);
  assert.deepEqual((await get('/history/' + id).expect(200)).body, detail.body);
  const remove = (draftId, revision, actor = 'admin') =>
    http.delete(root + '/drafts/' + draftId).set('fixture-actor', actor).send({ revision });
  assert.equal((await remove(id, saved.revision).expect(409)).body.code, 'ALREADY_CONFIRMED');
  const disposableId = randomUUID(), keepId = randomUUID();
  const disposable = { ...message, labelId: null, title: 'Disposable draft' };
  const createDraft = async (id, title) => (await post('/drafts', { id, revision: 0, draft: { ...disposable, title } }).expect(201)).body;
  const target = await createDraft(disposableId, disposable.title);
  await createDraft(keepId, 'Keep this draft');
  const updatedDraft = (await post('/drafts', { id: disposableId, revision: target.revision, draft: { ...disposable, title: 'Updated draft' } }).expect(201)).body;
  const pending = (await post('/drafts/' + disposableId + '/review', { revision: updatedDraft.revision }).expect(201)).body;
  await http.delete(root + '/drafts/' + disposableId).send({ revision: updatedDraft.revision }).expect(401);
  await remove(disposableId, updatedDraft.revision, 'operator').expect(403);
  await remove(disposableId, 0).expect(400);
  assert.equal((await remove(disposableId, target.revision).expect(409)).body.code, 'STALE_DRAFT');
  assert.ok(await db.bulkNotificationReview.findUnique({ where: { id: pending.reviewId } }));
  await remove(disposableId, updatedDraft.revision).expect(204);
  await get('/drafts/' + disposableId).expect(404);
  await remove(disposableId, updatedDraft.revision).expect(404);
  await post('/drafts', { id: disposableId, revision: updatedDraft.revision, draft: disposable }).expect(404);
  await post('/drafts/' + disposableId + '/confirm', { ...pending, summary: undefined, confirmed: true }).expect(404);
  await get('/drafts/' + keepId).expect(200);
  assert.equal(await db.bulkNotificationReview.findUnique({ where: { id: pending.reviewId } }), null);
  assert.equal(await db.bulkNotificationRecipient.count({ where: { reviewId: pending.reviewId } }), 0);
  const afterDelete = (await get('/overview').expect(200)).body;
  assert.deepEqual(afterDelete.history, history);
  assert.deepEqual(afterDelete.labels.find(item => item.id === label.id), archived);
  assert.deepEqual((await get('/history/' + id).expect(200)).body, detail.body);
  console.log('PASS draft deletion requires current revision and admin; confirmed history, labels and other drafts are preserved');
  // Emulate the old JSON shape only inside the disposable fixture.
  await db.bulkNotificationDraft.update({ where: { id }, data: { content: message.content } });
  assert.deepEqual((await get('/overview').expect(200)).body.history[0].channels, ['EMAIL', 'MMS']);
  assert.deepEqual((await get('/history/' + id).expect(200)).body, detail.body);
  await db.bulkNotificationDraft.update({ where: { id }, data: { content: { ...message.content, photoDelivery: 'EMAIL_ONLY' } } });
  console.log('PASS purpose required independently of label, edits invalidate prior review, archived label and read-only history retain confirmed content without audience contacts');
}

async function exerciseLive(http) {
  assert.equal(transport.ready('EMAIL'), false);
  assert.equal(transport.ready('SMS'), false);
  assert.equal((await transport.email('nobody@example.invalid', { text: 'Never send', link: null, subject: 'Test' })).status, 'SKIPPED');
  assert.equal((await transport.sms('+13055550199', { text: 'Never send', link: null })).status, 'SKIPPED');
  await queue.processPending();
  assert.equal(delivered.length, 0);
  assert.equal(await db.bulkNotificationDelivery.count(), 0);
  const root = '/api/bulk-notifications';
  const post = (route, body) => http.post(root + route).set('fixture-actor', 'admin').send(body);
  const get = route => http.get(root + route).set('fixture-actor', 'admin');
  const audience = { CLIENT: { mode: 'SELECTED', userIds: [actors.both.id] } };
  const content = { email: { subject: 'Fixture', text: 'Never leaves test', link: null }, sms: null, photoId: null };
  async function ready(purpose, body = content) {
    const id = randomUUID();
    const saved = (await post('/drafts', { id, revision: 0, draft: { title: purpose, purpose, labelId: null, audience, content: body } }).expect(201)).body;
    const review = (await post('/drafts/' + id + '/review', { revision: saved.revision }).expect(201)).body;
    return { id, review, confirm: (simulation = false) =>
      post('/drafts/' + id + '/confirm', { reviewId: review.reviewId, revision: saved.revision, confirmed: true, simulation }) };
  }
  const preflight = await ready('SERVICE');
  assert.equal((await preflight.confirm().expect(409)).body.code, 'DELIVERY_MODE_CHANGED');
  useMockLive.production = true;
  assert.equal((await get('/overview').expect(200)).body.simulation, false);
  const promotionalDraftId = randomUUID();
  const promo = (await post('/drafts', { id: promotionalDraftId, revision: 0,
    draft: { title: 'Promotion', purpose: 'PROMOTION', labelId: null, audience, content } }).expect(201)).body;
  const denied = await post('/drafts/' + promotionalDraftId + '/review', { revision: promo.revision }).expect(503);
  assert.equal(denied.body.code, 'BULK_PROMO_ADDRESS_REQUIRED');
  assert.equal(delivered.length, 0);
  const service = await ready('SERVICE');
  assert.equal(service.review.summary.channels.EMAIL.eligible, 1, 'Service email does not require marketing permission');
  await service.confirm(true).expect(409);
  const confirmations = await Promise.all([service.confirm().expect(201), service.confirm().expect(201)]);
  assert.deepEqual(confirmations[0].body, confirmations[1].body);
  assert.equal(confirmations[0].body.simulated, false);
  assert.equal(await db.bulkNotificationDelivery.count({ where: { draftId: service.id } }), 1);
  await db.bulkNotificationDispatchSlot.updateMany({ data: { availableAt: new Date(0) } });
  await Promise.all([queue.processPending(), queue.processPending()]);
  assert.equal(delivered.filter(m => m.channel === 'EMAIL').length, 1);
  const history = (await get('/history/' + service.id).expect(200)).body;
  assert.deepEqual(history.delivery, [{ channel: 'EMAIL', status: 'ACCEPTED', count: 1 }]);
  await db.branding.create({ data: { type: 'COMPANY', name: 'Fixture only', street: '123 Fixture Lane', city: 'Miami', state: 'FL', postalCode: '33100' } });
  const approvedPromo = await ready('PROMOTION');
  assert.equal(approvedPromo.review.summary.channels.EMAIL.eligible, 1, 'No email preference is consulted');
  await approvedPromo.confirm().expect(201);
  await db.bulkNotificationDispatchSlot.updateMany({ data: { availableAt: new Date(0) } });
  await queue.processPending();
  assert.equal(delivered.filter(m => m.channel === 'EMAIL').length, 2);
  assert.equal(delivered[1].promotionAddress, '123 Fixture Lane, Miami FL 33100');
  assert.deepEqual((await get('/history/' + approvedPromo.id).expect(200)).body.delivery, [{ channel: 'EMAIL', status: 'ACCEPTED', count: 1 }]);
  const overview = (await get('/overview').expect(200)).body;
  assert.equal(overview.history.find(item => item.id === service.id).simulated, false);
  assert(overview.history.some(item => item.simulated), 'Old simulations keep their provenance');
  await db.smsPhoneBlock.deleteMany({ where: { phone: actors.both.phone } });
  const sms = await ready('SERVICE', { email: null, sms: { text: 'Fixture', link: null }, photoId: null });
  assert.equal(sms.review.summary.channels.SMS.eligible, 1);
  await sms.confirm().expect(201);
  await db.smsPhoneBlock.create({ data: { phone: actors.both.phone } });
  await queue.processPending();
  assert.deepEqual((await get('/history/' + sms.id).expect(200)).body.delivery, [{ channel: 'SMS', status: 'SKIPPED', count: 1 }]);
  assert.equal(delivered.filter(m => m.channel === 'SMS').length, 0);
  await db.smsPhoneBlock.deleteMany({ where: { phone: actors.both.phone } });
  const sms2 = await ready('SERVICE', { email: null, sms: { text: 'Second fixture', link: null }, photoId: null });
  await sms2.confirm().expect(201);
  await db.bulkNotificationDispatchSlot.updateMany({ data: { availableAt: new Date(0) } });
  await queue.processPending();
  await db.bulkNotificationDelivery.updateMany({ where: { draftId: sms2.id }, data: { nextCheckAt: new Date(0) } });
  await queue.processPending();
  assert.deepEqual((await get('/history/' + sms2.id).expect(200)).body.delivery, [{ channel: 'SMS', status: 'DELIVERED', count: 1 }]);
  assert.equal(delivered.filter(m => m.channel === 'SMS').length, 1);
  const photo = await db.bulkNotificationPhoto.create({ data: { id: randomUUID(), createdById: actors.admin.id,
    bytes: new Uint8Array([255, 216, 255, 217]) } });
  const mms = await ready('SERVICE', { email: null, sms: { text: 'Photo and caption', link: null }, photoId: photo.id, photoForPhone: true });
  await mms.confirm().expect(201);
  await db.bulkNotificationDispatchSlot.updateMany({ data: { availableAt: new Date(0) } });
  await queue.processPending();
  const phoneSends = delivered.filter(m => m.channel === 'SMS');
  assert.equal(phoneSends.length, 2, 'One earlier SMS and one MMS only');
  assert.equal(phoneSends[0].mediaUrl, undefined);
  assert.equal(phoneSends[1].content.text, 'Photo and caption');
  const url = new URL(phoneSends[1].mediaUrl);
  const route = url.pathname + url.search;
  await http.head(route).expect('Content-Type', /image\/jpeg/).expect(200);
  const fetched = await http.get(route).expect('Content-Type', /image\/jpeg/).expect(200);
  assert.deepEqual(fetched.body, Buffer.from(photo.bytes));
  await http.get(route.replace(photo.id, randomUUID())).expect(404);
  await http.get(url.pathname).expect(404);
  await http.get(root + '/media/' + photo.id).expect(401);
  const mmsHistory = (await get('/overview').expect(200)).body.history.find(item => item.id === mms.id);
  assert.deepEqual(mmsHistory.channels, ['MMS']);
  useMockLive.production = false;
  console.log('PASS live queue with fake providers, local transport lockout, service and promotional email without preferences, STOP before dispatch and SMS delivery receipt, and no duplicate sends');
}

async function main() {
  sql('CREATE DATABASE ' + schema + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci', false);
  created = true;
  assert.equal(sql('SELECT DATABASE()'), schema);
  const migrations = fs.readdirSync('prisma/migrations', { withFileTypes: true }).filter(dir => dir.isDirectory()).map(dir => dir.name).sort();
  assert(migrations.some(name => name.includes('bulk_notification')));
  const browserMode = process.argv.includes('--browser');
  const deliveryMigration = '20261208213000_bulk_notification_delivery';
  const migrationSql = name => fs.readFileSync(path.join('prisma/migrations', name, 'migration.sql'), 'utf8');
  sql(migrations.filter(name => !browserMode || name !== deliveryMigration).map(migrationSql).join('\n'));
  require('ts-node/register/transpile-only');
  require('tsconfig-paths/register');
  const { PrismaService } = require('../src/prisma/prisma.service');
  db = new PrismaService({ datasources: { db: { url: url.toString() } } });
  assert.equal((await db.$queryRawUnsafe('SELECT DATABASE() AS name'))[0].name, schema);
  const consents = await seed();
  const http = await fixture();
  if (browserMode) {
    await app.listen(0, '127.0.0.1');
    await require('../../frontend/scripts/test-bulk-notifications-browser.cjs').run({ api: await app.getUrl(), actors,
      beforeConfirm: blockServiceNumber,
      enableMockLive: async () => {
        sql(migrationSql(deliveryMigration));
        await db.branding.create({ data: { type: 'COMPANY', name: 'Fixture only', street: '123 Fixture Lane', city: 'Miami', state: 'FL', postalCode: '33100' } });
        useMockLive.production = true;
      } });
    assert.equal(delivered.length, 0, 'Browser fixture must not call a real or fake send transport');
  } else { await exercise(http, consents); await exerciseLive(http); }
  assert.deepEqual(await Promise.all([db.notification.count(), db.notificationEmail.count(), db.notificationSms.count(),
    db.accountWelcomeEmail.count(), db.accountWelcomeSms.count()]), [0, 0, 0, 0, 0]);
  console.log('PASS existing operational notification queues remain empty');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  try { try { if (app) await app.close(); } finally { if (db) await db.$disconnect(); } }
  finally {
    if (created) {
      sql('DROP DATABASE ' + schema, false);
      assert.equal(sql("SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name='" + schema + "'", false), '0');
      console.log('Removed the disposable bulk-notification schema.');
    }
  }
});
