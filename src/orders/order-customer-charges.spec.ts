import { OrdersService } from './orders.service';
import { OrdersController } from './orders.controller';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { buildPaymentSchedule } from '@/payment-plans/payment-schedule';
import { Prisma } from '@prisma/client';

function fixture(estimateFulfillment?: any) {
  const estimate = {
    id: 9, idUser: 7, dealerModeSnapshot: 'INTERNAL', status: { name: 'Ordered' },
    user: { dealerMode: 'INTERNAL', role: { name: 'dealer' } },
    rateT: '600', priceT: '800', customerPriceT: '1000', customerTotalPayable: '1000',
    dealerEarningsPlanSnapshot: { version: 2, planId: 1, name: 'Markup', revision: 1, basis: 'DEALER_MARKUP', percent: '100' },
    payments: [], customerCharges: [
      { id: 1, origin: 'SYSTEM', source: 'INSTALLATION', sourceKey: 'INSTALLATION', sourceRefId: null,
        description: 'Installation', pricingMode: 'PERCENTAGE', pricingValue: '20',
        systemAmountSnapshot: '400', usedInCustomerQuote: true, sortOrder: 10 },
      { id: 2, origin: 'DEALER', source: 'CUSTOM', sourceKey: null, sourceRefId: null,
        description: 'Site preparation', pricingMode: 'FINAL', pricingValue: '100',
        systemAmountSnapshot: null, usedInCustomerQuote: true, sortOrder: 1000 },
    ],
    installationJob: {
      id: 3, status: 'REQUESTED', permit: null,
      quotes: [{ version: 1, status: 'DRAFT', total: '525', serviceMinimumsSnapshot: [],
        lines: [{ serviceId: 1, origin: 'USER_SELECTED', serviceNameSnapshot: 'Concrete cutting', adjustedAmount: '125' }] }],
    },
  };
  const order = { id: 1, idEst: 9, userId: 7, status: { name: 'Pending' }, estimate, estimateFulfillment, deliveries: [], extraCharges: [] };
  const selectedOrder = (query: any) => {
    const selection = query.include.estimate.include.installationJob.include.quotes;
    if (!estimate.installationJob) return order;
    let quotes = [...estimate.installationJob.quotes].sort((left, right) => right.version - left.version);
    if (selection.where?.status?.not) quotes = quotes.filter(quote => quote.status !== selection.where.status.not);
    if (selection.take) quotes = quotes.slice(0, selection.take);
    return { ...order, estimate: { ...estimate, installationJob: { ...estimate.installationJob, quotes } } };
  };
  const db = {
    order: { findUnique: jest.fn(async (query: any) => selectedOrder(query)),
      findMany: jest.fn(async (query: any) => [selectedOrder(query)]) },
    estimate: { findUnique: jest.fn().mockResolvedValue(estimate) },
    user: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
  };
  return { db, order, estimate, service: new OrdersService(db as any, {} as any, {} as any, {} as any) };
}

describe('Order customer installation prices', () => {
  it.each(['Preparing for pickup', 'Ready to pick up'])('projects delivery to pickup per viewer during %s', async name => {
    const { service, db, order, estimate } = fixture({ choice: 'PICKUP' });
    const owner = { id: 7, role: { name: 'dealer' } } as const;
    db.user.findUnique.mockResolvedValue({ parentDealerId: 8 });
    order.status.name = name;
    estimate.installationJob = null;
    const delivery: any = { id: 11, type: 'STANDARD', status: 'PAYMENT_DUE', payment: null };
    order.deliveries.push(delivery);
    const action = async (viewer: any = owner) => {
      const detail = await service.findOneForUser(1, viewer);
      return presentApiResponse(detail, viewer, true).deliveries[0].pickupAction;
    };
    const ancestor = { ...owner, id: 8 };
    expect(await action(ancestor)).toBeNull();
    expect(await action()).toBe('AVAILABLE');
    for (const role of ['admin', 'operator']) expect(await action({ id: 1, role: { name: role } })).toBe('AVAILABLE');
    delivery.payment = { status: 'PENDING', stripeSessionId: 'synthetic' };
    expect(await action()).toBe('CANCEL_CHECKOUT');
    delivery.payment = { status: 'CANCELED', netPaidBaseAmount: '0.01' };
    expect(await action()).toBe('TEAM_REVIEW');
    expect(await action(ancestor)).toBeNull();
    order.estimateFulfillment = null;
    expect(await action()).toBe('AVAILABLE');
    delivery.payment = { status: 'REFUNDED' };
    expect(await action()).toBeNull();
    order.estimateFulfillment = { choice: 'DELIVERY' };
    expect(await action()).toBe('TEAM_REVIEW');
    delivery.payment = null;
    delivery.scheduledFor = new Date();
    expect(await action()).toBe('TEAM_REVIEW');
    delivery.scheduledFor = null;
    order.deliveries.push({ ...delivery, type: 'REDELIVERY', id: 12 });
    expect(await action()).toBeNull();
    order.deliveries[1].status = 'CANCELED';
    expect(await action()).toBe('AVAILABLE');
    expect(delivery).not.toHaveProperty('pickupAction');
  });

  it('only gives factory staff the PO filter shared with the dashboard', async () => {
    const { service, order } = fixture();
    const operator = { id: 2, role: { name: 'operator' } } as const;
    const dealer = { id: 7, role: { name: 'dealer' } } as const;
    expect((await service.findAllForUser(operator))[0]).toMatchObject({ pendingFactoryPo: true });
    expect((await service.findAllForUser(dealer))[0]).not.toHaveProperty('pendingFactoryPo');
    expect(presentApiResponse(await service.findAll(), dealer)[0]).not.toHaveProperty('pendingFactoryPo');
    order.status.name = 'Delivered';
    expect((await service.findAllForUser(operator))[0]).toMatchObject({ pendingFactoryPo: false });
  });
  it('omits the canceled installation delivery link and keeps unrelated payments available', async () => {
    const { service, estimate, order } = fixture();
    estimate.installationJob.status = 'CANCELED';
    const delivery = { id: 17, sequence: 1, type: 'INSTALLATION_OVERRIDE', status: 'PAYMENT_DUE', total: new Prisma.Decimal(120) };
    order.deliveries.push(delivery);
    const anchor = async () => (await service.findAll())[0].paymentAnchor;
    expect(await anchor()).toBeNull();
    delivery.status = 'READY_TO_SCHEDULE';
    estimate.payments.push({ type: 'DELIVERY', sequence: 1, deliveryId: 17, status: 'REFUNDED',
      baseAmount: delivery.total, refundedAmount: delivery.total, netPaidBaseAmount: new Prisma.Decimal(0) });
    expect(await anchor()).toBeNull();
    order.deliveries.push({ ...delivery, id: 18, sequence: 2, type: 'STANDARD', status: 'PAYMENT_DUE' });
    expect(await anchor()).toBe('order-additional-payments');
    delivery.type = 'REDELIVERY';
    expect(await anchor()).toBe('estimate-payment');
  });

  it.each(['CANCELED', null])('preserves %s installation state without reporting obsolete charges', async status => {
    const { service, estimate } = fixture();
    if (status) estimate.installationJob.status = status;
    else estimate.installationJob = null;
    const operator = { id: 2, role: { name: 'operator' } } as const;
    for (const order of [await service.findOneForUser(1, operator), ...await service.findAllForUser(operator)]) {
      expect(order.estimate.installationJob).toEqual(status ? { id: 3, status } : null);
      expect(order.estimate.installationSummary).toBeNull();
    }
  });

  it('keeps an older cancellation visible to operators without disclosing the cancellation details', async () => {
    const { service, estimate } = fixture();
    Object.assign(estimate.installationJob, { canceledAt: new Date(), cancellationReason: 'Private' });
    const operator = { id: 2, role: { name: 'operator' } } as const;
    for (const order of [await service.findOneForUser(1, operator), ...await service.findAllForUser(operator)]) {
      expect(order.estimate.installationJob).toEqual({ id: 3, status: 'CANCELED' });
    }
  });

  it.each([2, 7])('limits installation details for operator %s without changing order pricing', async id => {
    const { service, estimate } = fixture();
    const controller = new OrdersController(service);
    const user = { id, role: { name: 'operator' } } as const;
    const req = { user } as any;
    const job = estimate.installationJob;
    Object.assign(job, { internalNotes: 'private notes', permit: { permitFeeSnapshot: '50', cityFee: null, number: 'private permit' } });
    Object.assign(job.quotes[0], { status: 'APPROVED', providerCostSnapshot: '410' });
    Object.assign(job.quotes[0].lines[0], { rate: '75', rateAdjustmentSnapshot: 'private rate' });
    job.quotes.unshift({ ...job.quotes[0], version: 2, status: 'REJECTED', total: '900' });
    const before = JSON.stringify(estimate);
    const listed = (await controller.findAll(req))[0];
    const detail = await controller.findOne(1, req);
    const admin = await controller.findOne(1, { user: { id: 1, role: { name: 'admin' } } } as any);
    for (const order of [listed, detail]) {
      expect(order.estimate.installationJob).toEqual({ id: 3, status: 'REQUESTED' });
      const view = presentApiResponse(order, user, true);
      expect(view.estimate.installationSummary).toMatchObject({
        quoteStatus: 'APPROVED', installationTotal: '525.00', permitIncluded: true, permitFee: '50.00',
      });
      expect(view.estimate.rateT).toBe(estimate.rateT);
      expect(view.estimate.customerChargesSummary).toEqual(admin.estimate.customerChargesSummary);
      expect(view.dealerEarnings).toEqual(admin.dealerEarnings);
      expect(JSON.stringify(view)).not.toContain('private ');
    }
    expect(admin.estimate.installationJob).toHaveProperty('quotes.0.lines.0.rate', '75');
    expect(JSON.stringify(estimate)).toBe(before);
  });

  it('keeps the saved destination private from an external ancestor without billing rights', async () => {
    const { service, db } = fixture({ choice: 'DELIVERY', quote: { destination: { street: 'Private' } } });
    const ancestor = { id: 8, role: { name: 'dealer' } } as const;
    db.user.findUnique.mockResolvedValue({ parentDealerId: ancestor.id });
    db.user.findMany.mockResolvedValueOnce([{ id: 7 }]);
    const [listed] = await service.findAllForUser(ancestor);
    const detail = await service.findOneForUser(1, ancestor);
    expect(listed.estimateFulfillment).toBeNull();
    expect(detail.estimateFulfillment).toBeNull();
  });

  it('projects the accepted delivery safely in all detail and list reads', async () => {
    const acceptedAt = new Date('2026-12-01T00:00:00Z');
    const destination = { street: '100 Delivery Road', addressLine2: null, city: 'Miami', state: 'FL', postalCode: '33101' };
    const selection = { choice: 'DELIVERY', revision: 'ce614ced-70ad-46eb-9f9f-cd82700a3410', acceptedAt,
      acceptedById: 77, quote: { origin: { street: 'Private warehouse' }, destination: { ...destination, placeId: 'private-place' },
        routeProvider: 'GOOGLE_ROUTES', pricing: { total: '600.00', roadMiles: '45.00', basePrice: '600.00', additionalMilePrice: '5' } } };
    const { service } = fixture(selection);
    const dealer = { id: 7, role: { name: 'dealer' } } as const;
    const responses = [await service.findOne(1), await service.findOneForUser(1, dealer),
      await service.findOneForUser(1, { id: 1, role: { name: 'admin' } }),
      ...(await service.findAll()), ...(await service.findAllForUser(dealer))];
    for (const order of responses) {
      expect(order.estimateFulfillment).toEqual({ choice: 'DELIVERY', revision: selection.revision, acceptedAt,
        deliveryQuote: { destination, roadMiles: '45.00', total: '600.00' } });
      expect(order.estimateFulfillment).not.toHaveProperty('quote');
      expect(order.estimateFulfillment).not.toHaveProperty('acceptedById');
    }
  });

  it('returns the same internal customer markup and custom charges in detail and list responses', async () => {
    const { service, db } = fixture();
    const detail = await service.findOne(1);
    const dealerDetail = await service.findOneForUser(1, { id: 7, role: { name: 'dealer' } } as any);
    const [list] = await service.findAll();
    for (const order of [detail, dealerDetail, list]) {
      expect(order.estimate.customerChargesSummary).toMatchObject({
        systemTotal: '525.00', customerTotal: '705.00', dealerCreatedTotal: '100.00',
      });
      expect(order.estimate.customerChargesSummary?.lines[0].customerAmount).toBe('480.00');
      expect(order.estimate).not.toHaveProperty('customerCharges');
    }
    expect(db.order.findUnique.mock.calls[0][0].include.estimate.include).toMatchObject({
      user: { select: { dealerMode: true, role: { select: { name: true } } } }, customerCharges: true,
      installationJob: { include: { quotes: { include: { lines: true } } } },
    });
  });

  it('keeps the valid quote and owner earnings after a newer installation revision is rejected', async () => {
    const { service, estimate } = fixture();
    const valid = estimate.installationJob.quotes[0];
    valid.status = 'APPROVED';
    estimate.installationJob.quotes.unshift({ ...valid, version: 2, status: 'REJECTED', total: '825' });
    const actor = { id: 7, role: { name: 'dealer' } } as const;
    const detail = await service.findOne(1);
    const dealerDetail = await service.findOneForUser(1, actor);
    const [list] = await service.findAll();
    const [dealerList] = await service.findAllForUser(actor);
    for (const order of [detail, dealerDetail, list, dealerList]) {
      const summary = order.estimate.customerChargesSummary!;
      expect(order.estimate.installationSummary).toMatchObject({ quoteStatus: 'APPROVED', installationTotal: '525.00' });
      expect(summary).toMatchObject({ systemTotal: '525.00', customerTotal: '705.00',
        systemTotalIncomplete: false, customerTotalIncomplete: false });
      expect(summary.lines.every(line => !line.needsReview)).toBe(true);
      expect(order.dealerEarnings).toMatchObject({ amount: '200.00', status: 'CALCULATED' });
      const services = Number(summary.customerTotal) - Number(summary.systemTotal);
      expect(services).toBe(180);
      expect(Number(order.dealerEarnings!.amount) + services).toBe(380);
    }
    expect(estimate.installationJob.quotes[0].status).toBe('REJECTED');
  });
});

describe('Current material payment terms in order lists', () => {
  it('keeps release status separate from City Fee, subsequent installments and unrelated reviews', async () => {
    const { service, estimate, order, db } = fixture();
    order.status.name = 'Awaiting release';
    estimate.installationJob.quotes[0].status = 'APPROVED';
    const adjustment = { sequence: 101, kind: 'CITY_FEE', milestone: 'ORDER', amount: '50' };
    const plan = {
      version: 1, definition: { withInstallation: [], withoutInstallation: [] },
      locked: { rows: [
        { sequence: 1, milestone: 'ORDER', amount: '200' },
        { sequence: 2, milestone: 'RELEASE', amount: '200' },
        { sequence: 3, milestone: 'INSTALL', amount: '100' },
      ] },
      adjustments: [adjustment],
    };
    Object.assign(estimate, { units: 1, paymentPlanSnapshot: plan, order: { id: order.id, status: order.status } });
    const installment = { type: 'INSTALLMENT', status: 'PAID', sequence: 1, baseAmount: '200' };
    const release = { ...installment, sequence: 2 };
    estimate.payments.push(installment, release);
    const assertStatus = async (status: 'DUE' | 'REVIEW' | null, canRelease: boolean) => {
      db.estimate.findUnique.mockClear();
      for (const actor of [{ id: 1, role: { name: 'operator' } }, { id: 7, role: { name: 'dealer' } }] as const) {
        const [row] = await service.findAllForUser(actor);
        expect(row).toMatchObject({ materialReleasePaymentStatus: status, paymentAnchor: 'estimate-payment' });
        expect(row).not.toHaveProperty('paymentSchedule');
        const detail = await service.findOneForUser(1, actor);
        expect(detail).toMatchObject({ materialReleasePaymentStatus: status, paymentSchedule: { canRelease } });
      }
      expect(db.estimate.findUnique).toHaveBeenCalledTimes(2); // detail reads only
    };
    await assertStatus(null, true);
    expect((await service.findOne(1)).paymentSchedule?.next).toMatchObject({ kind: 'CITY_FEE' });
    const review = { refundReviewPending: true, refundReviewBaseAmount: '25', netPaidBaseAmount: '75', refundedAmount: '25' };
    estimate.payments.push({ ...installment, sequence: 3, baseAmount: '100', ...review });
    await assertStatus(null, true);
    Object.assign(release, { ...review, netPaidBaseAmount: '175' });
    await assertStatus('REVIEW', false);
    Object.assign(release, { refundReviewPending: false });
    await assertStatus('DUE', false);
    Object.assign(release, { refundCreditAmount: '25' });
    await assertStatus(null, true);
    plan.adjustments.push({ ...adjustment, kind: undefined, milestone: 'ORDER', sequence: 102 });
    await assertStatus('DUE', false);
    for (const name of ['Preparing for pickup', 'Ready to pick up']) {
      order.status.name = name;
      await assertStatus('DUE', false);
    }
    Object.assign(estimate, { materialRevisions: [{ id: 17 }] });
    expect((await service.findAll())[0]).toMatchObject({ materialReleasePaymentStatus: null, paymentAnchor: null });
    expect(await service.findOne(1)).toMatchObject({ materialReleasePaymentStatus: null, paymentSchedule: { canRelease: false } });
  });

  it('only flags uncovered material refunds on historical orders without a plan', async () => {
    const { service, estimate, order } = fixture();
    order.status.name = 'Awaiting release';
    const refund = { type: 'MATERIAL', status: 'PAID', baseAmount: '100', netPaidBaseAmount: '75', refundedAmount: '25' };
    const check = async (status: 'DUE' | 'REVIEW' | null) => {
      expect((await service.findAll())[0]).toMatchObject({ materialReleasePaymentStatus: status });
      expect(await service.findOne(1)).toMatchObject({ paymentSchedule: null, materialReleasePaymentStatus: status });
    };
    await check(null);
    estimate.payments.push({ ...refund, type: 'EXTRA' }, { ...refund, type: 'DELIVERY', refundReviewPending: true });
    await check(null);
    estimate.payments.push(refund);
    await check('DUE');
    Object.assign(refund, { refundReviewPending: true });
    await check('REVIEW');
    Object.assign(refund, { refundReviewPending: false, refundCreditAmount: '25' });
    await check(null);
    Object.assign(refund, { refundCreditAmount: '0' });
    estimate.status.name = 'Canceled';
    await check(null);
  });

  it.each(['UNPAID', 'PAID', 'REFUNDED'])('matches order details without changing %s history', async paymentStatus => {
    const snapshot = {
      version: 1, name: 'Half now', planId: 1,
      definition: {
        withoutInstallation: [
          { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
          { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
        ],
        withInstallation: [{ milestone: 'ORDER', basis: 'PROJECT', percent: 100 }],
      },
    };
    const estimate = {
      id: 9, idUser: 7, date: new Date('2024-01-01'), units: 1,
      dealerModeSnapshot: 'EXTERNAL', status: { name: 'Ordered' },
      user: { dealerMode: 'EXTERNAL', role: { name: 'dealer' } },
      rateT: '300', priceT: '400', customerPriceT: '400', totalPayable: '400', customerTotalPayable: '400',
      paymentPlanSnapshot: snapshot, customerCharges: [], installationJob: null,
      order: { id: 1, status: { name: 'Awaiting release' } },
      payments: paymentStatus === 'UNPAID' ? [] : [{
        id: 20, type: 'INSTALLMENT', sequence: 1, status: paymentStatus, baseAmount: '200',
        ...(paymentStatus === 'REFUNDED' ? { netPaidBaseAmount: '0', refundedAmount: '200' } : {}),
      }],
    };
    const order = { id: 1, idEst: 9, userId: 7, status: estimate.order.status, estimate, deliveries: [], extraCharges: [] };
    const db = {
      order: { findMany: jest.fn(async () => [order]), findUnique: jest.fn(async () => order) },
      estimate: { findUnique: jest.fn(async () => estimate) },
      user: { findMany: jest.fn(async () => []) },
      globalParameter: { findUnique: jest.fn(async () => ({ value: '500.00' })) },
    };
    const service = new OrdersService(db as any, {} as any, {} as any, {} as any);
    const original = JSON.stringify(order);

    for (const threshold of ['500.00', '250.00']) {
      db.globalParameter.findUnique.mockResolvedValue({ value: threshold });
      const expected = paymentStatus === 'UNPAID' && threshold === '500.00'
        ? ['400.00'] : ['200.00', '200.00'];
      const detail = await service.findOne(1);
      expect(detail.paymentSchedule?.rows.map(row => row.amount)).toEqual(expected);
      for (const actor of [{ id: 1, role: { name: 'admin' } }, { id: 7, role: { name: 'dealer' } }]) {
        const [listed] = await service.findAllForUser(actor as any);
        const schedule = buildPaymentSchedule({ ...listed.estimate, order: listed });
        expect(schedule?.rows.map(row => row.amount)).toEqual(expected);
        expect(listed.paymentAnchor).toBe('estimate-payment');
      }
      expect(JSON.stringify(order)).toBe(original);
    }
    if (paymentStatus !== 'UNPAID') expect(db.globalParameter.findUnique).not.toHaveBeenCalled();
  });
});
