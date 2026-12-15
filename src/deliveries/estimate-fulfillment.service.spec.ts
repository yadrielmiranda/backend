import { BadRequestException, ConflictException, NotFoundException, RequestMethod, ValidationPipe } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { Prisma } from '@prisma/client';
import { ROLES_KEY } from '@/auth/roles.decorator';
import { DeliveryCoverageService } from './delivery-coverage.service';
import { ClientDeliveryController } from './client-delivery.controller';
import { ClientDeliveryService } from './client-delivery.service';
import { ClientDeliveryAddressDto } from './dto/client-delivery.dto';
import { assertCheckoutFulfillment } from './estimate-fulfillment-policy';
import { EstimateFulfillmentController } from './estimate-fulfillment.controller';
import { EstimateFulfillmentService } from './estimate-fulfillment.service';
import { ClearEstimateFulfillmentDto, EstimateFulfillmentDto } from './dto/estimate-fulfillment.dto';
import { AddressConfirmationAddressDto } from './dto/address-confirmation.dto';
import { AddressCorrectionRequiredException, AddressLocationRequiredException } from './google-address-validation.service';

const owner: any = { id: 30, role: { name: 'dealer' } };
const admin: any = { id: 1, role: { name: 'admin' } };
const address = { street: '90 Destination Road', addressLine2: 'Unit 4', city: 'Orlando', state: 'FL', postalCode: '32801',
  confirmedLocation: { lat: 28.54, lng: -81.38 } };
const nextAddress = { ...address, street: '100 Another Road' };
const revision = 'ce614ced-70ad-46eb-9f9f-cd82700a3410';

function fixture() {
  const accounts = new Map<number, any>([
    [10, { id: 10, isActive: true, parentDealerId: null, networkSuspended: false }],
    [20, { id: 20, isActive: true, parentDealerId: 10, networkSuspended: false }],
    [30, { id: 30, isActive: true, parentDealerId: 20, networkSuspended: false }],
  ]);
  const estimate: any = { id: 7, idUser: 30, updatedAt: new Date('2026-12-01T00:00:00.000Z'), status: { name: 'Active' }, order: null, installationJob: null,
    payments: [], fulfillment: null, user: accounts.get(30),
    dealerNetworkSnapshot: { version: 1, rootMode: 'EXTERNAL', billingAccountId: 10, billingIndex: 0,
      nodes: [10, 20, 30].map(id => ({ id, mode: 'EXTERNAL' })) } };
  const configuration = { id: 1, revision: 2, street: '100 Warehouse Road', addressLine2: null,
    city: 'Miami', state: 'FL', postalCode: '33101', maxDeliveryMiles: new Prisma.Decimal('150') };
  const pricing: { basePrice: string | null; includedMiles: string | null; additionalMilePrice: string | null } = {
    basePrice: '600', includedMiles: '60', additionalMilePrice: '5',
  };
  const events: string[] = [];
  const clearEvents: Array<{ id: number }> = [];
  let atLock: (() => void) | null = null;
  const db: any = {
    estimate: { findUnique: jest.fn(async () => structuredClone(estimate)), update: jest.fn(async ({ data }) => {
      Object.assign(estimate, data); return structuredClone(estimate);
    }) },
    user: { findUnique: jest.fn(async ({ where }) => {
      const account = accounts.get(where.id);
      return account ? { ...account, parentDealer: accounts.get(account.parentDealerId) ?? null } : null;
    }) },
    estimateFulfillment: { upsert: jest.fn(async ({ create, update }) => {
      const data = estimate.fulfillment ? update : create;
      estimate.fulfillment = { estimateId: 7, orderId: null, ...data,
        quote: data.quote === Prisma.DbNull ? null : structuredClone(data.quote) };
      events.push('save');
      return structuredClone(estimate.fulfillment);
    }), deleteMany: jest.fn(async ({ where }) => {
      const selection = estimate.fulfillment;
      if (!selection || selection.estimateId !== where.estimateId || selection.revision !== where.revision ||
        selection.orderId !== where.orderId || !where.choice.in.includes(selection.choice)) return { count: 0 };
      estimate.fulfillment = null;
      events.push('clear');
      return { count: 1 };
    }) },
    order: { create: jest.fn(), update: jest.fn() },
    orderDelivery: { create: jest.fn(), update: jest.fn() },
    payment: { create: jest.fn(), update: jest.fn() },
    eventLog: {
      findFirst: jest.fn(async () => clearEvents.at(-1) ?? null),
      create: jest.fn(async ({ data }) => {
        const event = { id: clearEvents.length + 1, ...data };
        clearEvents.push(event); return event;
      }),
    },
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
      if (sql.join('').includes('warehouse_delivery_settings')) {
        events.push('warehouse-lock'); return [{ revision: configuration.revision }];
      }
      events.push('estimate-lock'); atLock?.(); return [{ id: 7 }];
    }),
  };
  let transactionQueue = Promise.resolve();
  db.$transaction = jest.fn(run => {
    const result = transactionQueue.then(() => run(db));
    transactionQueue = result.catch(() => undefined);
    return result;
  });
  const routes = { calculateDrivingRoute: jest.fn(async () => ({ distanceMeters: 160934, provider: 'GOOGLE_ROUTES', duration: '7000s' })) };
  const validation = { validateDeliveryAddress: jest.fn(async destination => ({ ...destination, placeId: 'private-google-place' })) };
  const warehouse = { find: jest.fn(async () => ({ configuration, pricing })) };
  const coverage = new DeliveryCoverageService(warehouse as any, validation as any, routes as any);
  const config = { getOrThrow: jest.fn(() => 'test-only-estimate-fulfillment-signing-key') };
  const service = new EstimateFulfillmentService(db, coverage, config as any);
  const controller = new EstimateFulfillmentController(service);
  const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
  return {
    estimate, accounts, configuration, pricing, db, routes, validation, warehouse, events, clearEvents, controller, coverage, pipe,
    atLock: (callback: () => void) => { atLock = callback; },
    get: (actor = owner) => controller.get({ user: actor } as any, 7),
    quote: async (input: unknown = address, actor = owner, id = 7) => controller.quote({ user: actor } as any, id,
      await pipe.transform(input, { type: 'body', metatype: AddressConfirmationAddressDto })),
    save: async (input: unknown, actor = owner, id = 7) => controller.save({ user: actor } as any, id,
      await pipe.transform(input, { type: 'body', metatype: EstimateFulfillmentDto })),
    clear: async (input: unknown, actor = owner, id = 7) => controller.clear({ user: actor } as any, id,
      await pipe.transform(input, { type: 'query', metatype: ClearEstimateFulfillmentDto })),
  };
}

async function selectDelivery(f: ReturnType<typeof fixture>, actor = owner, destination = address) {
  const state = await f.get(actor);
  const quote = await f.quote(destination, actor);
  return f.save({ choice: 'DELIVERY', revision: state.revision, address: destination, quoteKey: quote.quoteKey }, actor);
}

function profileFixture() {
  const f = fixture();
  const client = { id: f.estimate.idUser, role: { name: 'client' } };
  f.estimate.dealerNetworkSnapshot = null;
  Object.assign(f.estimate.user, { ...client, parentDealerId: null, registrationConsent: { consentText: '{"source":"REGISTRATION"}' } });
  f.db.user.updateMany = jest.fn(async ({ data }) => { Object.assign(f.estimate.user, data); return { count: 1 }; });
  f.db.clientDeliveryCoverageCheck = { upsert: jest.fn() };
  f.db.warehouseDeliverySettings = { findUnique: jest.fn(async () => ({ revision: f.configuration.revision })) };
  const profile = new ClientDeliveryController(new ClientDeliveryService(f.db, f.coverage));
  const request = { user: client } as any;
  const saveProfile = async (body: unknown) => profile.check(request,
    await f.pipe.transform(body, { type: 'body', metatype: ClientDeliveryAddressDto }));
  return { ...f, client, saveProfile, status: () => profile.status(request, f.estimate.id) };
}

async function expectCode(promise: Promise<unknown>, code: string) {
  try { await promise; } catch (error) {
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code });
    return;
  }
  throw new Error(`Expected ${code}`);
}

describe('Estimate fulfillment controller, real DTOs and delivery pricing', () => {
  it('keeps pickup payable before and after adding a missing address to the client profile', async () => {
    const f = profileFixture();
    const pickup = await f.save({ choice: 'PICKUP' }, f.client);
    const review = () => assertCheckoutFulfillment(f.estimate, { fulfillmentRevision: pickup.revision! });
    expect(review).not.toThrow();
    expect(await f.status()).toMatchObject({ canAddProfileAddress: true });
    expect(await f.saveProfile({ ...address, onlyIfMissing: true })).toMatchObject({
      address: { street: address.street }, estimatedPrice: { total: '800.00' }, canAddProfileAddress: false,
    });
    expect(await f.status()).toMatchObject({ canAddProfileAddress: false });
    expect(await f.get(f.client)).toEqual(pickup);
    expect(f.estimate.fulfillment).toMatchObject({ choice: 'PICKUP', quote: null });
    expect(f.db.estimateFulfillment.upsert).toHaveBeenCalledTimes(1);
    expect(review).not.toThrow();
  });

  it('keeps destination A after profile changes to B and requires a new quote and acceptance to switch the estimate', async () => {
    const f = profileFixture();
    await f.saveProfile(address);
    const accepted = await selectDelivery(f, f.client, address);
    expect(accepted.pricing.total).toBe('800.00');
    f.configuration.revision++;
    f.pricing.basePrice = '900';
    const destinationB = { ...nextAddress, confirmedLocation: { lat: 28.51, lng: -81.36 } };
    expect(await f.saveProfile(destinationB)).toMatchObject({ address: { street: destinationB.street }, estimatedPrice: { total: '1100.00' } });
    f.routes.calculateDrivingRoute.mockClear();
    expect(await f.get(f.client)).toEqual(accepted);
    expect(f.routes.calculateDrivingRoute).not.toHaveBeenCalled();
    expect(() => assertCheckoutFulfillment(f.estimate, { fulfillmentRevision: accepted.revision! })).not.toThrow();
    const quote = await f.quote(destinationB, f.client);
    expect(f.routes.calculateDrivingRoute).toHaveBeenCalledTimes(1);
    expect(quote.pricing.total).toBe('1100.00');
    expect(await f.get(f.client)).toEqual(accepted);
    const changed = await f.save({ choice: 'DELIVERY', revision: accepted.revision, address: destinationB, quoteKey: quote.quoteKey }, f.client);
    expect(changed).toMatchObject({ destination: destinationB, pricing: { total: '1100.00' } });
    expect(changed.revision).not.toBe(accepted.revision);
    expect(() => assertCheckoutFulfillment(f.estimate, { fulfillmentRevision: accepted.revision! })).toThrow(ConflictException);
    expect(f.db.user.updateMany).toHaveBeenCalledTimes(2);
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
    expect(f.db.payment.create).not.toHaveBeenCalled();
  });

  it('quotes, accepts and reads standard delivery without creating an order, delivery or payment', async () => {
    const f = fixture();
    expect(await f.get()).toEqual({ eligible: true, locked: false, choice: null, revision: null, pricing: null, destination: null });
    const quote = await f.quote();
    expect(quote).toMatchObject({ destination: address, pricing: { total: '800.00', roadMiles: '100.00',
      basePrice: '600.00', includedMiles: '60', additionalMiles: '40.00', additionalMilePrice: '5', additionalMileageCharge: '200.00' },
      quoteKey: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(quote).not.toHaveProperty('origin');
    expect(quote).not.toHaveProperty('routeProvider');
    expect(quote.destination).not.toHaveProperty('placeId');
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
    const saved = await f.save({ choice: 'DELIVERY', address, quoteKey: quote.quoteKey });
    expect(saved).toMatchObject({ eligible: true, locked: false, choice: 'DELIVERY', destination: address,
      revision: expect.any(String), pricing: { total: '800.00' } });
    expect(await f.get()).toEqual(saved);
    expect(f.estimate.fulfillment).toMatchObject({ estimateId: 7, orderId: null, acceptedById: 30, acceptedAt: expect.any(Date),
      quote: { revision: 2, distanceMeters: 160934, routeProvider: 'GOOGLE_ROUTES', maxDeliveryMiles: '150' } });
    expect(f.events).toEqual(['estimate-lock', 'warehouse-lock', 'save']);
    expect(f.validation.validateDeliveryAddress).toHaveBeenCalledWith(address,
      { suggestCorrections: true, allowLocationConfirmation: true });
    expect(f.routes.calculateDrivingRoute).toHaveBeenCalledWith(expect.objectContaining({ street: '100 Warehouse Road' }),
      expect.objectContaining({ ...address, placeId: 'private-google-place' }));
    for (const model of [f.db.estimate, f.db.order, f.db.orderDelivery, f.db.payment]) {
      if (model.update) expect(model.update).not.toHaveBeenCalled();
      if (model.create) expect(model.create).not.toHaveBeenCalled();
    }
  });

  it('normalizes the real address DTO and never accepts a client price', async () => {
    const f = fixture();
    const quote = await f.quote({ ...address, street: ` ${address.street} `, state: ' fl ', addressLine2: '  Unit 4  ' });
    expect(quote.destination).toEqual(address);
    await expect(f.save({ choice: 'DELIVERY', address, quoteKey: quote.quoteKey, total: '1.00' })).rejects.toBeInstanceOf(BadRequestException);
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
  });

  it.each([
    { choice: 'INSTALLATION' },
    { choice: 'DELIVERY' },
    { choice: 'DELIVERY', address, quoteKey: 'not-a-key' },
    { choice: 'DELIVERY', address: { ...address, postalCode: 'BAD' }, quoteKey: 'a'.repeat(64) },
    { choice: 'DELIVERY', address: { ...address, confirmedLocation: { lat: 100, lng: -80 } }, quoteKey: 'a'.repeat(64) },
    { choice: 'PICKUP', revision: 'bad-revision' },
  ])('rejects invalid selection DTO %#', async dto => {
    const f = fixture();
    await expect(f.save(dto)).rejects.toBeInstanceOf(BadRequestException);
    expect(f.db.$transaction).not.toHaveBeenCalled();
    expect(f.routes.calculateDrivingRoute).not.toHaveBeenCalled();
  });

  it('does not expose the controller to public or operational staff roles', () => {
    expect(Reflect.getMetadata(ROLES_KEY, EstimateFulfillmentController)).toEqual(['admin', 'dealer', 'client']);
  });

  it.each([
    ['administrator', admin, null],
    ['own dealer', owner, null],
    ['own client', { id: 30, role: { name: 'client' } }, null],
    ['billing parent', { id: 10, role: { name: 'dealer' } }, null],
    ['internal parent', { id: 20, role: { name: 'dealer' } }, 20],
    ['internal grandparent', { id: 10, role: { name: 'dealer' } }, 10],
  ])('allows quote/save/get by %s using the current ownership and saved network', async (_label, actor, internalId) => {
    const f = fixture();
    if (internalId) {
      f.estimate.dealerNetworkSnapshot.billingIndex = 2;
      f.estimate.dealerNetworkSnapshot.billingAccountId = 30;
      f.estimate.dealerNetworkSnapshot.nodes.find(node => node.id === internalId).mode = 'INTERNAL';
    }
    const result = await selectDelivery(f, actor);
    expect(result.choice).toBe('DELIVERY');
    expect(f.estimate.fulfillment.acceptedById).toBe(actor.id);
    expect(await f.get(actor)).toEqual(result);
  });

  it.each([
    ['external non-billing parent', { id: 20, role: { name: 'dealer' } }],
    ['unrelated dealer', { id: 99, role: { name: 'dealer' } }],
    ['unrelated customer', { id: 99, role: { name: 'client' } }],
    ['operator', { id: 1, role: { name: 'operator' } }],
    ['seller', { id: 30, role: { name: 'seller' } }],
    ['warehouse', { id: 30, role: { name: 'warehouse' } }],
    ['public token identity', { id: 30, role: undefined }],
  ])('hides estimate fulfillment from %s', async (_label, actor) => {
    const f = fixture();
    await expect(f.get(actor)).rejects.toBeInstanceOf(NotFoundException);
    await expect(f.quote(address, actor)).rejects.toBeInstanceOf(NotFoundException);
    await expect(f.save({ choice: 'PICKUP' }, actor)).rejects.toBeInstanceOf(NotFoundException);
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
    expect(f.routes.calculateDrivingRoute).not.toHaveBeenCalled();
  });

  it('requires current hierarchy access even when a saved internal node used to have access', async () => {
    const f = fixture();
    f.estimate.dealerNetworkSnapshot.nodes[1].mode = 'INTERNAL';
    f.accounts.get(30).parentDealerId = null;
    await expect(f.get({ id: 20, role: { name: 'dealer' } })).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each(['owner', 'parent'])('blocks a new selection when the %s account is suspended', async level => {
    const f = fixture();
    f.accounts.get(level === 'owner' ? 30 : 20).networkSuspended = true;
    expect((await f.get()).eligible).toBe(true);
    await expect(f.quote()).rejects.toThrow('New business is suspended');
    await expect(f.save({ choice: 'PICKUP' })).rejects.toThrow('New business is suspended');
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
  });

  it.each(['correction', 'location'])('propagates %s review without saving or calculating a route', async review => {
    const f = fixture();
    const error = review === 'correction' ? new AddressCorrectionRequiredException(nextAddress)
      : new AddressLocationRequiredException(address.confirmedLocation);
    f.validation.validateDeliveryAddress.mockRejectedValue(error);
    await expect(f.quote()).rejects.toBe(error);
    await expect(f.save({ choice: 'DELIVERY', address, quoteKey: 'a'.repeat(64) })).rejects.toBe(error);
    expect(f.routes.calculateDrivingRoute).not.toHaveBeenCalled();
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
  });

  it('rejects outside coverage and unavailable pricing without altering the selection', async () => {
    const f = fixture();
    const pickup = await f.save({ choice: 'PICKUP' });
    f.routes.calculateDrivingRoute.mockResolvedValue({ distanceMeters: 250000, provider: 'GOOGLE_ROUTES', duration: '9000s' });
    await expect(f.quote()).rejects.toMatchObject({ response: { code: 'DELIVERY_OUTSIDE_COVERAGE' } });
    expect(await f.get()).toEqual(pickup);
    f.routes.calculateDrivingRoute.mockResolvedValue({ distanceMeters: 160934, provider: 'GOOGLE_ROUTES', duration: '7000s' });
    f.pricing.basePrice = null;
    await expect(f.quote()).rejects.toThrow('Delivery pricing is currently unavailable.');
    expect(await f.get()).toEqual(pickup);
    expect(f.db.estimateFulfillment.upsert).toHaveBeenCalledTimes(1);
  });

  it.each(['tampered', 'address', 'actor', 'estimate', 'price', 'route', 'warehouse'])('binds the quote key to %s', async change => {
    const f = fixture();
    const quote = await f.quote();
    if (change === 'price') f.pricing.basePrice = '700';
    if (change === 'warehouse') f.configuration.revision++;
    if (change === 'route') f.routes.calculateDrivingRoute.mockResolvedValue({ distanceMeters: 161000, provider: 'GOOGLE_ROUTES', duration: '7000s' });
    const dto = { choice: 'DELIVERY', address: change === 'address' ? nextAddress : address,
      quoteKey: change === 'tampered' ? '0'.repeat(64) : quote.quoteKey };
    await expectCode(f.save(dto, change === 'actor' ? admin : owner, change === 'estimate' ? 8 : 7), 'FULFILLMENT_CHANGED');
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
  });

  it('does not invalidate a quote solely because travel time changes', async () => {
    const f = fixture();
    const quote = await f.quote();
    f.routes.calculateDrivingRoute.mockResolvedValue({ distanceMeters: 160934, provider: 'GOOGLE_ROUTES', duration: '8000s' });
    const saved = await f.save({ choice: 'DELIVERY', address, quoteKey: quote.quoteKey });
    expect(saved.pricing.total).toBe('800.00');
  });

  it('preserves the accepted quote and revision at the same destination after current rates change', async () => {
    const f = fixture();
    const accepted = await selectDelivery(f);
    const stored = structuredClone(f.estimate.fulfillment);
    f.configuration.revision++;
    f.pricing.basePrice = '900';
    f.warehouse.find.mockRejectedValue(new Error('Must reuse the accepted quote without current settings'));
    f.validation.validateDeliveryAddress.mockClear();
    f.routes.calculateDrivingRoute.mockClear();
    const quote = await f.quote();
    expect(quote.pricing.total).toBe('800.00');
    const repeated = await f.save({ choice: 'DELIVERY', revision: accepted.revision, address, quoteKey: quote.quoteKey });
    expect(repeated).toEqual(accepted);
    expect(f.estimate.fulfillment).toEqual(stored);
    expect(f.routes.calculateDrivingRoute).not.toHaveBeenCalled();
    expect(f.validation.validateDeliveryAddress).not.toHaveBeenCalled();
    expect(f.db.estimateFulfillment.upsert).toHaveBeenCalledTimes(1);
  });

  it('requotes an edited destination and requires cancellation before changing modes', async () => {
    const f = fixture();
    const first = await selectDelivery(f);
    f.pricing.basePrice = '900';
    const changed = await selectDelivery(f, owner, nextAddress);
    expect(changed.revision).not.toBe(first.revision);
    expect(changed.destination).toEqual(nextAddress);
    expect(changed.pricing.total).toBe('1100.00');
    await expectCode(f.save({ choice: 'PICKUP', revision: changed.revision }), 'FULFILLMENT_CHANGED');
    expect(await f.get()).toEqual(changed);
    await f.clear({ revision: changed.revision });
    const pickup = await f.save({ choice: 'PICKUP' });
    expect(pickup).toMatchObject({ choice: 'PICKUP', destination: null, pricing: null });
    expect(f.estimate.fulfillment.quote).toBeNull();
    expect(pickup.revision).not.toBe(changed.revision);
    const quote = await f.quote();
    expect(quote.pricing.total).toBe('1100.00');
    await expectCode(f.save({ choice: 'DELIVERY', revision: pickup.revision, address, quoteKey: quote.quoteKey }), 'FULFILLMENT_CHANGED');
    expect(await f.get()).toEqual(pickup);
  });

  it('keeps a repeated pickup idempotent and rejects a stale selection revision', async () => {
    const f = fixture();
    const pickup = await f.save({ choice: 'PICKUP' });
    expect(await f.save({ choice: 'PICKUP', revision: pickup.revision })).toEqual(pickup);
    expect(f.db.estimateFulfillment.upsert).toHaveBeenCalledTimes(1);
    await expectCode(f.save({ choice: 'PICKUP', revision }), 'FULFILLMENT_CHANGED');
    const quote = await f.quote();
    await expectCode(f.save({ choice: 'DELIVERY', address, quoteKey: quote.quoteKey, revision }), 'FULFILLMENT_CHANGED');
    expect(f.db.estimateFulfillment.upsert).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['paid', { status: 'PAID' }], ['refunded', { status: 'REFUNDED' }],
    ['paid timestamp', { status: 'UNPAID', paidAt: new Date() }],
    ['partial payment', { status: 'PENDING', netPaidBaseAmount: '1' }],
    ['refund history', { status: 'UNPAID', refundedAmount: '1' }],
    ['refund credit', { status: 'UNPAID', refundCreditAmount: '1' }],
    ['refund review', { status: 'UNPAID', refundReviewPending: true }],
    ['receipt', { status: 'UNPAID', receipts: [{ id: 1 }] }],
  ])('disables editing after %s history', async (_label, payment) => {
    const f = fixture();
    f.estimate.payments = [payment];
    expect(await f.get()).toMatchObject({ eligible: false, choice: null });
    await expectCode(f.quote(), 'FULFILLMENT_CHANGED');
    await expectCode(f.save({ choice: 'PICKUP' }), 'FULFILLMENT_CHANGED');
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
  });

  it.each(['order', 'inactive estimate', 'active installation'])('does not offer new pickup or delivery for %s', async reason => {
    const f = fixture();
    if (reason === 'order') f.estimate.order = { id: 40 };
    if (reason === 'inactive estimate') f.estimate.status.name = 'Canceled';
    if (reason === 'active installation') f.estimate.installationJob = { status: 'REQUESTED' };
    const state = await f.get();
    if (reason === 'active installation') expect(state.choice).toBe('INSTALLATION');
    else expect(state.eligible).toBe(false);
    await expectCode(f.quote(), 'FULFILLMENT_CHANGED');
    await expectCode(f.save({ choice: 'PICKUP' }), 'FULFILLMENT_CHANGED');
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
  });

  it('allows a new selection after cancellation of installation, without touching the installation', async () => {
    const f = fixture();
    f.estimate.installationJob = { status: 'CANCELED' };
    const saved = await f.save({ choice: 'PICKUP' });
    expect(saved.choice).toBe('PICKUP');
    expect(f.estimate.installationJob.status).toBe('CANCELED');
  });

  it('blocks checkout changes, while expired or failed sessions do not lock an unpaid estimate', async () => {
    const f = fixture();
    f.estimate.payments = [{ status: 'PENDING', stripeSessionId: 'cs_active' }];
    expect(await f.get()).toMatchObject({ eligible: true, locked: true });
    await expectCode(f.quote(), 'FULFILLMENT_CHECKOUT_ACTIVE');
    await expectCode(f.save({ choice: 'PICKUP' }), 'FULFILLMENT_CHECKOUT_ACTIVE');
    f.estimate.payments = [{ status: 'EXPIRED', stripeSessionId: 'cs_expired' }, { status: 'FAILED', stripeSessionId: 'cs_failed' }];
    expect((await f.save({ choice: 'PICKUP' })).choice).toBe('PICKUP');
  });

  it.each(['revision', 'checkout', 'payment', 'order', 'warehouse'])('rechecks %s while holding the estimate lock', async change => {
    const f = fixture();
    const quote = await f.quote();
    f.atLock(() => {
      if (change === 'revision') f.estimate.fulfillment = { estimateId: 7, choice: 'PICKUP', revision, quote: null };
      if (change === 'checkout') f.estimate.payments = [{ status: 'PENDING', stripeSessionId: 'cs_started' }];
      if (change === 'payment') f.estimate.payments = [{ status: 'PAID' }];
      if (change === 'order') f.estimate.order = { id: 40 };
      if (change === 'warehouse') f.configuration.revision++;
    });
    await expectCode(f.save({ choice: 'DELIVERY', address, quoteKey: quote.quoteKey }),
      change === 'checkout' ? 'FULFILLMENT_CHECKOUT_ACTIVE' : 'FULFILLMENT_CHANGED');
    expect(f.events[0]).toBe('estimate-lock');
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
  });

  it('rejects the stale half of competing saves under a serialized transaction', async () => {
    const f = fixture();
    const results = await Promise.allSettled([f.save({ choice: 'PICKUP' }), f.save({ choice: 'PICKUP' })]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(f.db.estimateFulfillment.upsert).toHaveBeenCalledTimes(1);
    expect(f.events.filter(event => event === 'estimate-lock')).toHaveLength(2);
  });
});

describe('Clearing an unpaid estimate fulfillment selection', () => {
  it('exposes DELETE with a required UUID query', async () => {
    expect(Reflect.getMetadata(METHOD_METADATA, EstimateFulfillmentController.prototype.clear)).toBe(RequestMethod.DELETE);
    const f = fixture();
    for (const query of [{}, { revision: null }, { revision: '' }, { revision: 'bad' }, { revision: [revision] }, { revision, choice: 'PICKUP' }]) {
      await expect(f.clear(query)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(f.db.$transaction).not.toHaveBeenCalled();
  });

  it.each(['PICKUP', 'DELIVERY'])('clears %s and returns the empty GET state without changing business records', async choice => {
    const f = fixture();
    const selected = choice === 'DELIVERY' ? await selectDelivery(f) : await f.save({ choice });
    const before = structuredClone(f.estimate);
    f.validation.validateDeliveryAddress.mockClear();
    f.routes.calculateDrivingRoute.mockClear();
    f.events.length = 0;
    const result = await f.clear({ revision: selected.revision });
    expect(result).toEqual({ eligible: true, locked: false, choice: null, revision: null, pricing: null, destination: null });
    expect(await f.get()).toEqual(result);
    expect(f.estimate.fulfillment).toBeNull();
    expect(f.db.estimateFulfillment.deleteMany).toHaveBeenCalledWith({ where: {
      estimateId: 7, revision: selected.revision, choice: { in: ['DELIVERY', 'PICKUP'] }, orderId: null,
    } });
    expect(f.events).toEqual(['estimate-lock', 'clear']);
    expect(f.db.estimate.update).not.toHaveBeenCalled();
    expect(f.db.eventLog.create).toHaveBeenCalledWith({ data: {
      action: 'DELETE', entityType: 'EstimateFulfillment', entityId: 7, userId: owner.id,
      message: 'Prepayment delivery or pickup selection cleared.',
    } });
    expect(f.estimate).toEqual({ ...before, fulfillment: null });
    expect(f.validation.validateDeliveryAddress).not.toHaveBeenCalled();
    expect(f.routes.calculateDrivingRoute).not.toHaveBeenCalled();
    for (const model of [f.db.order, f.db.orderDelivery, f.db.payment]) {
      expect(model.update).not.toHaveBeenCalled();
      expect(model.create).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['admin', admin, false], ['owner', owner, false],
    ['billing parent', { id: 10, role: { name: 'dealer' } }, false],
    ['internal parent', { id: 20, role: { name: 'dealer' } }, true],
  ])('allows clearing by the %s using the existing access policy', async (_label, actor, internal) => {
    const f = fixture();
    if (internal) f.estimate.dealerNetworkSnapshot.nodes[1].mode = 'INTERNAL';
    const saved = await f.save({ choice: 'PICKUP' });
    expect((await f.clear({ revision: saved.revision }, actor)).choice).toBeNull();
  });

  it.each([
    { id: 20, role: { name: 'dealer' } }, { id: 99, role: { name: 'client' } },
    { id: 99, role: { name: 'dealer' } }, { id: 1, role: { name: 'operator' } },
  ])('does not let an unauthorized account clear an accepted selection: %p', async actor => {
    const f = fixture();
    const saved = await f.save({ choice: 'PICKUP' });
    await expect(f.clear({ revision: saved.revision }, actor)).rejects.toBeInstanceOf(NotFoundException);
    expect(f.db.estimateFulfillment.deleteMany).not.toHaveBeenCalled();
    expect(f.db.estimate.update).not.toHaveBeenCalled();
  });

  it('rejects missing, stale and repeated selections, and cannot clear a newer choice', async () => {
    const f = fixture();
    await expectCode(f.clear({ revision }), 'FULFILLMENT_CHANGED');
    const first = await selectDelivery(f);
    const newer = await selectDelivery(f, owner, nextAddress);
    await expectCode(f.clear({ revision: first.revision }), 'FULFILLMENT_CHANGED');
    expect(await f.get()).toEqual(newer);
    await f.clear({ revision: newer.revision });
    await expectCode(f.clear({ revision: newer.revision }), 'FULFILLMENT_CHANGED');
    expect(f.db.estimateFulfillment.deleteMany).toHaveBeenCalledTimes(1);
  });

  it.each(['checkout', 'paid', 'partial', 'refunded', 'receipt', 'order', 'linked selection', 'inactive', 'installation', 'installation selection', 'suspended'])
    ('preserves the selection when %s blocks editing', async block => {
      const f = fixture();
      const saved = await f.save({ choice: 'PICKUP' });
      if (block === 'checkout') f.estimate.payments = [{ status: 'PENDING', stripeSessionId: 'cs_open' }];
      if (block === 'paid') f.estimate.payments = [{ status: 'PAID' }];
      if (block === 'partial') f.estimate.payments = [{ status: 'PENDING', netPaidBaseAmount: '10' }];
      if (block === 'refunded') f.estimate.payments = [{ status: 'REFUNDED' }];
      if (block === 'receipt') f.estimate.payments = [{ status: 'UNPAID', receipts: [{ id: 1 }] }];
      if (block === 'order') f.estimate.order = { id: 40 };
      if (block === 'linked selection') f.estimate.fulfillment.orderId = 40;
      if (block === 'inactive') f.estimate.status.name = 'Expired';
      if (block === 'installation') f.estimate.installationJob = { status: 'REQUESTED' };
      if (block === 'installation selection') f.estimate.fulfillment.choice = 'INSTALLATION';
      if (block === 'suspended') f.estimate.user.networkSuspended = true;
      const before = structuredClone(f.estimate);
      await expect(f.clear({ revision: saved.revision })).rejects.toBeInstanceOf(ConflictException);
      expect(f.db.estimateFulfillment.deleteMany).not.toHaveBeenCalled();
      expect(f.db.estimate.update).not.toHaveBeenCalled();
      expect(f.estimate).toEqual(before);
    });

  it.each(['revision', 'checkout', 'paid', 'order', 'installation'])('revalidates %s after taking the shared estimate lock', async change => {
    const f = fixture();
    const saved = await f.save({ choice: 'PICKUP' });
    f.atLock(() => {
      if (change === 'revision') f.estimate.fulfillment.revision = revision;
      if (change === 'checkout') f.estimate.payments = [{ status: 'PENDING', stripeSessionId: 'cs_new' }];
      if (change === 'paid') f.estimate.payments = [{ status: 'PAID' }];
      if (change === 'order') f.estimate.order = { id: 40 };
      if (change === 'installation') f.estimate.installationJob = { status: 'REQUESTED' };
    });
    await expectCode(f.clear({ revision: saved.revision }), change === 'checkout' ? 'FULFILLMENT_CHECKOUT_ACTIVE' : 'FULFILLMENT_CHANGED');
    expect(f.db.estimateFulfillment.deleteMany).not.toHaveBeenCalled();
  });

  it('allows only one of two concurrent clears to delete the selected revision', async () => {
    const f = fixture();
    const saved = await f.save({ choice: 'PICKUP' });
    const results = await Promise.allSettled([f.clear({ revision: saved.revision }), f.clear({ revision: saved.revision })]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(f.db.estimateFulfillment.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('rejects an unsuccessful guarded delete without rotating the empty state', async () => {
    const f = fixture();
    const saved = await f.save({ choice: 'PICKUP' });
    f.db.estimateFulfillment.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expectCode(f.clear({ revision: saved.revision }), 'FULFILLMENT_CHANGED');
    expect(f.db.estimate.update).not.toHaveBeenCalled();
    expect(f.db.eventLog.create).not.toHaveBeenCalled();
  });

  it('invalidates both an accepted quote and a quote issued before any selection when clearing', async () => {
    const f = fixture();
    const initialQuote = await f.quote();
    const accepted = await f.save({ choice: 'DELIVERY', address, quoteKey: initialQuote.quoteKey });
    const acceptedQuote = await f.quote();
    const beforeTimestamp = f.estimate.updatedAt.getTime();
    await f.clear({ revision: accepted.revision });
    expect(f.estimate.updatedAt.getTime()).toBe(beforeTimestamp);
    await expectCode(f.save({ choice: 'DELIVERY', address, revision: accepted.revision, quoteKey: acceptedQuote.quoteKey }), 'FULFILLMENT_CHANGED');
    await expectCode(f.save({ choice: 'DELIVERY', address, quoteKey: initialQuote.quoteKey }), 'FULFILLMENT_CHANGED');
    const currentQuote = await f.quote();
    expect(currentQuote.quoteKey).not.toBe(initialQuote.quoteKey);
    const selected = await f.save({ choice: 'DELIVERY', address, quoteKey: currentQuote.quoteKey });
    expect(selected.choice).toBe('DELIVERY');
    expect(selected.revision).not.toBe(accepted.revision);
  });

  it('does not let quote verification race a select-and-clear cycle back to an empty state', async () => {
    const f = fixture();
    const quote = await f.quote();
    f.atLock(() => { f.clearEvents.push({ id: 1 }); });
    await expectCode(f.save({ choice: 'DELIVERY', address, quoteKey: quote.quoteKey }), 'FULFILLMENT_CHANGED');
    expect(f.db.estimateFulfillment.upsert).not.toHaveBeenCalled();
  });

  it('keeps a quote usable across unrelated automatic header saves, before and after clearing', async () => {
    const f = fixture();
    const firstQuote = await f.quote();
    f.estimate.updatedAt = new Date(f.estimate.updatedAt.getTime() + 1000);
    f.estimate.name = 'Updated project header';
    const first = await f.save({ choice: 'DELIVERY', address, quoteKey: firstQuote.quoteKey });
    await f.clear({ revision: first.revision });
    const quote = await f.quote();
    f.estimate.updatedAt = new Date(f.estimate.updatedAt.getTime() + 1000);
    f.estimate.name = 'Another automatic header save';
    expect((await f.save({ choice: 'DELIVERY', address, quoteKey: quote.quoteKey })).choice).toBe('DELIVERY');
    expect(f.db.estimate.update).not.toHaveBeenCalled();
  });

  it('requires a fresh payment selection after clearing without changing existing link policy', async () => {
    const f = fixture();
    const saved = await f.save({ choice: 'PICKUP' });
    await f.clear({ revision: saved.revision });
    await expectCode(Promise.resolve().then(() => assertCheckoutFulfillment(f.estimate, { fulfillmentRevision: saved.revision! })), 'FULFILLMENT_CHANGED');
    await expectCode(Promise.resolve().then(() => assertCheckoutFulfillment(f.estimate, {})), 'FULFILLMENT_REQUIRED');
    await expectCode(Promise.resolve().then(() => assertCheckoutFulfillment(f.estimate, { publicToken: 'v2_current' })), 'FULFILLMENT_REQUIRED');
    expect(() => assertCheckoutFulfillment(f.estimate, { publicToken: 'legacy-link' })).not.toThrow();
    expect(f.db.payment.update).not.toHaveBeenCalled();
  });
});
