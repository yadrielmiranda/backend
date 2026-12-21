import { BadRequestException, ConflictException, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DeliveriesService } from './deliveries.service';
import { CreateDeliveryDto } from './dto/delivery.dto';
import { orderFulfillmentPresentation } from '@/orders/orders.service';
import type { StandardDeliveryQuote } from './standard-delivery-quote';

jest.mock('@/payments/installment-notice-eligibility', () => ({
  readInstallmentNoticeEligibility: jest.fn(async () => null),
}));

const admin: any = { id: 1, role: { name: 'admin' } };
const customer: any = { id: 2, role: { name: 'client' } };
const revision = 'ce614ced-70ad-46eb-9f9f-cd82700a3410';
const nextRevision = 'f90b417b-4ddb-4722-8ee9-f0b9e8af642d';
const destination = {
  street: '90 Accepted Road', addressLine2: 'Unit 4', city: 'Orlando', state: 'FL', postalCode: '32801',
  confirmedLocation: { lat: 28.54, lng: -81.38 },
};
const changedAddress = { ...destination, street: '120 New Road' };
const acceptedQuote: StandardDeliveryQuote = {
  revision: 1,
  origin: { street: '100 Original Warehouse Road', city: 'Miami', state: 'FL', postalCode: '33101' },
  destination, routeProvider: 'GOOGLE_ROUTES', distanceMeters: 120000, maxDeliveryMiles: '150',
  // The accepted cents deliberately differ from recomputing rounded display components.
  pricing: { roadMiles: '74.56', basePrice: '600.00', includedMiles: '60', additionalMilePrice: '5',
    additionalMiles: '14.56', additionalMileageCharge: '72.82', total: '672.82' },
};

function fixture(modern = true) {
  const configuration = {
    id: 1, revision: 2, street: '200 Current Warehouse Road', city: 'Miami', state: 'FL', postalCode: '33102',
    maxDeliveryMiles: new Prisma.Decimal(150),
  };
  const pricing = { basePrice: '800', includedMiles: '60', additionalMilePrice: '5' };
  const order: any = {
    id: 40, idEst: 7, number: 'ORD-40', userId: 2, fulfillmentMethod: 'UNDECIDED',
    status: { name: 'Ready to pick up' },
    user: { id: 2, role: { name: 'client' }, isTaxExempt: false,
      street: '999 New Account Address', city: 'Orlando', state: 'FL', postalCode: '32801' },
    estimate: { installationJob: null }, deliveries: [],
    estimateFulfillment: modern ? { estimateId: 7, orderId: 40, choice: 'DELIVERY', revision,
      acceptedAt: new Date('2026-12-01T00:00:00Z'), acceptedById: 2, quote: structuredClone(acceptedQuote) } : null,
  };
  const readOrder = () => ({ ...order, status: { ...order.status },
    estimate: structuredClone(order.estimate),
    deliveries: order.deliveries.map(delivery => ({ ...delivery, payment: delivery.payment ? { ...delivery.payment } : null })),
    estimateFulfillment: order.estimateFulfillment ? { ...order.estimateFulfillment } : null });
  const db: any = {
    $queryRaw: jest.fn(async () => []),
    order: { findUnique: jest.fn(async () => readOrder()), update: jest.fn(async ({ data }) => {
      Object.assign(order, data); return { id: order.id, ...data, status: order.status };
    }) },
    estimateFulfillment: { update: jest.fn(async ({ data }) => {
      Object.assign(order.estimateFulfillment, data, { quote: data.quote === Prisma.DbNull ? null : data.quote });
      return { ...order.estimateFulfillment };
    }) },
    orderDelivery: {
      findFirst: jest.fn(async () => order.deliveries.at(-1) ?? null),
      findUnique: jest.fn(async ({ where }) => order.deliveries.find(delivery => delivery.id === where.id) ?? null),
      create: jest.fn(async ({ data }) => {
        const created = { id: order.deliveries.length + 9, payment: null, ...data };
        order.deliveries.push(created); return created;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        const delivery = order.deliveries.find(delivery => delivery.id === where.id && delivery.status === where.status);
        if (!delivery) return { count: 0 };
        Object.assign(delivery, data); return { count: 1 };
      }),
    },
    globalParameter: { findUnique: jest.fn(async () => ({ value: new Prisma.Decimal('0.07') })) },
    warehouseDeliverySettings: { findUnique: jest.fn(async () => configuration) },
  };
  let beforeTransaction: (() => void) | null = null;
  db.$transaction = jest.fn(async run => { beforeTransaction?.(); return run(db); });
  const routes = { calculateDrivingRoute: jest.fn(async () => ({ distanceMeters: 160934, provider: 'GOOGLE_ROUTES' })) };
  const validation = { validateDeliveryAddress: jest.fn(async address => ({ ...address, placeId: 'verified-private-place' })) };
  const warehouse = { find: jest.fn(async () => ({ configuration, pricing })) };
  const notifications = { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() };
  const service = new DeliveriesService(db, routes as any, validation as any, notifications as any,
    { log: jest.fn() } as any, warehouse as any);
  return { service, db, order, routes, validation, warehouse, configuration, pricing, notifications,
    race: (run: () => void) => { beforeTransaction = run; } };
}

async function confirmation(f: ReturnType<typeof fixture>, dto: CreateDeliveryDto, actor = admin) {
  try {
    await f.service.createDelivery(40, dto, actor);
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    const response = error.getResponse();
    expect(response).toMatchObject({ code: 'DELIVERY_QUOTE_CONFIRMATION_REQUIRED', confirmationKey: expect.stringMatching(/^[a-f0-9]{64}$/) });
    return response as { confirmationKey: string; quote: any };
  }
  throw new Error('Expected a delivery confirmation without creating a charge.');
}

describe('Accepted estimate delivery after order conversion', () => {
  it.each([admin, customer])('preserves accepted cents and verified destination without current rates or network calls for $role.name', async actor => {
    const f = fixture();
    f.warehouse.find.mockRejectedValue(new Error('Current warehouse is unavailable'));
    const result = await f.service.createDelivery(40, {}, actor);
    expect(result.pickupAction).toBe('AVAILABLE');
    expect(result.total.toFixed(2)).toBe('672.82');
    expect(result.destinationStreet).toBe(destination.street);
    expect(result.destinationLocation).toEqual(destination.confirmedLocation);
    expect(result.originStreet).toBe(acceptedQuote.origin.street);
    expect(result.maxDistanceMilesSnapshot.toString()).toBe('150');
    expect(f.routes.calculateDrivingRoute).not.toHaveBeenCalled();
    expect(f.validation.validateDeliveryAddress).not.toHaveBeenCalled();
    expect(f.warehouse.find).not.toHaveBeenCalled();
    expect(f.db.globalParameter.findUnique).not.toHaveBeenCalled();
    expect(f.db.warehouseDeliverySettings.findUnique).not.toHaveBeenCalled();
    expect(f.db.estimateFulfillment.update).not.toHaveBeenCalled();
    expect(f.order.fulfillmentMethod).toBe('COMPANY_DELIVERY');
    expect(f.db.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('supports the explicit accepted selection and rejects stale or altered requests', async () => {
    const f = fixture();
    await expect(f.service.createDelivery(40, { ...destination, acceptedFulfillmentRevision: nextRevision }, admin))
      .rejects.toThrow('The accepted delivery selection changed.');
    await expect(f.service.createDelivery(40, { ...changedAddress, acceptedFulfillmentRevision: revision }, admin))
      .rejects.toThrow('The request differs from the accepted delivery.');
    const preview = await confirmation(f, changedAddress);
    await expect(f.service.createDelivery(40, { ...destination, confirmedQuoteKey: preview.confirmationKey }, admin))
      .rejects.toThrow('The accepted delivery selection changed.');
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
    const created = await f.service.createDelivery(40, { ...destination, acceptedFulfillmentRevision: revision }, admin);
    expect(created.total.toFixed(2)).toBe('672.82');
  });

  it('quotes changed destinations without changing the accepted choice, then creates only after confirmation', async () => {
    const f = fixture();
    const original = structuredClone(f.order.estimateFulfillment);
    const preview = await confirmation(f, changedAddress);
    expect(preview.quote).toEqual({ destination: changedAddress, roadMiles: '100.00', subtotal: '1000.00',
      taxAmount: '0.00', total: '1000.00', taxable: false });
    expect(preview.quote.destination).not.toHaveProperty('placeId');
    expect(f.order.estimateFulfillment).toEqual(original);
    expect(f.db.$transaction).not.toHaveBeenCalled();
    const result = await f.service.createDelivery(40, { ...changedAddress, confirmedQuoteKey: preview.confirmationKey }, admin);
    expect(result.total.toFixed(2)).toBe('1000.00');
    expect(result.destinationStreet).toBe(changedAddress.street);
    expect(f.order.estimateFulfillment.revision).not.toBe(revision);
    expect(f.order.estimateFulfillment.quote.pricing.total).toBe('1000.00');
    expect(f.order.estimateFulfillment.quote.destination).not.toHaveProperty('placeId');
    expect(f.db.orderDelivery.create).toHaveBeenCalledTimes(1);
  });

  it('allows pickup after a legacy cancellation even if a later permit edit changed the status', async () => {
    const f = fixture(false);
    f.order.fulfillmentMethod = 'INSTALLATION_DELIVERY';
    f.order.estimate.installationJob = { status: 'SCHEDULED', canceledAt: new Date() };
    await f.service.selectPickup(40, admin);
    expect(f.order.fulfillmentMethod).toBe('CUSTOMER_PICKUP');
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
  });

  it('invalidates the old quote on pickup and requires a new price even at the original destination', async () => {
    const f = fixture();
    await f.service.selectPickup(40, admin);
    expect(f.order.estimateFulfillment).toMatchObject({ choice: 'PICKUP', quote: null });
    expect(f.order.estimateFulfillment.revision).not.toBe(revision);
    expect(f.order.fulfillmentMethod).toBe('CUSTOMER_PICKUP');
    await expect(f.service.createDelivery(40, { ...destination, acceptedFulfillmentRevision: revision }, admin))
      .rejects.toThrow('The accepted delivery selection changed.');
    const preview = await confirmation(f, destination);
    expect(preview.quote.total).toBe('1000.00');
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
    await f.service.createDelivery(40, { ...destination, confirmedQuoteKey: preview.confirmationKey }, admin);
    expect(f.order.estimateFulfillment.choice).toBe('DELIVERY');
    expect(f.order.estimateFulfillment.quote.pricing.total).toBe('1000.00');
  });

  it('requires a reviewed tax override and leaves its amount on the resulting delivery', async () => {
    const f = fixture();
    const dto = { ...destination, taxable: true };
    const preview = await confirmation(f, dto);
    expect(preview.quote).toMatchObject({ subtotal: '1000.00', taxAmount: '70.00', total: '1070.00', taxable: true });
    expect(f.order.estimateFulfillment.quote.pricing.total).toBe('672.82');
    const result = await f.service.createDelivery(40, { ...dto, confirmedQuoteKey: preview.confirmationKey }, admin);
    expect(result.total.toFixed(2)).toBe('1070.00');
    expect(f.order.estimateFulfillment).toMatchObject({ choice: 'DELIVERY', quote: null });
  });

  it('does not allow a customer to apply a tax override', async () => {
    const f = fixture();
    const result = await f.service.createDelivery(40, { ...destination, taxable: true }, customer);
    expect(result.total.toFixed(2)).toBe('672.82');
    expect(result.taxable).toBe(false);
    expect(f.routes.calculateDrivingRoute).not.toHaveBeenCalled();
  });

  it.each(['price', 'destination', 'revision', 'actor'])('requires a new confirmation when %s changes', async changed => {
    const f = fixture();
    const preview = await confirmation(f, changedAddress);
    let actor = admin;
    let dto = { ...changedAddress, confirmedQuoteKey: preview.confirmationKey };
    if (changed === 'price') f.pricing.basePrice = '900';
    if (changed === 'destination') dto = { ...dto, street: 'Another Road' };
    if (changed === 'revision') f.order.estimateFulfillment.revision = nextRevision;
    if (changed === 'actor') actor = customer;
    const updated = await confirmation(f, dto, actor);
    expect(updated.confirmationKey).not.toBe(preview.confirmationKey);
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
    expect(f.order.estimateFulfillment.quote.pricing.total).toBe('672.82');
  });

  it.each(['revision', 'stage', 'method', 'installation'])('rechecks %s under the lock before reusing an accepted charge', async changed => {
    const f = fixture();
    f.race(() => {
      if (changed === 'revision') f.order.estimateFulfillment.revision = nextRevision;
      if (changed === 'stage') f.order.status.name = 'Delivered';
      if (changed === 'method') f.order.fulfillmentMethod = 'CUSTOMER_PICKUP';
      if (changed === 'installation') f.order.estimate.installationJob = { status: 'REQUESTED' };
    });
    await expect(f.service.createDelivery(40, {}, admin)).rejects.toBeInstanceOf(ConflictException);
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
  });

  it('rejects a concurrent active delivery and a duplicate accepted request', async () => {
    const concurrent = fixture();
    concurrent.race(() => concurrent.order.deliveries.push({ id: 8, type: 'STANDARD', status: 'PAYMENT_DUE' }));
    await expect(concurrent.service.createDelivery(40, {}, admin)).rejects.toBeInstanceOf(ConflictException);
    expect(concurrent.db.orderDelivery.create).not.toHaveBeenCalled();
    const f = fixture();
    await f.service.createDelivery(40, {}, admin);
    await expect(f.service.createDelivery(40, {}, admin)).rejects.toMatchObject({
      status: 400, message: 'An active pickup/delivery choice already exists for this order.',
    });
    expect(f.db.orderDelivery.create).toHaveBeenCalledTimes(1);
  });

  it('rechecks warehouse revision after a new quote was confirmed', async () => {
    const f = fixture();
    const preview = await confirmation(f, changedAddress);
    f.db.warehouseDeliverySettings.findUnique.mockResolvedValue({ ...f.configuration, revision: 3 });
    await expect(f.service.createDelivery(40, { ...changedAddress, confirmedQuoteKey: preview.confirmationKey }, admin))
      .rejects.toThrow('Delivery settings changed.');
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
    expect(f.order.estimateFulfillment.revision).toBe(revision);
  });

  it('rejects a stale pickup attempt instead of invalidating a newer choice', async () => {
    const f = fixture();
    f.race(() => { f.order.estimateFulfillment.revision = nextRevision; });
    await expect(f.service.selectPickup(40, admin)).rejects.toBeInstanceOf(ConflictException);
    expect(f.db.estimateFulfillment.update).not.toHaveBeenCalled();
    expect(f.order.estimateFulfillment.quote).toEqual(acceptedQuote);
  });

  it.each(['checkout', 'paid', 'partial', 'scheduled'])('protects %s delivery when changing to pickup', async protection => {
    const f = fixture();
    await f.service.createDelivery(40, {}, admin);
    const created = f.order.deliveries[0];
    f.race(() => {
      if (protection === 'checkout') created.payment = { status: 'PENDING', stripeSessionId: 'cs_active' };
      if (protection === 'paid') created.payment = { status: 'PAID', baseAmount: '672.82' };
      if (protection === 'partial') created.payment = { status: 'PENDING', netPaidBaseAmount: '100' };
      if (protection === 'scheduled') created.scheduledFor = new Date();
    });
    await expect(f.service.selectPickup(40, admin)).rejects.toBeInstanceOf(BadRequestException);
    expect(created.status).toBe('PAYMENT_DUE');
    expect(f.db.orderDelivery.updateMany).not.toHaveBeenCalled();
    expect(f.db.estimateFulfillment.update).not.toHaveBeenCalled();
    expect(f.order.estimateFulfillment.quote).toEqual(acceptedQuote);
  });

  it('cancels an unpaid delivery on pickup and cannot restore its earlier amount', async () => {
    const f = fixture();
    const delivery = await f.service.createDelivery(40, {}, admin);
    await f.service.selectPickup(40, admin);
    expect(f.order.deliveries[0]).toMatchObject({ id: delivery.id, status: 'CANCELED' });
    const preview = await confirmation(f, destination);
    expect(preview.quote.total).toBe('1000.00');
    expect(f.order.estimateFulfillment.quote).toBeNull();
  });

  it('keeps legacy immediate creation and pickup behavior without fulfillment writes', async () => {
    const f = fixture(false);
    const delivery: any = await f.service.createDelivery(40, changedAddress, admin);
    expect(delivery.total.toFixed(2)).toBe('1000.00');
    f.order.deliveries[0].payment = { status: 'PENDING', netPaidBaseAmount: '100' };
    await f.service.selectPickup(40, admin);
    expect(f.order.deliveries[0]).toMatchObject({ id: delivery.id, status: 'CANCELED' });
    expect(f.db.estimateFulfillment.update).not.toHaveBeenCalled();
    expect(f.db.order.findUnique).toHaveBeenCalledTimes(4);
    const locks = f.db.$queryRaw.mock.calls.map(([sql]) => sql.join('?'));
    const pair = [expect.stringMatching(/Estimate .*FOR UPDATE/), expect.stringMatching(/Order.*FOR UPDATE/)];
    expect(locks).toEqual([...pair, ...pair]);
  });
});

describe('Concurrent fulfillment choices', () => {
  // Both requests read the original order. The second transaction waits for the first commit.
  async function overlap(db: any, first: () => Promise<unknown>, second: () => Promise<unknown>) {
    let queued: Promise<unknown>;
    db.$transaction.mockImplementationOnce(run => {
      queued = second();
      return run(db);
    }).mockImplementationOnce(async run => {
      await committed;
      return run(db);
    });
    const committed = first();
    await committed;
    return queued;
  }

  it.each([
    [false, 'STANDARD', 'STANDARD'],
    [true, 'STANDARD', 'STANDARD'],
    [true, 'INSTALLATION_OVERRIDE', 'INSTALLATION_OVERRIDE'],
    [true, 'PRE_DELIVERY', 'PRE_DELIVERY'],
    [true, 'INSTALLATION_OVERRIDE', 'PRE_DELIVERY'],
    [true, 'PRE_DELIVERY', 'INSTALLATION_OVERRIDE'],
  ] as const)('creates only one charge (selection: %s, %s then %s)', async (modern, first, second) => {
    const f = fixture(modern);
    if (first !== 'STANDARD') {
      f.order.estimate.installationJob = { status: 'SCHEDULED' };
      f.order.estimateFulfillment.choice = 'INSTALLATION';
      f.order.estimateFulfillment.quote = null;
      f.order.fulfillmentMethod = 'INSTALLATION_DELIVERY';
    }
    const create = (type: CreateDeliveryDto['type']) => type === 'STANDARD'
      ? f.service.createDelivery(40, {}, customer)
      : f.service.createDelivery(40, { type, internalReason: 'Requested by customer' }, admin);
    const stale = overlap(f.db, () => create(first), () => create(second));
    await expect(stale).rejects.toBeInstanceOf(ConflictException);
    expect(f.order.deliveries).toMatchObject([{ type: first, sequence: 1, status: 'PAYMENT_DUE', payment: null }]);
    expect(f.db.order.update).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(first === 'STANDARD' ? 1 : 0);
  });

  it.each([
    ['INSTALLATION_OVERRIDE', 'Ready to pick up', true],
    ['PRE_DELIVERY', 'Preparing for pickup', true],
    ['INSTALLATION_OVERRIDE', 'Preparing for pickup', false],
    ['PRE_DELIVERY', 'Ready to pick up', false],
  ] as const)('rejects %s if installation starts during route calculation (%s, selection: %s)', async (type, stage, modern) => {
    const f = fixture(modern);
    f.order.status.name = stage;
    f.order.fulfillmentMethod = 'INSTALLATION_DELIVERY';
    f.order.estimate.installationJob = { status: 'SCHEDULED' };
    if (modern) Object.assign(f.order.estimateFulfillment, { choice: 'INSTALLATION', quote: null });
    f.race(() => {
      f.order.status.name = 'Installation in progress';
      f.order.estimate.installationJob.status = 'IN_PROGRESS';
    });
    await expect(f.service.createDelivery(40, { type, internalReason: 'Requested by customer' }, admin))
      .rejects.toBeInstanceOf(ConflictException);
    expect(f.order.status.name).toBe('Installation in progress');
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
    expect(f.db.order.update).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps only the first legacy selection (pickup first: %s)', async pickupFirst => {
    const f = fixture(false);
    const pickup = () => f.service.selectPickup(40, customer);
    const delivery = () => f.service.createDelivery(40, {}, customer);
    await expect(overlap(f.db, pickupFirst ? pickup : delivery, pickupFirst ? delivery : pickup))
      .rejects.toBeInstanceOf(ConflictException);
    expect(f.order.fulfillmentMethod).toBe(pickupFirst ? 'CUSTOMER_PICKUP' : 'COMPANY_DELIVERY');
    expect(f.order.deliveries).toHaveLength(pickupFirst ? 0 : 1);
    expect(f.db.order.update).toHaveBeenCalledTimes(1);
  });

  it('allows a new standard charge after cancellation without reusing the prior sequence', async () => {
    const f = fixture(false);
    await f.service.createDelivery(40, {}, customer);
    await f.service.selectPickup(40, customer);
    await f.service.createDelivery(40, {}, customer);
    expect(f.order.deliveries).toMatchObject([{ sequence: 1, status: 'CANCELED' }, { sequence: 2, status: 'PAYMENT_DUE' }]);
  });

  it('does not charge a legacy order picked up during route calculation', async () => {
    const f = fixture(false);
    f.order.fulfillmentMethod = 'CUSTOMER_PICKUP';
    f.race(() => { f.order.status.name = 'Picked up'; });
    await expect(f.service.createDelivery(40, {}, customer)).rejects.toBeInstanceOf(ConflictException);
    expect(f.db.orderDelivery.create).not.toHaveBeenCalled();
  });

  it('discards a quote if a delivery was created and canceled during calculation, even in the same millisecond', async () => {
    const f = fixture(false);
    await f.service.selectPickup(40, customer);
    const selectedAt = f.order.fulfillmentSelectedAt;
    f.routes.calculateDrivingRoute.mockImplementationOnce(async () => {
      await f.service.createDelivery(40, {}, customer);
      await f.service.selectPickup(40, customer);
      f.order.fulfillmentSelectedAt = selectedAt;
      return { distanceMeters: 160934, provider: 'GOOGLE_ROUTES' };
    });
    await expect(f.service.createDelivery(40, {}, customer)).rejects.toBeInstanceOf(ConflictException);
    expect(f.order.fulfillmentMethod).toBe('CUSTOMER_PICKUP');
    expect(f.order.deliveries).toMatchObject([{ sequence: 1, status: 'CANCELED' }]);
  });

  it('keeps separate admin redelivery charges available after delivery', async () => {
    const f = fixture(false);
    f.order.status.name = 'Delivered';
    f.order.fulfillmentMethod = 'COMPANY_DELIVERY';
    f.order.deliveries.push({ id: 8, sequence: 1, type: 'STANDARD', status: 'COMPLETED' });
    const repeat = () => f.service.createDelivery(40, { type: 'REDELIVERY', internalReason: 'Additional trip' }, admin);
    await overlap(f.db, repeat, repeat);
    expect(f.order.deliveries).toMatchObject([
      { sequence: 1, status: 'COMPLETED' }, { sequence: 2, type: 'REDELIVERY' }, { sequence: 3, type: 'REDELIVERY' },
    ]);
  });
});

describe('Order fulfillment public contract', () => {
  it('only returns the selected choice, public destination, miles and price', () => {
    const f = fixture();
    f.order.estimateFulfillment.quote.destination.placeId = 'private-place';
    const result = orderFulfillmentPresentation(f.order.estimateFulfillment);
    expect(result).toEqual({ choice: 'DELIVERY', revision, acceptedAt: f.order.estimateFulfillment.acceptedAt,
      deliveryQuote: { destination, roadMiles: '74.56', total: '672.82' } });
    expect(result).not.toHaveProperty('quote');
    expect(result.deliveryQuote).not.toHaveProperty('origin');
    expect(result.deliveryQuote).not.toHaveProperty('routeProvider');
    expect(result.deliveryQuote).not.toHaveProperty('pricing');
  });

  it('does not resurrect a quote after pickup or show malformed snapshots', () => {
    const f = fixture();
    expect(orderFulfillmentPresentation({ ...f.order.estimateFulfillment, choice: 'PICKUP' }).deliveryQuote).toBeNull();
    expect(orderFulfillmentPresentation({ ...f.order.estimateFulfillment, quote: {} }).deliveryQuote).toBeNull();
    expect(orderFulfillmentPresentation(null)).toBeNull();
  });

  it('validates the accepted revision and confirmation fields at the request boundary', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    const meta = { type: 'body' as const, metatype: CreateDeliveryDto };
    await expect(pipe.transform({ acceptedFulfillmentRevision: revision, confirmedQuoteKey: 'a'.repeat(64) }, meta))
      .resolves.toMatchObject({ acceptedFulfillmentRevision: revision, confirmedQuoteKey: 'a'.repeat(64) });
    await expect(pipe.transform({ acceptedFulfillmentRevision: 'stale' }, meta)).rejects.toBeInstanceOf(BadRequestException);
    await expect(pipe.transform({ confirmedQuoteKey: 'invalid' }, meta)).rejects.toBeInstanceOf(BadRequestException);
  });
});
