import { reconcileChargeRefunds, recordManualReceipt, recordStripeReceipt, refreshPaymentAccounting } from '@/payments/payment-ledger';
import { attachLedgerStore } from '@/payments/testing/ledger-store';
import { ConfigService } from '@nestjs/config';
import { GlobalParameterKey, PaymentMethod, PaymentType, Prisma } from '@prisma/client';
import Stripe from 'stripe';
import { PaymentsService } from '@/payments/payments.service';
import { readInstallmentNoticeEligibility } from '@/payments/installment-notice-eligibility';
import { reconcileRevisedOrder } from '@/payments/estimate-order';
import { InstallationWorkflowService, INSTALLATION_DEPOSIT_TERMS, SCHEDULE_DEPOSIT_TERMS } from '@/installation/installation-workflow.service';
import {
  assertScheduleMilestone,
  buildPaymentSchedule,
  getPaymentSchedule,
  refreshScheduledInstallation,
  synchronizeScheduleChanges,
} from './payment-schedule';
import { defaultPlan, planRows, PlanDefinition } from './payment-plan';
import { ValidationPipe } from '@nestjs/common';
import { RegisterUserDto } from '@/auth/dto/register-user.dto';
import { UpdateProfileDto } from '@/auth/dto/update-profile.dto';
import { withAgreementTransaction } from '@/contracts/agreement-content';
import { PaymentsController } from '@/payments/payments.controller';
import { CreatePublicCheckoutSessionDto } from '@/payments/dto/create-public-checkout-session.dto';
import { CreateCheckoutSessionDto } from '@/payments/dto/create-checkout-session.dto';
import { RecordManualPaymentDto } from '@/payments/dto/record-manual-payment.dto';
import { DeliveriesService } from '@/deliveries/deliveries.service';
import { fulfillmentState, publicFulfillment, reportFulfillmentSummary } from '@/deliveries/estimate-fulfillment-policy';
import { EstimatesService } from '@/estimates/estimates.service';
import { MaterialRevisionsService } from '@/estimates/material-revisions/material-revisions.service';

const plan: PlanDefinition = {
  withInstallation: [
    { milestone: 'ORDER', basis: 'PROJECT', percent: 50 },
    { milestone: 'RELEASE', basis: 'PROJECT', percent: 40 },
    { milestone: 'COMPLETE', basis: 'PROJECT', percent: 10 },
  ],
  withoutInstallation: [
    { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
    { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
  ],
};
const decimal = (v: number) => new Prisma.Decimal(v);
const pickupRevision = 'faf00cb2-ff42-4f6b-af7e-4d50526dd7f2';

type ConfirmedItem = [sequence: number, amountCents: number, cityFeeCents?: number];
function confirmedPayment(...items: ConfirmedItem[]) {
  return {
    confirmedAmountCents: items.reduce((sum, [, cents]) => sum + cents, 0),
    confirmedItems: items.map(([sequence, amountCents, cityFeeCents]) => ({
      sequence, amountCents, ...(cityFeeCents === undefined ? {} : { cityFeeCents }),
    })),
  };
}

// Servicios reales, Stripe y persistencia simulados; nunca realiza cobros externos.
function fixture({
  mode = 'EXTERNAL',
  role = 'dealer',
  deposit = 250,
  material = 8000,
  installation = 2000,
  threshold = 0,
} = {}) {
  const estimate: any = {
    id: 1,
    idUser: 7,
    number: '190999',
    units: 2,
    status: { name: 'Active' },
    order: null,
    fulfillment: installation || deposit ? null : { choice: 'PICKUP', revision: pickupRevision },
    payments: [],
    priceT: decimal(material),
    rateT: decimal(5000),
    customerPriceT: decimal(material),
    totalPayable: decimal(material),
    customerTotalPayable: decimal(material),
    taxAmount: decimal(0),
    taxRate: decimal(0),
    dealerModeSnapshot: mode,
    publicTokenEnabled: true,
    publicToken: 'customer-link',
    publicTotalToken: 'customer-total-link',
    paymentPlanSnapshot: {
      version: 1,
      planId: 2,
      name: 'Project 50/40/10',
      definition: plan,
    },
    customerFirstName: 'Jane',
    customerLastName: 'Rivera',
    customerEmail: 'jane@example.test',
    customerPhone: '+13055550111',
    customerStreet: '123 Example Street',
    customerCity: 'Miami',
    customerState: 'FL',
    customerPostalCode: '33101',
    user: {
      id: 7,
      firstName: 'Account',
      lastName: 'Owner',
      email: 'owner@example.test',
      phone: '+13055550122',
      role: { name: role },
    },
    installationJob: installation
      ? {
          id: 3,
          estimateId: 1,
          status: 'MATERIAL_PAYMENT_PENDING',
          quotes: [{ status: 'APPROVED', total: decimal(installation) }],
          permit: null,
          appointments: [],
        }
      : null,
  };
  if (deposit)
    estimate.payments.push({
      id: 9,
      idEst: 1,
      type: 'INSTALLATION_DEPOSIT',
      sequence: 1,
      status: 'PAID',
      baseAmount: decimal(deposit),
      amount: decimal(deposit),
    });
  const installmentMarkers: Array<{ entityId: number; message: string }> = [];
  const tx: any = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
    referralAttribution: { findUnique: jest.fn().mockResolvedValue(null) },
    estimateAgreement: { findFirst: jest.fn().mockResolvedValue(null) },
    estimate: {
      findUnique: jest.fn(async (args) => {
        const filter = args?.include?.payments?.where;
        return filter ? { ...estimate, payments: estimate.payments.filter(p => p.type === filter.type &&
          (!filter.sequence || p.sequence === filter.sequence)).sort((a, b) => b.sequence - a.sequence).slice(0, 1) } : estimate;
      }),
      findUniqueOrThrow: jest.fn(async () => estimate),
      findFirst: jest.fn(async ({ where }) =>
        where.dealerModeSnapshot === 'INTERNAL' && mode !== 'INTERNAL'
          ? null
          : estimate,
      ),
      update: jest.fn(async ({ data }) => {
        Object.assign(estimate, data);
        if (data.statusId === 2) estimate.status = { name: 'Ordered' };
        if (data.statusId === 3) estimate.status = { id: 3, name: 'Pending order review' };
        return estimate;
      }),
    },
    globalParameter: {
      findUnique: jest.fn(async ({ where }) => ({ value: decimal(where.key === GlobalParameterKey.MATERIAL_ONLY_UPFRONT_THRESHOLD ? threshold : 0.03) })),
    },
    installationJob: {
      update: jest.fn(async ({ data }) =>
        Object.assign(estimate.installationJob, data),
      ),
    },
    payment: {
      findMany: jest.fn(async ({ where = {} }) => estimate.payments.filter(p =>
        (where.idEst == null || p.idEst === where.idEst) &&
        (where.type == null || p.type === where.type) &&
        (where.status == null || p.status === where.status) &&
        (where.stripeSessionId == null || (typeof where.stripeSessionId === 'string' ? p.stripeSessionId === where.stripeSessionId : Boolean(p.stripeSessionId)))
      ).map(p => ({ ...p, estimate }))),
      updateMany: jest.fn(async ({ where, data }) => {
        const rows = estimate.payments.filter(p => p.stripeSessionId === where.stripeSessionId &&
          !(where.status?.notIn ?? []).includes(p.status));
        rows.forEach(p => Object.assign(p, data));
        return { count: rows.length };
      }),
      findUnique: jest.fn(async ({ where }) => {
        const key = where.idEst_type_sequence;
        const p = estimate.payments.find((p) =>
          key
            ? p.type === key.type && p.sequence === key.sequence
            : where.stripeSessionId
              ? p.stripeSessionId === where.stripeSessionId
              : where.deliveryId ? p.deliveryId === where.deliveryId : p.id === where.id,
        );
        return p
          ? {
              ...p,
              estimate,
              order: estimate.order?.paymentId === p.id ? estimate.order : null,
            }
          : null;
      }),
      upsert: jest.fn(async ({ where, create, update }) => {
        const old = estimate.payments.find(
          (p) =>
            p.type === where.idEst_type_sequence.type &&
            p.sequence === where.idEst_type_sequence.sequence,
        );
        if (old) return Object.assign(old, update);
        const p = { id: 40 + estimate.payments.length, currency: 'usd', refundedAmount: decimal(0), refundCreditAmount: decimal(0), refundReviewBaseAmount: decimal(0), refundReviewPending: false, ...create };
        estimate.payments.push(p);
        return p;
      }),
      update: jest.fn(async ({ where, data }) =>
        Object.assign(
          estimate.payments.find((p) => p.id === where.id),
          data,
        ),
      ),
    },
    orderSequence: { create: jest.fn(async () => ({ id: 22 })) },
    orderStatus: {
      findUnique: jest.fn(async () => ({ id: 1, name: 'Pending' })),
    },
    estimateStatus: {
      upsert: jest.fn(async () => ({ id: 3, name: 'Pending order review' })),
      findUnique: jest.fn(async () => ({ id: 2, name: 'Ordered' })),
    },
    order: {
      create: jest.fn(async ({ data }) => {
        estimate.order = { id: 22, ...data, status: { name: 'Pending' } };
        return estimate.order;
      }),
      findUnique: jest.fn(async () => estimate.order),
    },
    eventLog: {
      create: jest.fn(async () => ({})),
      findMany: jest.fn(async ({ where }) => installmentMarkers.filter(row => row.entityId === where.entityId && where.message.in.includes(row.message))),
      createMany: jest.fn(async ({ data }) => { installmentMarkers.push(...data); return { count: data.length }; }),
    },
  };
  tx.payment.findUniqueOrThrow = tx.payment.findUnique;
  const ledger = attachLedgerStore(tx, () => estimate.payments);
  tx.order.findUniqueOrThrow = tx.order.findUnique;
  tx.$transaction = jest.fn(async (work) => work(tx));
  const notifications = {
    createAndSend: jest.fn(),
    createAndSendToRoles: jest.fn(),
  };
  const workflow = new InstallationWorkflowService(
    tx,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  jest.spyOn(workflow, 'refreshUnpaidDealerMeasurements').mockResolvedValue(undefined);
  const config = {
    get: (key: string) =>
      key === 'STRIPE_SECRET_KEY'
        ? 'sk_test_simulated'
        : key === 'STRIPE_WEBHOOK_SECRET' ? 'whsec_test'
        : key === 'FRONTEND_URL'
          ? 'http://localhost:3000'
          : undefined,
  } as ConfigService;
  const service = new PaymentsService(tx, config, workflow, notifications as never);
  const stripe = (service as any).stripe as Stripe;
  const refunds = jest.spyOn(stripe.refunds, 'list').mockResolvedValue({ data: [], has_more: false } as any);
  const intent = jest.spyOn(stripe.paymentIntents, 'retrieve').mockImplementation(async (id: string) => {
    const sessionId = id.startsWith('pi_cs_') ? id.slice(3) : 'cs_simulated';
    const group = estimate.payments.filter(p => p.stripeSessionId === sessionId);
    return { id, status: 'succeeded', latest_charge: { id: `ch_${id}`, payment_intent: id, paid: true, captured: true,
      currency: 'usd', created: 1700000000, amount_captured: group.reduce((sum, p) => sum + Math.round(Number(p.amount) * 100), 0),
      payment_method_details: { type: 'card', card: { brand: 'visa' } } } } as any;
  });
  const createSession = jest
    .spyOn(stripe.checkout.sessions, 'create')
    .mockResolvedValue({
      id: 'cs_simulated',
      url: 'https://checkout.stripe.com/simulated',
    } as Stripe.Response<Stripe.Checkout.Session>);
  const actor: any = { id: 7, role: { name: role } };
  const approve = () => service.approveOrder(1, { id: 1, role: { name: "admin" } });
  const manual = async (sequence: number, admin = true, cityFeeAccepted = false) => {
    // The fixture confirms the displayed installment, including credited zero amounts.
    const row = (await getPaymentSchedule(tx, 1))!.rows.find(item => item.sequence === sequence)!;
    return service.recordManualPayment({
      ...confirmedPayment([sequence, Math.round(Number(row.balance) * 100),
        row.kind === 'CITY_FEE' ? Math.round(Number(row.amount) * 100) : undefined]),
      estimateId: 1,
      fulfillmentRevision: estimate.fulfillment?.revision,
      type: PaymentType.INSTALLMENT,
      sequence,
      method: PaymentMethod.CASH,
      fundsVerified: true,
      cityFeeAccepted,
      reference: `receipt-${sequence}`,
      actor: admin ? { id: 1, role: { name: 'admin' } } : actor,
    });
  };
  return { ledger, refunds, intent, stripe, estimate, tx, service, workflow, notifications, actor, manual, approve, createSession };
}

describe('Delivery charges after installation cancellation', () => {
  const item = { type: PaymentType.DELIVERY, sequence: 1 };
  const dto = { ...item, estimateId: 1 };
  function project(mode: string, refunded: boolean) {
    const f = fixture({ mode });
    const delivery = { id: 71, orderId: 22, sequence: 1, type: 'INSTALLATION_OVERRIDE',
      status: refunded ? 'READY_TO_SCHEDULE' : 'PAYMENT_DUE', total: decimal(120) };
    f.estimate.installationJob.status = 'CANCELED';
    f.estimate.paymentPlanSnapshot = null;
    f.estimate.status.name = 'Ordered';
    f.estimate.order = { id: 22, number: 'OR22', status: { name: 'Preparing for pickup' },
      deliveries: [delivery], extraCharges: [] };
    if (refunded) f.estimate.payments.push({
      id: 10, idEst: 1, ...item, deliveryId: delivery.id, status: 'REFUNDED', baseAmount: decimal(120),
      netPaidBaseAmount: decimal(0), refundedAmount: decimal(120), refundCreditAmount: decimal(30),
    });
    f.tx.orderDelivery = {
      findFirst: jest.fn(async ({ where }) => f.estimate.order.deliveries.find(d => d.sequence === where.sequence)),
      findUnique: jest.fn(async ({ where }) => f.estimate.order.deliveries.find(d => d.id === where.id)),
    };
    return { ...f, delivery, controller: new PaymentsController(f.service) };
  }

  it.each([false, true])('excludes only the orphan charge from offers, notices and all payment routes (refund %s)', async refunded => {
    const f = project('INTERNAL', refunded);
    f.estimate.order.deliveries.push({
      ...f.delivery, id: 72, sequence: 2, type: 'PRE_DELIVERY', status: 'PAYMENT_DUE', total: decimal(50),
    });
    const before = JSON.stringify(f.estimate.payments);
    await expect(f.controller.getPublicPaymentContext('customer-link')).resolves.toMatchObject({
      payments: [{ type: 'DELIVERY', sequence: 2, baseAmount: '50.00' }],
    });
    await expect(readInstallmentNoticeEligibility(f.tx, 1)).resolves.toMatchObject({
      installments: [{ key: 'delivery:2', amount: '50.00' }],
    });
    await expect(f.controller.createPublicCheckoutSession('customer-link', item)).rejects.toThrow('requires staff review');
    await expect(f.controller.createPublicCheckoutSession('customer-link', {
      items: [item, { ...item, sequence: 2 }], expectedBalance: refunded ? 140 : 170,
    })).rejects.toThrow('A selected payment is no longer available');
    await expect(f.controller.recordManualPayment({
      ...dto, ...confirmedPayment([1, refunded ? 9000 : 12000]), method: PaymentMethod.CASH,
      fundsVerified: true, reference: 'cash-receipt',
    }, { user: { id: 1, role: { name: 'admin' } } } as any)).rejects.toThrow('requires staff review');
    const g = project('EXTERNAL', refunded);
    await expect(g.controller.createCheckoutSession(dto, { user: g.actor } as any)).rejects.toThrow('requires staff review');
    expect(JSON.stringify(f.estimate.payments)).toBe(before);
    for (const test of [f, g]) {
      expect(test.tx.payment.upsert).not.toHaveBeenCalled();
      expect(test.createSession).not.toHaveBeenCalled();
    }
  });

  it('does not resume or modify an existing checkout after the installation is canceled', async () => {
    const f = project('EXTERNAL', false);
    f.estimate.installationJob.status = 'APPROVED';
    const checkout = () => f.controller.createCheckoutSession(dto, { user: f.actor } as any);
    await checkout();
    expect(f.estimate.payments[1]).toMatchObject({ deliveryId: 71, status: 'PENDING', stripeSessionId: 'cs_simulated' });
    const retrieve = jest.spyOn(f.stripe.checkout.sessions, 'retrieve').mockResolvedValue({
      id: 'cs_simulated', status: 'open', payment_status: 'unpaid', url: 'https://example.test/checkout',
    } as any);
    const expire = jest.spyOn(f.stripe.checkout.sessions, 'expire').mockResolvedValue({} as any);
    f.estimate.installationJob.status = 'CANCELED';
    await expect(checkout()).rejects.toThrow('requires staff review');
    expect(retrieve).not.toHaveBeenCalled();
    expect(expire).not.toHaveBeenCalled();
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(f.estimate.payments[1]).toMatchObject({ deliveryId: 71, status: 'PENDING', stripeSessionId: 'cs_simulated' });
  });

  it('checks the delivery sequence for an older refund without a delivery id and allows active installations', async () => {
    const f = project('INTERNAL', true);
    f.estimate.payments[1].deliveryId = null;
    const offers = async () => (await f.controller.getPublicPaymentContext('customer-link')).payments;
    f.estimate.installationJob = null;
    expect(await offers()).toEqual([]);
    f.estimate.installationJob = { id: 3, status: 'APPROVED', quotes: [], canceledAt: new Date() };
    expect(await offers()).toEqual([]);
    f.estimate.installationJob.canceledAt = null;
    expect(await offers()).toMatchObject([{ ...item, baseAmount: '90.00' }]);
    f.delivery.status = 'CANCELED';
    expect(await offers()).toEqual([]);
  });
});

describe('First payment fulfillment through the payment controller', () => {
  const destination = { street: '201 Test Road', city: 'Miami', state: 'FL', postalCode: '33101' };
  const delivery = { choice: 'DELIVERY', revision: '14e9d154-6db2-45dc-b7d9-40a48736b26a',
    quote: { revision: 2, routeProvider: 'SYNTHETIC', distanceMeters: 16093, maxDeliveryMiles: '50',
      origin: { ...destination, street: '100 Warehouse Street' }, destination,
      pricing: { roadMiles: '10.00', basePrice: '120.00', includedMiles: '5', additionalMiles: '5.00',
        additionalMilePrice: '2.00', additionalMileageCharge: '10.00', total: '130.00' } } };
  const first = { estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1 };
  const admin = { user: { id: 1, role: { name: 'admin' } } } as any;
  const manual = { ...first, ...confirmedPayment([1, 400000]), reference: 'FIRST-1', method: PaymentMethod.CASH, fundsVerified: true as const };

  it('shows the accepted delivery separately after a partial payment until the order takes over', async () => {
    const f = fixture({ mode: 'INTERNAL', material: 1000, threshold: 1000, installation: 0, deposit: 0 });
    f.estimate.fulfillment = structuredClone(delivery);
    f.estimate.publicToken = 'v2_customer-link';
    const controller = new PaymentsController(f.service);
    const context = () => controller.getPublicPaymentContext(f.estimate.publicToken);
    const pay = (customAmount: number, expectedBalance: number, fulfillmentRevision?: string) =>
      controller.recordManualPayment({
        estimateId: 1, type: PaymentType.INSTALLMENT, method: PaymentMethod.CASH, reference: 'PARTIAL-' + customAmount,
        ...confirmedPayment([1, customAmount * 100]),
        fundsVerified: true, customAmount, expectedBalance, fulfillmentRevision,
      }, admin);
    const summary = { choice: 'DELIVERY', deliveryTotal: '130.00' };
    expect(reportFulfillmentSummary(f.estimate)).toEqual(summary);
    await expect(context()).resolves.toMatchObject({
      fulfillment: { ...summary, revision: delivery.revision }, payment: { baseAmount: '1000.00' },
    });
    await pay(100, 1000, delivery.revision);
    expect(f.estimate.order).toBeNull();
    expect(fulfillmentState(f.estimate)).toMatchObject({ eligible: false, choice: null, revision: null });
    expect(reportFulfillmentSummary(f.estimate)).toEqual(summary);
    const after = await context();
    expect(after).toMatchObject({
      fulfillmentRequired: false, payment: { baseAmount: '900.00' },
      schedule: { total: '1000.00', paid: '100.00', balance: '900.00', fullBalance: { amount: '900.00' } },
    });
    expect(after).toHaveProperty('fulfillment', { ...summary, revision: null });
    expect(JSON.stringify(after)).not.toContain(destination.street);
    expect(JSON.stringify(after)).not.toContain(delivery.revision);
    await pay(900, 900);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.estimate.order.estimateFulfillment.connect.revision).toBe(delivery.revision);
    expect(reportFulfillmentSummary(f.estimate)).toBeNull();
    await expect(context()).resolves.not.toHaveProperty('fulfillment');
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ total: '1000.00', balance: '0.00' });
    expect(f.estimate.payments.map(p => p.type)).toEqual(['INSTALLMENT']);
  });

  it('reports only persisted choices and never adds an invalid, canceled or included delivery', () => {
    const paid = { payments: [{ status: 'PAID' }] };
    const installationJob = { status: 'REQUESTED' };
    expect(reportFulfillmentSummary({ installationJob })).toBeNull();
    expect(publicFulfillment(paid, 'customer-link')).toEqual({});
    expect(reportFulfillmentSummary({ fulfillment: { choice: 'DELIVERY', quote: null } })).toBeNull();
    expect(reportFulfillmentSummary({ fulfillment: { choice: 'DELIVERY', quote: { pricing: { total: '99.00' } } } })).toBeNull();
    const installation = { choice: 'INSTALLATION' as const, quote: null };
    expect(reportFulfillmentSummary({ installationJob, fulfillment: installation }))
      .toEqual({ choice: 'INSTALLATION', deliveryTotal: null });
    expect(reportFulfillmentSummary({ installationJob, fulfillment: { choice: 'DELIVERY', quote: delivery.quote } }))
      .toEqual({ choice: 'INSTALLATION', deliveryTotal: null });
    expect(reportFulfillmentSummary({ installationJob: { status: 'CANCELED' }, fulfillment: installation })).toBeNull();
    expect(reportFulfillmentSummary({ fulfillment: { choice: 'PICKUP', quote: null } }))
      .toEqual({ choice: 'PICKUP', deliveryTotal: null });
  });

  it.each([false, true])('keeps the same principal and fees, resumes and processes a single order (public=%s)', async internal => {
    const f = fixture({ deposit: 0, installation: 0, mode: internal ? 'INTERNAL' : 'EXTERNAL' });
    Object.assign(f.estimate, { fulfillment: delivery, publicToken: 'v2_customer-link' });
    const controller = new PaymentsController(f.service);
    const checkout = (fulfillmentRevision?: string) => internal
      ? controller.createPublicCheckoutSession(f.estimate.publicToken, { type: first.type, sequence: 1, fulfillmentRevision })
      : controller.createCheckoutSession({ ...first, fulfillmentRevision }, { user: f.actor } as any);
    if (internal) {
      const context = await controller.getPublicPaymentContext(f.estimate.publicToken);
      expect(context).toMatchObject({ fulfillmentRequired: false, fulfillment: {
        choice: 'DELIVERY', deliveryTotal: '130.00', revision: delivery.revision },
        payment: { baseAmount: '4000.00', totalAmount: '4120.00' } });
      expect(JSON.stringify(context)).not.toContain(destination.street);
      expect(JSON.stringify(context)).not.toContain('100 Warehouse Street');
    }
    await expect(checkout()).rejects.toMatchObject({ response: { code: 'FULFILLMENT_CHANGED' } });
    await expect(checkout(pickupRevision)).rejects.toMatchObject({ response: { code: 'FULFILLMENT_CHANGED' } });
    expect(f.createSession).not.toHaveBeenCalled();
    await checkout(delivery.revision);
    const payment = f.estimate.payments[0];
    expect(payment.baseAmount.toFixed(2)).toBe('4000.00');
    expect(payment.amount.toFixed(2)).toBe('4120.00');
    expect(payment.processingCostSnapshot.components.material).toBe('4120.00');
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('8000.00');
    jest.spyOn(f.stripe.checkout.sessions, 'retrieve').mockResolvedValue({
      id: 'cs_simulated', status: 'open', payment_status: 'unpaid', url: 'https://checkout.stripe.com/simulated',
    } as any);
    await expect(checkout(pickupRevision)).rejects.toMatchObject({ response: { code: 'FULFILLMENT_CHANGED' } });
    await checkout(delivery.revision);
    expect(f.createSession).toHaveBeenCalledTimes(1);
    const paid = { id: 'cs_simulated', payment_status: 'paid', payment_intent: 'pi_cs_simulated',
      amount_total: 412000, currency: 'usd' };
    await (f.service as any).processPaidCheckoutSession(f.tx, paid);
    await (f.service as any).processPaidCheckoutSession(f.tx, paid);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.tx.order.create.mock.calls[0][0].data.estimateFulfillment).toEqual({
      connect: { estimateId: 1, revision: delivery.revision, AND: [{ orderId: null }] } });
    expect(f.tx.order.create.mock.calls[0][0].data).not.toHaveProperty('fulfillmentMethod');
    expect(f.estimate.payments.map(p => p.type)).toEqual(['INSTALLMENT']);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('4000.00');
  });

  it.each([
    ['private', false], ['private', true], ['public', false], ['public', true], ['manual', true],
  ] as const)('keeps a completed delivery payment when closing checkout via %s (paid during expiration=%s)', async (entry, race) => {
    const f = fixture({ deposit: 0, installation: 0, mode: entry === 'public' ? 'INTERNAL' : 'EXTERNAL' });
    f.estimate.fulfillment = structuredClone(delivery);
    await f.manual(1);
    const order = f.estimate.order;
    const charge = { id: 71, orderId: order.id, sequence: 1, type: 'STANDARD', status: 'PAYMENT_DUE', total: decimal(130) };
    Object.assign(order, { status: { name: 'Ready to pick up' }, estimate: { installationJob: null },
      fulfillmentMethod: 'COMPANY_DELIVERY', estimateFulfillment: f.estimate.fulfillment, deliveries: [charge], extraCharges: [] });
    f.tx.orderDelivery = {
      findFirst: jest.fn(async () => charge), findUnique: jest.fn(async () => charge),
      update: jest.fn(async ({ data }) => Object.assign(charge, data)), updateMany: jest.fn(),
    };
    const controller = new PaymentsController(f.service);
    const request = { user: f.actor } as any;
    const dto = { estimateId: 1, type: PaymentType.DELIVERY, sequence: charge.sequence };
    const balance = buildPaymentSchedule(f.estimate)?.balance;
    if (entry === 'public') await controller.createPublicCheckoutSession('customer-link', { type: dto.type, sequence: dto.sequence });
    else await controller.createCheckoutSession(dto, request);
    const payment = f.estimate.payments.find(p => p.type === dto.type);
    expect(payment.baseAmount.toFixed(2)).toBe('130.00');
    const paid = { id: payment.stripeSessionId, payment_status: 'paid', status: 'complete',
      payment_intent: 'pi_cs_simulated', amount_total: Math.round(Number(payment.amount) * 100), currency: 'usd' };
    const read = jest.spyOn(f.stripe.checkout.sessions, 'retrieve').mockResolvedValue(paid as any);
    if (race) read.mockResolvedValueOnce({ ...paid, payment_status: 'unpaid', status: 'open' } as any);
    const expire = jest.spyOn(f.stripe.checkout.sessions, 'expire').mockRejectedValue(new Error('Already completed'));
    const refund = jest.spyOn(f.stripe.refunds, 'create').mockRejectedValue(new Error('No automatic refunds'));
    if (entry === 'manual') {
      await expect(controller.recordManualPayment({ ...manual, ...dto, ...confirmedPayment([1, 13000]) }, admin))
        .rejects.toThrow('already confirmed this charge as paid');
    } else if (entry === 'public') {
      await expect(controller.cancelPublicCheckoutSession('customer-link', { type: dto.type, sequence: dto.sequence }))
        .resolves.toEqual({ status: 'paid' });
    } else {
      await expect(controller.cancelCheckoutSession(dto, request)).resolves.toEqual({ status: 'paid', orderId: order.id });
    }
    expect(expire).toHaveBeenCalledTimes(race ? 1 : 0);
    expect(read).toHaveBeenCalledTimes(race ? 2 : 1);
    expect(payment.status).toBe('PAID');
    expect(charge.status).toBe('READY_TO_SCHEDULE');
    const deliveries = new DeliveriesService(f.tx, {} as never, {} as never, f.notifications as never, {} as never, {} as never);
    await expect(deliveries.selectPickup(order.id, f.actor)).rejects.toThrow('paid delivery cannot be changed');
    expect(f.tx.orderDelivery.updateMany).not.toHaveBeenCalled();
    expect(order.estimateFulfillment).toEqual(delivery);
    expect(order.fulfillmentMethod).toBe('COMPANY_DELIVERY');
    expect(f.ledger.receipts.filter(row => row.paymentId === payment.id)).toEqual([
      expect.objectContaining({ stripeSessionId: paid.id, stripePaymentIntentId: paid.payment_intent }),
    ]);
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(refund).not.toHaveBeenCalled();
    expect(f.ledger.refunds).toHaveLength(0);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe(balance);
  });

  it.each(['customer-link', 'customer-total-link', 'v2_new', 'total_v2_new'])('preserves existing links and gates new ones (%s)', async token => {
    const f = fixture({ mode: 'INTERNAL', deposit: 0, installation: 0 });
    f.estimate.fulfillment = null;
    f.estimate[token.includes('total') ? 'publicTotalToken' : 'publicToken'] = token;
    const controller = new PaymentsController(f.service);
    const required = token.includes('v2_');
    await expect(controller.getPublicPaymentContext(token)).resolves.toMatchObject({
      fulfillmentRequired: required, fulfillment: null,
    });
    const start = controller.createPublicCheckoutSession(token, { type: first.type, sequence: 1 });
    if (required) {
      await expect(start).rejects.toMatchObject({ response: { code: 'FULFILLMENT_REQUIRED' } });
      expect(f.createSession).not.toHaveBeenCalled();
    } else {
      await expect(start).resolves.toHaveProperty('url');
      expect(f.createSession).toHaveBeenCalledTimes(1);
    }
  });

  it('requires a current selection for manual payment and honors a receipt-only history', async () => {
    const f = fixture({ deposit: 0, installation: 0 });
    const controller = new PaymentsController(f.service);
    f.estimate.fulfillment = null;
    await expect(controller.recordManualPayment(manual, admin)).rejects.toMatchObject({ response: { code: 'FULFILLMENT_REQUIRED' } });
    f.estimate.fulfillment = delivery;
    await expect(controller.recordManualPayment({ ...manual, fulfillmentRevision: pickupRevision }, admin))
      .rejects.toMatchObject({ response: { code: 'FULFILLMENT_CHANGED' } });
    expect(f.tx.payment.upsert).not.toHaveBeenCalled();
    await controller.recordManualPayment({ ...manual, fulfillmentRevision: delivery.revision }, admin);
    expect(f.estimate.payments[0].amount.toFixed(2)).toBe('4000.00');
    expect(f.tx.order.create.mock.calls[0][0].data.estimateFulfillment.connect.revision).toBe(delivery.revision);
    const historical = fixture({ deposit: 0, installation: 0 });
    historical.estimate.fulfillment = null;
    historical.estimate.payments.push({ type: 'PERMIT', status: 'CANCELED', receipts: [{ id: 8 }] });
    await new PaymentsController(historical.service).recordManualPayment(manual, admin);
    expect(historical.tx.order.create.mock.calls[0][0].data).not.toHaveProperty('estimateFulfillment');
  });

  it('retains the original unpaid installation request and still requires administrative approval', async () => {
    const f = fixture({ deposit: 0 });
    const requestedAt = new Date('2025-12-01T00:00:00Z');
    Object.assign(f.estimate.installationJob, { requestedById: 7, requestedAt });
    f.tx.estimateFulfillment = { create: jest.fn(({ data }) => f.estimate.fulfillment = data) };
    await f.manual(1);
    expect(f.estimate.fulfillment).toMatchObject({ choice: 'INSTALLATION', acceptedById: 7, acceptedAt: requestedAt });
    expect(f.estimate.order).toBeNull();
    expect(f.estimate.status.name).toBe('Pending order review');
    await f.approve();
    await f.approve();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.tx.order.create.mock.calls[0][0].data.estimateFulfillment.connect.revision).toBe(f.estimate.fulfillment.revision);
  });
});

describe('Manual payment confirmation against the current balance', () => {
  const admin = { user: { id: 1, role: { name: 'admin' } } } as any;
  const cash = { estimateId: 1, method: PaymentMethod.CASH, fundsVerified: true as const, reference: 'CASH-A' };
  const selected = { ...cash, type: PaymentType.INSTALLMENT, sequences: [1], fulfillmentRevision: pickupRevision,
    ...confirmedPayment([1, 100000]) };
  const changed = (confirmedAmountCents: number, currentAmountCents: number) => ({
    status: 409, response: { code: 'MANUAL_PAYMENT_CHANGED', confirmedAmountCents, currentAmountCents },
  });
  const contribute = (controller: PaymentsController) => controller.recordManualPayment({
    ...cash, reference: 'CASH-B', type: PaymentType.INSTALLMENT, fulfillmentRevision: pickupRevision,
    customAmount: 100, expectedBalance: 1000, ...confirmedPayment([1, 10000]),
  }, { user: { id: 2, role: { name: 'admin' } } } as any);

  it('requires exact cents, unique charges and explicit verification despite implicit JSON conversion', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } });
    const validate = (overrides: object) => pipe.transform({ ...selected, ...overrides }, {
      type: 'body', metatype: RecordManualPaymentDto,
    });
    await expect(validate({})).resolves.toMatchObject(selected);
    for (const invalid of [
      { fundsVerified: 'false' }, { confirmedAmountCents: undefined }, { confirmedAmountCents: '100000' },
      { confirmedAmountCents: 100000.5 }, { confirmedItems: [] }, { confirmedItems: [null] },
      { confirmedItems: [{ sequence: 1, amountCents: '100000' }] }, confirmedPayment([1, 50000], [1, 50000]),
    ]) await expect(validate(invalid)).rejects.toMatchObject({ status: 400 });
  });

  it.each([PaymentType.DELIVERY, PaymentType.EXTRA])('checks the current %s charge before writing a receipt', async type => {
    const f = fixture();
    f.estimate.order = { id: 22, status: { name: 'Ready to pick up' }, deliveries: [], extraCharges: [] };
    const charge = { id: 7, sequence: 2, status: 'PAYMENT_DUE', total: decimal(122.12) };
    f.tx[type === PaymentType.DELIVERY ? 'orderDelivery' : 'orderExtraCharge'] = { findFirst: jest.fn(async () => charge) };
    await expect(new PaymentsController(f.service).recordManualPayment({
      ...cash, type, sequence: 2, ...confirmedPayment([2, 10100]),
    }, admin)).rejects.toMatchObject(changed(10100, 12212));
    expect(f.ledger.receipts).toHaveLength(0);
    expect(f.tx.payment.upsert).not.toHaveBeenCalled();
  });

  it('rejects an outdated installation deposit before recording a payment', async () => {
    const f = fixture({ deposit: 0 });
    const job = f.estimate.installationJob;
    job.quotes[0].status = 'DRAFT';
    job.status = 'DEPOSIT_PAYMENT_PENDING';
    job.dealerMeasurementsAcceptedAt = null;
    job.depositAmountSnapshot = decimal(250);
    await expect(new PaymentsController(f.service).recordManualPayment({
      ...cash, type: PaymentType.INSTALLATION_DEPOSIT, ...confirmedPayment([1, 20000]),
    }, admin)).rejects.toMatchObject(changed(20000, 25000));
    expect(f.ledger.receipts).toHaveLength(0);
    expect(job.status).toBe('DEPOSIT_PAYMENT_PENDING');
  });

  it.each(['before submission', 'between preview and write'])('rejects the old amount after a contribution %s', async when => {
    const f = fixture({ material: 1000, threshold: 1000, installation: 0, deposit: 0 });
    const controller = new PaymentsController(f.service);
    expect((await getPaymentSchedule(f.tx, 1))?.next?.balance).toBe('1000.00');
    if (when === 'before submission') {
      await contribute(controller);
    } else {
      // Commit another administrator's receipt once the first transaction has returned its preview.
      f.tx.$transaction.mockImplementationOnce(async work => {
        const preview = await work(f.tx);
        await contribute(controller);
        return preview;
      });
    }

    await expect(controller.recordManualPayment(selected, admin)).rejects.toMatchObject(changed(100000, 90000));
    expect(f.ledger.receipts.map(r => [r.manualReference, r.baseAmount.toFixed(2)])).toEqual([['CASH-B', '100.00']]);
    expect(f.tx.payment.upsert).toHaveBeenCalledTimes(1);
    expect(f.tx.order.create).not.toHaveBeenCalled();
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('900.00');
    const reviewed = { ...selected, ...confirmedPayment([1, 90000]) };
    await controller.recordManualPayment(reviewed, admin);
    await expect(controller.recordManualPayment(reviewed, admin)).rejects.toThrow();
    expect(f.ledger.receipts.map(r => [r.manualReference, r.baseAmount.toFixed(2)]))
      .toEqual([['CASH-B', '100.00'], ['CASH-A', '900.00']]);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
  });

  it('distinguishes a changed project balance from the cash received on a partial payment', async () => {
    const f = fixture({ material: 1000, threshold: 1000, installation: 0, deposit: 0 });
    const controller = new PaymentsController(f.service);
    const request = { ...cash, type: PaymentType.INSTALLMENT, fulfillmentRevision: pickupRevision, expectedBalance: 1000 };
    await contribute(controller);
    const partial = { ...request, ...confirmedPayment([1, 10000]), customAmount: 100 };
    const rejected = controller.recordManualPayment(partial, admin);
    await expect(rejected).rejects.toMatchObject({
      status: 409, response: { code: 'MANUAL_PAYMENT_CHANGED', confirmedAmountCents: 10000 },
    });
    await expect(rejected).rejects.not.toHaveProperty('response.currentAmountCents');
    const full = { ...request, ...confirmedPayment([1, 100000]), payFullBalance: true };
    await expect(controller.recordManualPayment(full, admin)).rejects.toMatchObject(changed(100000, 90000));
    expect(f.ledger.receipts.map(r => r.baseAmount.toFixed(2))).toEqual(['100.00']);
    expect(f.tx.order.create).not.toHaveBeenCalled();
  });

  it('never moves a retry without explicit sequences to the next equal-amount installment', async () => {
    const f = fixture({ material: 2000, installation: 0, deposit: 0 });
    const controller = new PaymentsController(f.service);
    const request = { ...cash, type: PaymentType.INSTALLMENT, fulfillmentRevision: pickupRevision,
      ...confirmedPayment([1, 100000]) };
    await controller.recordManualPayment(request, admin);
    f.estimate.order.status.name = 'Ready to pick up';
    expect(buildPaymentSchedule(f.estimate)?.next).toMatchObject({ sequence: 2, balance: '1000.00' });
    await expect(controller.recordManualPayment(request, admin)).rejects.toMatchObject({
      status: 409, response: { code: 'MANUAL_PAYMENT_CHANGED' },
    });
    expect(f.ledger.receipts).toHaveLength(1);
    expect(f.tx.payment.upsert).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('1000.00');
  });

  it('rejects an increased first installment and a changed breakdown with the same full balance', async () => {
    const f = fixture({ material: 2000, installation: 0, deposit: 0 });
    const controller = new PaymentsController(f.service);
    const full = { ...cash, type: PaymentType.INSTALLMENT, fulfillmentRevision: pickupRevision,
      payFullBalance: true, expectedBalance: 2000, ...confirmedPayment([1, 100000], [2, 100000]) };
    const partial = { ...cash, type: PaymentType.INSTALLMENT, fulfillmentRevision: pickupRevision,
      customAmount: 1500, expectedBalance: 2000, ...confirmedPayment([1, 100000], [2, 50000]) };
    expect((await getPaymentSchedule(f.tx, 1))?.fullBalance).toEqual({ amount: '2000.00', sequences: [1, 2] });
    f.tx.globalParameter.findUnique.mockImplementation(async ({ where }) => ({
      value: decimal(where.key === GlobalParameterKey.MATERIAL_ONLY_UPFRONT_THRESHOLD ? 2000 : 0.03),
    }));
    await expect(controller.recordManualPayment(selected, admin)).rejects.toMatchObject(changed(100000, 200000));
    for (const request of [full, partial]) {
      await expect(controller.recordManualPayment(request, admin)).rejects.toMatchObject({
        status: 409, response: { code: 'MANUAL_PAYMENT_CHANGED' },
      });
    }
    expect(f.tx.payment.upsert).not.toHaveBeenCalled();
    expect(f.ledger.receipts).toHaveLength(0);
    expect(f.tx.order.create).not.toHaveBeenCalled();
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
  });

  async function withOpenCheckout() {
    const f = fixture({ material: 2000, installation: 0, deposit: 0 });
    const controller = new PaymentsController(f.service);
    await controller.createCheckoutSession({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1,
      fulfillmentRevision: pickupRevision }, { user: f.actor } as any);
    const session = { id: 'cs_simulated', status: 'open', payment_status: 'unpaid' };
    jest.spyOn(f.stripe.checkout.sessions, 'retrieve').mockResolvedValue(session as any);
    const expire = jest.spyOn(f.stripe.checkout.sessions, 'expire').mockResolvedValue({ ...session, status: 'expired' } as any);
    return { ...f, controller, expire };
  }

  it('does not expire an open card checkout for a stale manual confirmation', async () => {
    const f = await withOpenCheckout();
    await expect(f.controller.recordManualPayment({ ...selected, ...confirmedPayment([1, 90000]) }, admin))
      .rejects.toMatchObject(changed(90000, 100000));
    expect(f.expire).not.toHaveBeenCalled();
    expect(f.estimate.payments).toMatchObject([{ status: 'PENDING', stripeSessionId: 'cs_simulated' }]);
    expect(f.ledger.receipts).toHaveLength(0);
    expect(f.tx.order.create).not.toHaveBeenCalled();
  });

  it('rechecks the principal when closing the checkout releases the frozen threshold', async () => {
    const f = await withOpenCheckout();
    f.tx.globalParameter.findUnique.mockImplementation(async ({ where }) => ({
      value: decimal(where.key === GlobalParameterKey.MATERIAL_ONLY_UPFRONT_THRESHOLD ? 2000 : 0.03),
    }));
    expect((await getPaymentSchedule(f.tx, 1))?.next?.balance).toBe('1000.00');
    await expect(f.controller.recordManualPayment(selected, admin)).rejects.toMatchObject(changed(100000, 200000));
    expect(f.ledger.receipts).toHaveLength(0);
    expect(f.tx.order.create).not.toHaveBeenCalled();
    expect(f.estimate.payments.some(p => p.status === 'PAID')).toBe(false);
  });

  it('checks the approved quote version as well as the balance on installations without a payment plan', async () => {
    const f = fixture({ installation: 500 });
    const controller = new PaymentsController(f.service);
    const job = f.estimate.installationJob;
    f.estimate.paymentPlanSnapshot = null;
    f.estimate.order = { id: 22, status: { name: 'Ready to pick up' }, deliveries: [], extraCharges: [] };
    f.estimate.payments[0].installationJobId = job.id;
    job.status = 'INSTALLATION_PAYMENT_PENDING';
    job.quotes[0].version = 2;
    f.tx.installationJob.findUnique = jest.fn(async () => job);
    const request = { ...cash, type: PaymentType.INSTALLATION };
    await expect(controller.recordManualPayment({ ...request, ...confirmedPayment([1, 25000]) }, admin))
      .rejects.toMatchObject({ status: 409, response: { code: 'MANUAL_PAYMENT_CHANGED' } });
    await expect(controller.recordManualPayment({ ...request, ...confirmedPayment([2, 30000]) }, admin))
      .rejects.toMatchObject(changed(30000, 25000));
    expect(f.ledger.receipts).toHaveLength(0);
    expect(job.status).toBe('INSTALLATION_PAYMENT_PENDING');
    await controller.recordManualPayment({ ...request, ...confirmedPayment([2, 25000]) }, admin);
    expect(f.ledger.receipts.map(r => r.baseAmount.toFixed(2))).toEqual(['250.00']);
    expect(job.status).toBe('INSTALLATION_PAID');
  });
});

const expiredEstimateError = {
  status: 409,
  response: {
    code: 'ESTIMATE_EXPIRED',
    message: 'This estimate has expired. Recalculate it before starting a new payment.',
  },
};
const fiveMinutesAgo = () => new Date(Date.now() - 5 * 60_000);

describe('Estimate deadline through the payment controller', () => {
  const admin = { user: { id: 1, role: { name: 'admin' } } } as any;
  const cash = { reference: 'FIRST-1', method: PaymentMethod.CASH, fundsVerified: true as const };

  describe.each(['private', 'public', 'manual'] as const)('%s first payment', entry => {
    it.each([
      [PaymentType.INSTALLMENT, 'Active'],
      [PaymentType.MATERIAL, 'Active'],
      [PaymentType.INSTALLATION_DEPOSIT, 'Active'],
      [PaymentType.INSTALLATION_DEPOSIT, 'Expired'],
    ] as const)('blocks %s on an expired estimate still marked %s', async (type, status) => {
      const deposit = type === PaymentType.INSTALLATION_DEPOSIT;
      const f = fixture({ mode: entry === 'public' ? 'INTERNAL' : 'EXTERNAL',
        material: 980, threshold: 1000, installation: deposit ? 2000 : 0, deposit: 0 });
      const controller = new PaymentsController(f.service);
      f.estimate.status.name = status;
      f.estimate.expiresAt = status === 'Expired' ? null : fiveMinutesAgo();
      if (type === PaymentType.MATERIAL) f.estimate.paymentPlanSnapshot = null;
      if (deposit) Object.assign(f.estimate.installationJob, {
        status: 'DEPOSIT_PAYMENT_PENDING', depositAmountSnapshot: decimal(250),
        installationAddressConfirmedAt: new Date(), quotes: [{ status: 'DRAFT', total: decimal(2000) }],
      });
      const dto = { type, sequence: 1, fulfillmentRevision: f.estimate.fulfillment?.revision,
        installationDepositTermsAccepted: deposit };
      const start = () => entry === 'public'
        ? controller.createPublicCheckoutSession(f.estimate.publicToken, dto)
        : entry === 'manual'
          ? controller.recordManualPayment({ ...dto, ...cash, estimateId: 1, ...confirmedPayment([1, deposit ? 25000 : 98000]) }, admin)
          : controller.createCheckoutSession({ ...dto, estimateId: 1 }, { user: f.actor } as any);
      await expect(start()).rejects.toMatchObject(expiredEstimateError);
      if (entry === 'public') {
        await expect(controller.getPublicPaymentContext(f.estimate.publicToken)).resolves.toMatchObject({
          enabled: true, status: 'expired', payment: null, expirationReason: 'estimate',
        });
      }
      expect(f.createSession).not.toHaveBeenCalled();
      expect(f.tx.payment.upsert).not.toHaveBeenCalled();
      expect(f.tx.installationJob.update).not.toHaveBeenCalled();
      expect(f.tx.estimate.update).not.toHaveBeenCalled();
      expect(f.ledger.receipts).toHaveLength(0);
      expect(f.estimate.order).toBeNull();
    });
  });

  it.each([false, true])('keeps an otherwise payable public estimate available (dated=%s)', async dated => {
    const f = fixture({ mode: 'INTERNAL', installation: 0, deposit: 0 });
    f.estimate.expiresAt = dated ? new Date(Date.now() + 60_000) : null;
    const controller = new PaymentsController(f.service);
    await controller.createPublicCheckoutSession(f.estimate.publicToken, {
      type: PaymentType.INSTALLMENT, sequence: 1, fulfillmentRevision: pickupRevision,
    });
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(f.estimate.payments[0].baseAmount.toFixed(2)).toBe('4000.00');
  });

  it('keeps an expired promotion distinct from the ordinary estimate deadline', async () => {
    const f = fixture({ mode: 'INTERNAL', installation: 0, deposit: 0 });
    f.estimate.expiresAt = f.estimate.promotionExpiresAt = fiveMinutesAgo();
    const context = await new PaymentsController(f.service).getPublicPaymentContext(f.estimate.publicToken);
    expect(context).toMatchObject({ status: 'expired', payment: null });
    expect(context).not.toMatchObject({ expirationReason: 'estimate' });
  });

  it('keeps a paid deposit credited to its active installation after the deadline', async () => {
    const f = fixture({ mode: 'INTERNAL' });
    f.estimate.payments[0].installationJobId = f.estimate.installationJob.id;
    f.estimate.expiresAt = fiveMinutesAgo();
    const controller = new PaymentsController(f.service);
    await controller.createPublicCheckoutSession(f.estimate.publicToken, { type: PaymentType.INSTALLMENT, sequence: 1 });
    expect(f.estimate.payments[1].baseAmount.toFixed(2)).toBe('4750.00');
  });

  it('allows the rest of a partial payment and the later order balance after the deadline', async () => {
    const f = fixture({ installation: 0, deposit: 0 });
    const controller = new PaymentsController(f.service);
    const dto = { ...cash, estimateId: 1, type: PaymentType.INSTALLMENT, fulfillmentRevision: pickupRevision };
    await controller.recordManualPayment({ ...dto, ...confirmedPayment([1, 100000]), expectedBalance: 8000, customAmount: 1000 }, admin);
    expect(f.estimate.order).toBeNull();
    f.estimate.expiresAt = fiveMinutesAgo();
    await controller.recordManualPayment({ ...dto, ...confirmedPayment([1, 300000]), sequence: 1, reference: 'FIRST-2' }, admin);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    f.estimate.order.status.name = 'Ready to pick up';
    await controller.recordManualPayment({ ...dto, ...confirmedPayment([2, 400000]), sequence: 2, reference: 'FINAL' }, admin);
    expect(f.ledger.receipts.map(row => row.baseAmount.toFixed(2))).toEqual(['1000.00', '3000.00', '4000.00']);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
  });
});

describe('Material-only threshold through payment collection', () => {
  it.each([false, true])('collects the full initial installment with an arbitrary threshold (public=%s)', async internal => {
    const f = fixture({ material: 240, installation: 0, deposit: 0, threshold: 275.50, mode: internal ? 'INTERNAL' : 'EXTERNAL' });
    if (internal) await f.service.createCheckoutSessionForPublicToken({
      token: 'customer-link', type: PaymentType.INSTALLMENT, sequence: 1, fulfillmentRevision: pickupRevision,
    });
    else await f.service.createCheckoutSessionForEstimate({
      estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1, user: f.actor, fulfillmentRevision: pickupRevision,
    });
    const payment = f.estimate.payments.find(p => p.type === 'INSTALLMENT');
    expect(payment.baseAmount.toFixed(2)).toBe('240.00');
    expect(payment.surchargeAmount.toFixed(2)).toBe('7.20');
    expect(payment.amount.toFixed(2)).toBe('247.20');
    expect(payment.processingCostSnapshot).toMatchObject({
      components: { material: '247.20', installation: '0.00' },
      materialSurcharge: '7.20',
    });
    expect(payment.processingCostSnapshot).not.toHaveProperty('allocationPending');
    expect(f.estimate.paymentPlanSnapshot.locked.rows).toHaveLength(1);
    expect(f.estimate.order).toBeNull();
  });

  it('keeps a partial upfront payment credited and requires the rest before creating the order', async () => {
    const f = fixture({ material: 240, installation: 0, deposit: 0, threshold: 275.50 });
    const pay = (customAmount: number, expectedBalance: number) => f.service.recordManualPayment({
      estimateId: 1, type: PaymentType.INSTALLMENT, reference: 'upfront-partial',
      ...confirmedPayment([1, customAmount * 100]),
      fulfillmentRevision: pickupRevision,
      customAmount, expectedBalance, method: PaymentMethod.CASH,
      fundsVerified: true, actor: { id: 1, role: { name: 'admin' } },
    });
    await pay(120, 240);
    expect(f.estimate.order).toBeNull();
    expect(f.notifications.createAndSendToRoles.mock.calls.map(([, notice]) => notice.dedupeKey))
      .not.toContain('order:22:created:admin');
    expect(buildPaymentSchedule(f.estimate)?.rows).toMatchObject([
      { milestone: 'ORDER', amount: '240.00', paid: '120.00', balance: '120.00' },
    ]);
    const firstReceipt = JSON.stringify(f.ledger.receipts[0]);
    await pay(120, 120);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ total: '240.00', paid: '240.00', balance: '0.00', canRelease: true });
    expect(f.ledger.receipts).toHaveLength(2);
    expect(JSON.stringify(f.ledger.receipts[0])).toBe(firstReceipt);
    expect(f.estimate.payments).toHaveLength(1);
  });
});

describe('Installment payment workflow', () => {
  it('blocks pickup at the API until the material release installment has been paid', async () => {
    const f = fixture({ deposit: 0, installation: 0 });
    await f.manual(1);
    f.estimate.order.status.name = 'Ready to pick up';
    f.estimate.order.fulfillmentMethod = 'CUSTOMER_PICKUP';
    f.tx.order.update = jest.fn(async () => ({
      status: { name: 'Picked up' },
    }));
    const deliveries = new DeliveriesService(
      f.tx,
      {} as never,
      {} as never,
      { createAndSend: jest.fn() } as never,
      { log: jest.fn() } as never,
      {} as never,
    );
    const admin: any = { id: 1, role: { name: 'admin' } };
    await expect(deliveries.completePickup(22, admin)).rejects.toThrow(
      'release',
    );
    expect(f.tx.order.update).not.toHaveBeenCalled();
    await f.manual(2);
    await deliveries.completePickup(22, admin);
    expect(f.tx.order.update).toHaveBeenCalledTimes(1);
  });

  it('requires the release installment even when the separate delivery charge was paid', async () => {
    const f = fixture({ deposit: 0, installation: 0 });
    await f.manual(1);
    f.estimate.order.status.name = 'Ready to pick up';
    f.estimate.payments.push({ id: 98, type: 'DELIVERY', sequence: 1, deliveryId: 5, status: 'PAID', baseAmount: decimal(100) });
    const delivery: any = {
      id: 5,
      sequence: 1,
      order: f.estimate.order,
      orderId: 22,
      type: 'STANDARD',
      status: 'READY_TO_SCHEDULE',
      updatedAt: new Date(),
      payment: { status: 'PAID' },
    };
    f.tx.orderDelivery = {
      findUnique: jest.fn(async () => ({ ...delivery })),
      updateMany: jest.fn(async ({ data }) => {
        Object.assign(delivery, data);
        return { count: 1 };
      }),
    };
    const deliveries = new DeliveriesService(
      f.tx,
      {} as never,
      {} as never,
      { createAndSend: jest.fn() } as never,
      { log: jest.fn() } as never,
      {} as never,
    );
    const admin: any = { id: 1, role: { name: 'admin' } };
    const when = {
      scheduledFor: new Date(Date.now() + 86400000).toISOString(),
    };
    await expect(deliveries.scheduleDelivery(5, when, admin)).rejects.toThrow(
      'release',
    );
    expect(f.tx.orderDelivery.updateMany).not.toHaveBeenCalled();
    await f.manual(2);
    await deliveries.scheduleDelivery(5, when, admin);
    expect(f.tx.orderDelivery.updateMany).toHaveBeenCalledTimes(1);
    expect(delivery.status).toBe('SCHEDULED');
  });
  it.each([RegisterUserDto, UpdateProfileDto])(
    'prevents assigning a payment plan through public registration or self-service profile',
    async (metatype) => {
      const pipe = new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      });
      await expect(
        pipe.transform({ paymentPlanId: 3 }, { type: 'body', metatype }),
      ).rejects.toMatchObject({
        response: {
          message: expect.arrayContaining([
            'property paymentPlanId should not exist',
          ]),
        },
      });
    },
  );

  it('adds an approved price change inside the existing agreement transaction', async () => {
    const f = fixture();
    await f.manual(1);
    f.tx.estimateAgreement = { findMany: jest.fn(async () => []) };
    f.tx.$queryRaw.mockImplementation(async () => [
      { id: 1, paymentPlanSnapshot: f.estimate.paymentPlanSnapshot },
    ]);
    await withAgreementTransaction(f.tx, 1, async () => {
      f.estimate.installationJob.quotes[0].total = decimal(2300);
    });
    expect(f.estimate.paymentPlanSnapshot.adjustments.map(row => [row.milestone, row.amount])).toEqual([
      ['ORDER', '150.00'], ['RELEASE', '120.00'], ['COMPLETE', '30.00'],
    ]);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('5300.00');
  });
  it('creates one order after administrative review, collects 90% before work, then closes the final balance', async () => {
    const f = fixture();
    await f.manual(1);
    expect(f.estimate.order).toBeNull();
    expect(f.estimate.status.name).toBe("Pending order review");
    await f.approve();
    await f.approve();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.estimate.payments[1].baseAmount.toFixed(2)).toBe('4750.00');
    expect(f.estimate.order.price.toFixed(2)).toBe('8000.00');
    expect(f.estimate.installationJob.status).toBe('MATERIAL_PAID');
    f.estimate.order.status.name = 'Ready to pick up';
    await refreshScheduledInstallation(f.tx, 1);
    expect(f.estimate.installationJob.status).toBe(
      'INSTALLATION_PAYMENT_PENDING',
    );
    await f.manual(2);
    expect(f.estimate.installationJob.status).toBe('INSTALLATION_PAID');
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('1000.00');
    await expect(f.manual(3)).rejects.toThrow('not available');
    f.estimate.order.status.name = 'Installed';
    f.estimate.installationJob.status = 'COMPLETED';
    await f.manual(3);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
    expect(f.estimate.installationJob.status).toBe('COMPLETED');
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it('uses the same installment principal for card checkout and adds its card fee separately', async () => {
    const f = fixture();
    await f.service.createCheckoutSessionForEstimate({
      estimateId: 1,
      type: PaymentType.INSTALLMENT,
      sequence: 1,
      user: f.actor,
    });
    const p = f.estimate.payments[1];
    expect(p.baseAmount.toFixed(2)).toBe('4750.00');
    expect(p.amount.toFixed(2)).toBe('4892.50');
    expect(f.tx.order.create).not.toHaveBeenCalled();
    const session: any = {
      id: 'cs_simulated',
      payment_status: 'paid', payment_intent: 'pi_cs_simulated',
      amount_total: 489250,
      currency: 'usd',
    };
    await (f.service as any).processPaidCheckoutSession(f.tx, session);
    await (f.service as any).processPaidCheckoutSession(f.tx, session);
    expect(f.tx.order.create).not.toHaveBeenCalled();
    expect(f.estimate.status.name).toBe("Pending order review");
    await f.approve();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)?.paid).toBe('5000.00');
    const lock = f.tx.$queryRaw.mock.invocationCallOrder[0];
    const read = f.tx.estimate.findUnique.mock.invocationCallOrder[0];
    expect(lock).toBeLessThan(read);
  });

  it('requires client material acceptance for the first installment but not later ones', async () => {
    const f = fixture({
      role: 'client',
      mode: '',
      deposit: 0,
      installation: 0,
    });
    await expect(
      f.service.createCheckoutSessionForEstimate({
        estimateId: 1,
        type: PaymentType.INSTALLMENT,
        user: f.actor,
      }),
    ).rejects.toThrow('Review and accept');
    expect(f.createSession).not.toHaveBeenCalled();
    await f.service.createCheckoutSessionForEstimate({
      estimateId: 1,
      type: PaymentType.INSTALLMENT,
      user: f.actor,
      materialAccepted: true,
      fulfillmentRevision: pickupRevision,
    });
    expect(f.estimate.payments[0].materialAcceptedAt).toBeInstanceOf(Date);
    expect(f.estimate.payments[0].materialAcceptanceText).toContain(
      'products, dimensions',
    );
    await (f.service as any).processPaidCheckoutSession(f.tx, {
      id: 'cs_simulated',
      payment_status: 'paid', payment_intent: 'pi_cs_simulated',
      amount_total: 412000,
      currency: 'usd',
    });
    f.estimate.order.status.name = 'Ready to pick up';
    await f.service.createCheckoutSessionForEstimate({
      estimateId: 1,
      type: PaymentType.INSTALLMENT,
      sequence: 2,
      user: f.actor,
    });
    expect(f.estimate.payments[1].materialAcceptedAt).toBeUndefined();
    expect(f.createSession).toHaveBeenCalledTimes(2);
  });

  it('enforces owners, internal dealer payment channels, and manual payment permissions', async () => {
    const f = fixture();
    await expect(
      f.workflow.getPaymentContext(
        1,
        PaymentType.INSTALLMENT,
        1,
        undefined,
        { id: 99, role: { name: 'dealer' } },
        f.tx,
      ),
    ).rejects.toThrow('not found');
    await expect(f.manual(1, false)).rejects.toThrow('Only administrators');
    const internal = fixture({ mode: 'INTERNAL' });
    await expect(
      internal.service.createCheckoutSessionForEstimate({
        estimateId: 1,
        type: PaymentType.INSTALLMENT,
        user: internal.actor,
      }),
    ).rejects.toThrow('final customer');
    await internal.manual(1, false);
    expect(internal.estimate.payments[1].payerType).toBe('CUSTOMER');
    await expect(
      f.service.getPublicPaymentContext('external-token'),
    ).resolves.toEqual({
      enabled: false,
      payment: null,
      status: 'not_applicable',
    });
  });

  it('requires complete customer data at payment and rejects legacy whole-material checkout for a new plan', async () => {
    const f = fixture();
    f.estimate.customerStreet = null;
    await expect(f.manual(1)).rejects.toThrow('customer');
    await expect(
      f.workflow.getPaymentContext(
        1,
        PaymentType.MATERIAL,
        1,
        undefined,
        f.actor,
        f.tx,
      ),
    ).rejects.toThrow('payment schedule');
  });

  it('submits for review with a zero installment when the deposit covers it and carries the remainder', async () => {
    const f = fixture({ material: 300, installation: 100 });
    await f.manual(1);
    expect(f.estimate.payments[1].baseAmount.toFixed(2)).toBe('0.00');
    expect(f.estimate.order).toBeNull();
    await f.approve();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)?.rows[1].balance).toBe('110.00');
  });

  it('does not overwrite a refunded installment or resurrect it on a duplicate Stripe event', async () => {
    const f = fixture();
    f.estimate.payments.push({
      id: 42,
      idEst: 1,
      type: 'INSTALLMENT',
      sequence: 1,
      status: 'REFUNDED',
      baseAmount: decimal(4750),
      amount: decimal(4750),
      stripeSessionId: 'cs_refunded', currency: 'usd', surchargeAmount: decimal(0),
    });
    await expect(
      f.service.createCheckoutSessionForEstimate({
        estimateId: 1,
        type: PaymentType.INSTALLMENT,
        sequence: 1,
        user: f.actor,
      }),
    ).rejects.toThrow('reconciliation');
    f.refunds.mockResolvedValue({ data: [{ id: 're_old', charge: 'ch_pi_cs_refunded', amount: 475000, currency: 'usd', status: 'succeeded', created: 1700000100 }], has_more: false } as any);
    await (f.service as any).processPaidCheckoutSession(f.tx, {
      id: 'cs_refunded',
      payment_status: 'paid', payment_intent: 'pi_cs_refunded',
      amount_total: 475000,
      currency: 'usd',
    });
    expect(f.estimate.payments.find(p => p.id === 42)).toMatchObject({ status: 'REFUNDED', refundReviewPending: true });
    expect(f.tx.order.create).not.toHaveBeenCalled();
  });

  it('combines two initial bases so an order cannot be placed paying only one of them', () => {
    const definition: PlanDefinition = {
      ...plan,
      withInstallation: [
        { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
        { milestone: 'ORDER', basis: 'INSTALLATION', percent: 50 },
        { milestone: 'COMPLETE', basis: 'INSTALLATION', percent: 50 },
      ],
    };
    const rows = planRows(
      { version: 1, planId: 1, name: 'Combined', definition },
      {
        material: '8000.00',
        installation: '2000.00',
        permit: '0.00',
        city: '0.00',
      },
      true,
    );
    expect(rows.map((r) => r.amount)).toEqual([
      '5000.00',
      '4000.00',
      '1000.00',
    ]);
    expect(rows[0].sequence).toBe(1);
  });

  it.each(['Installed', 'Installation in progress', 'Ready to pick up'])(
    'restores operational state after an approved price adjustment (%s)',
    async (status) => {
      const f = fixture({ deposit: 0 });
      await f.manual(1);
      await f.approve();
      f.estimate.order.status.name = status;
      f.estimate.payments.push({
        type: 'INSTALLMENT',
        sequence: 2,
        status: 'PAID',
        baseAmount: '4000.00',
      });
      f.estimate.installationJob.status = 'INSTALLATION_PAYMENT_PENDING';
      f.estimate.installationJob.appointments = [{ status: 'ACCEPTED' }];
      await refreshScheduledInstallation(f.tx, 1);
      expect(f.estimate.installationJob.status).toBe(
        status === 'Installed'
          ? 'COMPLETED'
          : status === 'Installation in progress'
            ? 'IN_PROGRESS'
            : 'SCHEDULED',
      );
    },
  );
});


describe('Release payment notifications through the payment controller', () => {
  it.each(['manual', 'stripe', 'repair'] as const)('combines the changed status and the unpaid installation installment after %s confirmation', async method => {
    const f = fixture({ role: 'client', deposit: 0 });
    Object.assign(f.estimate.user, { street: '123 Example Street', city: 'Miami', state: 'FL', postalCode: '33101' });
    f.estimate.paymentPlanSnapshot.definition = {
      ...plan, withInstallation: [
        { milestone: 'ORDER', basis: 'PROJECT', percent: 50 },
        { milestone: 'RELEASE', basis: 'PROJECT', percent: 30 },
        { milestone: 'INSTALL', basis: 'PROJECT', percent: 20 },
      ],
    };
    await f.manual(1);
    await f.approve();
    const order = f.estimate.order;
    Object.assign(order, {
      status: { name: 'Awaiting release' },
      estimate: { idUser: 7, installationJob: f.estimate.installationJob },
      deliveries: [], extraCharges: [],
    });
    f.tx.orderStatus.findUnique.mockResolvedValue({ id: 4, name: 'Preparing for pickup' });
    f.tx.order.update = jest.fn(async ({ data }) => Object.assign(order, data, { status: { id: 4, name: 'Preparing for pickup' } }));
    f.tx.eventLog.findMany = jest.fn(async () => []);
    f.tx.eventLog.createMany = jest.fn(async () => ({ count: 1 }));
    f.notifications.createAndSend.mockClear();
    f.notifications.createAndSendToRoles.mockClear();
    const controller = new PaymentsController(f.service);
    const request = { estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 2 };
    if (method === 'manual') {
      await controller.recordManualPayment({ ...request, ...confirmedPayment([2, 300000]), method: PaymentMethod.CASH,
        fundsVerified: true, reference: 'release-2' }, { user: { id: 1, role: { name: 'admin' } } } as any);
    } else {
      await controller.createCheckoutSession(request, { user: f.actor } as any);
      const payment = f.estimate.payments.find(p => p.stripeSessionId === 'cs_simulated');
      // The original capture is recorded. Only the automatic status change was missed.
      if (method === 'repair') Object.assign(payment, { status: 'PAID', paidAt: new Date() });
      const session = { id: payment.stripeSessionId, status: 'complete', payment_status: 'paid',
        amount_total: Math.round(Number(payment.amount) * 100), currency: 'usd', payment_intent: 'pi_cs_simulated',
        customer_details: { email: 'receipt-only@example.test' } };
      jest.spyOn(f.stripe.webhooks, 'constructEvent').mockReturnValue({ type: 'checkout.session.completed', data: { object: session } } as any);
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      for (let delivery = 0; delivery < 2; delivery++) {
        await controller.webhook({ rawBody: Buffer.from('{}') } as any, 'fixture-signature', res as any);
      }
      expect(res.status).toHaveBeenCalledWith(200);
    }
    expect(order.status.name).toBe('Preparing for pickup');
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    const [[notice]] = f.notifications.createAndSend.mock.calls;
    expect(notice.recipientId).toBe(7);
    expect(notice.message).toContain('The status of your order #ORD-1022 has changed to "Preparing for pickup".');
    expect(notice.message).toMatch(/install/i);
    expect(notice.message).toContain('$2,000.00');
    expect(notice.message).toMatch(/pay/i);
    expect(notice.actionUrl).toMatch(/^\/orders\/22/);
    expect(f.tx.eventLog.createMany).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(method === 'repair' ? 0 : 1);
    if (method !== 'repair') expect(f.notifications.createAndSendToRoles.mock.calls[0][1].message).toMatch(/confirmed/);
  });
});

describe('Canceled installation after a paid remeasurement deposit', () => {
  const admin = { id: 1, role: { name: 'admin' } } as const;
  const split: PlanDefinition = {
    ...plan,
    withInstallation: [...plan.withoutInstallation, { milestone: 'INSTALL', basis: 'INSTALLATION', percent: 100 }],
  };

  async function paidDeposit(definition = split, material = 1000, method: PaymentMethod = PaymentMethod.CASH, threshold = 0) {
    const f = fixture({ material, installation: 500, deposit: 250, mode: 'INTERNAL', threshold });
    const { estimate, tx } = f;
    const job = estimate.installationJob;
    estimate.paymentPlanSnapshot.definition = definition;
    estimate.fulfillment = { choice: 'INSTALLATION', revision: '087f3ff8-282f-4f94-ba19-c6b0d680aa50' };
    Object.assign(job, { measurements: [], revisions: [], depositTermsSnapshot: SCHEDULE_DEPOSIT_TERMS,
      depositAmountSnapshot: decimal(250), depositTermsAcceptedAt: new Date(0) });
    Object.assign(job.quotes[0], { id: 7, version: 1, lines: [] });
    const deposit = estimate.payments[0];
    Object.assign(deposit, { installationJobId: job.id, paidAt: new Date(0), surchargeAmount: decimal(0),
      paymentMethod: method, currency: 'usd' });
    if (method === PaymentMethod.CARD) {
      Object.assign(deposit, { stripeSessionId: 'cs_deposit', stripePaymentIntentId: 'pi_cs_deposit',
        amount: decimal(257.50), surchargeAmount: decimal(7.50) });
      const intent = await f.stripe.paymentIntents.retrieve(deposit.stripePaymentIntentId);
      await recordStripeReceipt(tx, deposit, intent.latest_charge as Stripe.Charge, deposit.stripeSessionId);
      await refreshPaymentAccounting(tx, deposit.id);
    } else {
      await recordManualReceipt(tx, deposit, 'manual:deposit');
    }
    tx.$queryRaw.mockImplementation(async () => [{ id: estimate.id, paymentPlanSnapshot: estimate.paymentPlanSnapshot }]);
    tx.estimateAgreement.findMany = jest.fn().mockResolvedValue([]);
    tx.installationAppointment = { updateMany: jest.fn().mockResolvedValue({ count: 0 }) };
    tx.installationQuote = { updateMany: jest.fn().mockResolvedValue({ count: 0 }) };
    tx.estimateRevision = { updateMany: jest.fn().mockResolvedValue({ count: 0 }) };
    tx.installationJob.findUnique = jest.fn(async () => ({
      ...job, estimate, payments: estimate.payments.filter(p => p.installationJobId === job.id)
        .map(p => ({ ...p, receipts: f.ledger.receipts.filter(receipt => receipt.paymentId === p.id) })),
    }));
    Object.assign(f.workflow, { logs: { log: jest.fn() }, notifications: f.notifications });
    const cancel = () => f.workflow.cancelInstallation(job.id, { reason: 'Materials only' }, admin);
    return { ...f, cancel };
  }

  it.each([
    { name: 'split', definition: split, opened: false, initial: '500.00' },
    { name: 'split', definition: split, opened: true, initial: '500.00' },
    { name: 'upfront', definition: defaultPlan, opened: true, initial: '1000.00' },
    { name: 'project', definition: plan, opened: true, initial: '500.00' },
  ])('keeps the deposit separate from the $name plan (checkout opened: $opened)', async ({ definition, opened, initial }) => {
    const f = await paidDeposit(definition);
    const controller = new PaymentsController(f.service);
    if (opened) {
      const request = { type: PaymentType.INSTALLMENT, sequence: 1 };
      jest.spyOn(f.stripe.checkout.sessions, 'retrieve').mockResolvedValue({ status: 'open', payment_status: 'unpaid' } as any);
      jest.spyOn(f.stripe.checkout.sessions, 'expire').mockResolvedValue({ status: 'expired' } as any);
      await controller.createPublicCheckoutSession('customer-link', request);
      await expect(f.cancel()).rejects.toThrow('checkout');
      await controller.cancelPublicCheckoutSession('customer-link', request);
    }
    const receipt = JSON.stringify(f.ledger.receipts[0]);
    await f.cancel();
    expect(f.estimate.installationJob).toMatchObject({ status: 'CANCELED', depositTermsSnapshot: SCHEDULE_DEPOSIT_TERMS });
    const context = await controller.getPublicPaymentContext('customer-link');
    expect(context).toMatchObject({
      payment: { type: 'INSTALLMENT', baseAmount: initial },
      schedule: { total: '1000.00', paid: '0.00', balance: '1000.00', creditBalance: '0.00' },
      fullBalance: { amount: '1000.00' },
    });
    expect(context.schedule?.rows.some(row => ['INSTALL', 'COMPLETE'].includes(row.milestone) && Number(row.balance) > 0)).toBe(false);
    await f.manual(1);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({
      paid: initial, balance: initial === '500.00' ? '500.00' : '0.00', canRelease: initial === '1000.00',
    });
    expect(JSON.stringify(f.ledger.receipts[0])).toBe(receipt);
    expect(f.ledger.refunds).toHaveLength(0);
  });

  it.each([
    { material: 800, initial: '800.00', remaining: '0.00' },
    { material: 1000, initial: '1000.00', remaining: '0.00' },
    { material: 1000.01, initial: '500.01', remaining: '500.00' },
  ])('applies the current material-only threshold to $material after canceling a deposit-only installation', async ({ material, initial, remaining }) => {
    const f = await paidDeposit(split, material, PaymentMethod.CASH, 1000);
    const controller = new PaymentsController(f.service);
    await f.cancel();
    const total = material.toFixed(2);
    const context = await controller.getPublicPaymentContext('customer-link');
    expect(context).toMatchObject({
      payment: { type: 'INSTALLMENT', baseAmount: initial }, fullBalance: { amount: total },
      schedule: { total, paid: '0.00', balance: total, depositPaid: '0.00', next: { milestone: 'ORDER', balance: initial } },
    });
    expect(f.estimate.order).toBeNull();
    await f.manual(context.payment!.sequence);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({
      total, paid: initial, balance: remaining, canRelease: remaining === '0.00',
    });
  });

  it('enforces the estimate deadline when only the retained remeasurement deposit was paid', async () => {
    const f = await paidDeposit();
    await f.cancel();
    f.estimate.expiresAt = fiveMinutesAgo();
    const controller = new PaymentsController(f.service);
    await expect(controller.getPublicPaymentContext(f.estimate.publicToken)).resolves.toMatchObject({
      status: 'expired', payment: null, expirationReason: 'estimate',
    });
    await expect(f.manual(1)).rejects.toMatchObject(expiredEstimateError);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '0.00', balance: '1000.00' });
    expect(f.ledger.receipts).toHaveLength(1);
    expect(f.ledger.refunds).toHaveLength(0);
    expect(f.estimate.order).toBeNull();
  });

  it('requires all remaining material after a partial payment below the threshold', async () => {
    const f = await paidDeposit(split, 800, PaymentMethod.CASH, 1000);
    await f.cancel();
    await f.service.recordManualPayment({
      estimateId: 1, type: PaymentType.INSTALLMENT, customAmount: 300, expectedBalance: 800,
      ...confirmedPayment([1, 30000]),
      method: PaymentMethod.CASH, fundsVerified: true, reference: 'partial-upfront', actor: admin,
    });
    expect(f.estimate.order).toBeNull();
    const controller = new PaymentsController(f.service);
    const context = await controller.getPublicPaymentContext('customer-link');
    expect(context).toMatchObject({
      payment: { baseAmount: '500.00' }, fullBalance: { amount: '500.00' },
      schedule: { total: '800.00', paid: '300.00', balance: '500.00', next: { milestone: 'ORDER', balance: '500.00' } },
    });
    await f.manual(context.payment!.sequence);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({
      total: '800.00', paid: '800.00', balance: '0.00', creditBalance: '0.00', canRelease: true,
    });
  });

  it('requires the entire material amount below the threshold if the first installment was confirmed for zero', async () => {
    const f = await paidDeposit(split, 400, PaymentMethod.CASH, 1000);
    await f.manual(1);
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(f.estimate.payments.find(p => p.type === 'INSTALLMENT').baseAmount.toFixed(2)).toBe('0.00');
    await f.cancel();
    await expect(f.approve()).rejects.toThrow('outstanding');
    const controller = new PaymentsController(f.service);
    const context = await controller.getPublicPaymentContext('customer-link');
    expect(context).toMatchObject({
      payment: { type: 'INSTALLMENT', baseAmount: '400.00' }, fullBalance: { amount: '400.00' },
      schedule: { total: '400.00', paid: '0.00', balance: '400.00', depositPaid: '0.00' },
    });
    await f.manual(context.payment!.sequence);
    expect(f.estimate.order).toBeNull();
    await f.approve();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({
      total: '400.00', paid: '400.00', balance: '0.00', creditBalance: '0.00', canRelease: true,
    });
  });

  it('keeps a partial material payment without carrying the deposit over to materials', async () => {
    const f = await paidDeposit();
    await f.service.recordManualPayment({
      estimateId: 1, type: PaymentType.INSTALLMENT, customAmount: 100, expectedBalance: 1250,
      ...confirmedPayment([1, 10000]),
      method: PaymentMethod.CASH, fundsVerified: true, reference: 'partial-material', actor: admin,
    });
    expect(f.estimate.order).toBeNull();
    const receipts = JSON.stringify(f.ledger.receipts);
    await f.cancel();
    const schedule = buildPaymentSchedule(f.estimate)!;
    expect(schedule).toMatchObject({
      paid: '100.00', total: '1000.00', balance: '900.00', next: { milestone: 'ORDER', balance: '400.00' },
    });
    expect(JSON.stringify(f.ledger.receipts)).toBe(receipts);
    await f.manual(schedule.next!.sequence);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '500.00', balance: '500.00', canRelease: false });
  });

  it('keeps only the real prepaid installments when the entire project was paid in advance', async () => {
    const f = await paidDeposit();
    await f.service.recordManualPayment({
      estimateId: 1, type: PaymentType.INSTALLMENT, payFullBalance: true, expectedBalance: 1250,
      ...confirmedPayment([1, 25000], [2, 50000], [3, 50000]),
      method: PaymentMethod.CHECK, fundsVerified: true, reference: 'prepaid-project', actor: admin,
    });
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '1500.00', balance: '0.00' });
    const receipts = JSON.stringify(f.ledger.receipts);
    await f.cancel();
    expect(f.estimate.order).toBeNull();
    const material = {
      total: '1000.00', paid: '1250.00', creditBalance: '250.00', depositPaid: '0.00',
      balance: '0.00', fullBalance: null, next: null,
    };
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ ...material, canRelease: false });
    await f.approve();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ ...material, canRelease: true });
    expect(JSON.stringify(f.ledger.receipts)).toBe(receipts);
    expect(f.ledger.refunds).toHaveLength(0);
  });

  it('does not bill a canceled deposit again or credit materials after reviewing a refund', async () => {
    const f = await paidDeposit(split, 1000, PaymentMethod.CARD);
    const controller = new PaymentsController(f.service);
    await f.cancel();
    const charge = (await f.stripe.paymentIntents.retrieve('pi_cs_deposit')).latest_charge as Stripe.Charge;
    const refund = { id: 're_deposit', charge: charge.id, amount: 10300, currency: 'usd',
      status: 'succeeded', created: 1700000100 } as Stripe.Refund;
    await reconcileChargeRefunds(f.tx, charge, [refund]);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ refundReviewPending: true, fullBalance: null });
    await f.service.reviewRefund(1, refund.id, {
      note: 'Reviewed remeasurement refund', allocations: [{ id: f.ledger.allocations[0].id, creditAmount: 0 }],
    }, admin);
    const context = await controller.getPublicPaymentContext('customer-link');
    expect(context).toMatchObject({
      payment: { type: 'INSTALLMENT', baseAmount: '500.00' }, fullBalance: { amount: '1000.00' },
      schedule: { total: '1000.00', balance: '1000.00', paid: '0.00', depositPaid: '0.00', refundReviewPending: false },
    });
    expect(context.payments?.some(item => item.type === PaymentType.INSTALLATION_DEPOSIT)).toBe(false);
    await expect(controller.createPublicCheckoutSession('customer-link', {
      type: PaymentType.INSTALLATION_DEPOSIT, sequence: 1, installationDepositTermsAccepted: true,
    })).rejects.toThrow(/not available|not due/);
    expect(f.createSession).not.toHaveBeenCalled();
    await f.manual(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '500.00', balance: '500.00' });
    expect(f.ledger.refunds).toHaveLength(1);
  });

  it('collects a real installment after the deposit covered a zero-dollar public checkout', async () => {
    const f = await paidDeposit(split, 400);
    const controller = new PaymentsController(f.service);
    const items = [{ type: PaymentType.INSTALLMENT, sequence: 1 }];
    await controller.createPublicCheckoutSession('customer-link', { items, expectedBalance: 0 });
    const event = jest.spyOn(f.stripe.webhooks, 'constructEvent');
    const confirm = async (id: string, amount: number, intent: string | null) => {
      event.mockReturnValueOnce({ type: 'checkout.session.completed', data: { object: {
        id, status: 'complete', payment_status: intent ? 'paid' : 'no_payment_required',
        amount_total: amount, currency: 'usd', payment_intent: intent,
      } } } as Stripe.Event);
      await f.service.handleStripeWebhook(Buffer.from('simulated'), 'signed-test');
    };
    await confirm('cs_simulated', 0, null);
    expect(f.intent).not.toHaveBeenCalled();
    expect(f.estimate.status.name).toBe('Pending order review');
    await f.cancel();
    await expect(f.approve()).rejects.toThrow('outstanding');
    await expect(controller.getPublicPaymentContext('customer-link')).resolves.toMatchObject({
      payment: { baseAmount: '200.00' }, fullBalance: { amount: '400.00' },
      schedule: { total: '400.00', paid: '0.00', balance: '400.00' },
    });
    f.createSession.mockResolvedValueOnce({ id: 'cs_material', url: 'https://checkout.stripe.com/simulated' } as any);
    await controller.createPublicCheckoutSession('customer-link', { items, expectedBalance: 200 });
    await confirm('cs_material', 20600, 'pi_cs_material');
    expect(f.estimate.order).toBeNull();
    await f.approve();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '200.00', balance: '200.00', canRelease: false });
  });

  it('allows paid cancellation during order review and blocks it as soon as approval creates the order', async () => {
    const f = await paidDeposit();
    const jobId = f.estimate.installationJob.id;
    await f.manual(1);
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(f.estimate.order).toBeNull();
    await expect(f.workflow.findJobByEstimate(f.estimate.id, admin)).resolves.toMatchObject({
      canCancelPaidInstallation: true, paidInstallationCancellationBlock: null,
    });
    await f.approve();
    expect(f.estimate.order.status.name).toBe('Pending');
    await expect(f.workflow.findJob(jobId, admin)).resolves.toMatchObject({
      canCancelPaidInstallation: false, paidInstallationCancellationBlock: 'ORDER_WITH_PLAN',
    });
    const receipts = JSON.stringify(f.ledger.receipts);
    await expect(f.cancel()).rejects.toThrow('Installation cannot be canceled because it is part of the payment plan for an existing order.');
    expect(f.estimate.installationJob.status).toBe('MATERIAL_PAID');
    expect(JSON.stringify(f.ledger.receipts)).toBe(receipts);
    expect(f.ledger.refunds).toHaveLength(0);
  });

  it('requires the material shortfall before admin approval and the remaining installment before release', async () => {
    const f = await paidDeposit();
    await f.manual(1);
    expect(f.estimate.status.name).toBe('Pending order review');
    const receipts = JSON.stringify(f.ledger.receipts);
    await f.cancel();
    const schedule = buildPaymentSchedule(f.estimate)!;
    expect(schedule).toMatchObject({
      paid: '250.00', total: '1000.00', balance: '750.00', next: { milestone: 'ORDER', balance: '250.00' },
    });
    expect(JSON.stringify(f.ledger.receipts)).toBe(receipts);
    await expect(f.approve()).rejects.toThrow('outstanding');
    await f.manual(schedule.next!.sequence);
    expect(f.estimate.order).toBeNull();
    await f.approve();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    f.estimate.order.status.name = 'Ready to pick up';
    await expect(assertScheduleMilestone(f.tx, 1, 'RELEASE')).rejects.toThrow('release');
    const release = buildPaymentSchedule(f.estimate)!.next!;
    expect(release).toMatchObject({ milestone: 'RELEASE', balance: '500.00' });
    await f.manual(release.sequence);
    await expect(assertScheduleMilestone(f.tx, 1, 'RELEASE')).resolves.toMatchObject({
      paid: '1000.00', balance: '0.00', creditBalance: '0.00', canRelease: true,
    });
  });
});

describe('Order review and permit installments', () => {
  it.each([false, true])('requires admin review for all active installations (company permit: %s)', async (withPermit) => {
    const f = fixture({ material: 1313.10 });
    if (withPermit) {
      f.estimate.installationJob.permit = { status: 'PAYMENT_PENDING', permitFeeSnapshot: decimal(1500), cityFee: null };
      f.estimate.installationJob.status = 'PERMIT_PAYMENT_PENDING';
    }
    expect(buildPaymentSchedule(f.estimate)?.next?.balance).toBe(withPermit ? '2156.55' : '1406.55');
    if (withPermit) await expect(f.workflow.getPaymentContext(1, PaymentType.PERMIT, 1, undefined, f.actor, f.tx)).rejects.toThrow('payment schedule');
    await f.manual(1);
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(f.estimate.order).toBeNull();
    expect(f.tx.orderSequence.create).not.toHaveBeenCalled();
    expect(f.notifications.createAndSendToRoles.mock.calls.map(([, notice]) => notice.dedupeKey))
      .not.toContain('order:22:created:admin');
    expect(buildPaymentSchedule(f.estimate)?.next).toBeNull();
    await expect(f.manual(2)).rejects.toThrow('not available');
    for (const role of ['dealer', 'operator', 'client'] as const) {
      await expect(f.service.approveOrder(1, { id: 7, role: { name: role } })).rejects.toThrow('Only administrators');
    }
    await f.approve();
    await f.approve();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.tx.orderSequence.create).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles.mock.calls.filter(([, notice]) => notice.dedupeKey === 'order:22:created:admin'))
      .toEqual([[
        ['admin'],
        {
          message: 'Order #ORD-1022 has been created from Estimate #190999.',
          actionUrl: '/orders/22', actionLabel: 'Open order', dedupeKey: 'order:22:created:admin',
        },
        { db: f.tx },
      ]]);
    expect(f.notifications.createAndSend.mock.calls.filter(([notice]) => notice.dedupeKey === 'order:22:created:owner'))
      .toHaveLength(1);
    expect(f.estimate.status.name).toBe('Ordered');
    expect(f.estimate.installationJob.status).toBe('MATERIAL_PAID');
    expect(f.tx.eventLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ entityType: 'Order', userId: 1 }) }));
    if (withPermit) expect(f.estimate.installationJob.permit.status).toBe('PAYMENT_PENDING');
  });

  it('keeps material-only order creation automatic', async () => {
    const f = fixture({ deposit: 0, installation: 0 });
    await f.manual(1);
    expect(f.estimate.status.name).toBe('Ordered');
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.tx.estimateStatus.upsert).not.toHaveBeenCalled();
  });

  it('blocks approval before payment, with an unapproved revision, and after a refund', async () => {
    const f = fixture();
    await expect(f.approve()).rejects.toThrow('not pending order review');
    await f.manual(1);
    f.estimate.units = 0;
    await expect(f.approve()).rejects.toThrow('At least one material unit');
    f.estimate.units = 2;
    f.estimate.installationJob.quotes[0].status = 'CUSTOMER_APPROVAL_PENDING';
    await expect(f.approve()).rejects.toThrow('Approve the installation quote');
    f.estimate.installationJob.quotes[0].status = 'APPROVED';
    Object.assign(f.estimate.payments[1], { status: 'REFUNDED', netPaidBaseAmount: decimal(0), refundReviewPending: true, refundReviewBaseAmount: decimal(4750) });
    await expect(f.approve()).rejects.toThrow();
    expect(f.tx.order.create).not.toHaveBeenCalled();
  });

  it('includes a known City Fee in 50/40/10 before the first payment', async () => {
    const f = fixture({ material: 1313.10 });
    f.estimate.installationJob.permit = { status: 'APPROVED', permitFeeSnapshot: decimal(1500), cityFee: decimal(300) };
    const schedule = buildPaymentSchedule(f.estimate)!;
    expect(schedule.rows.map(row => row.amount)).toEqual(['2556.55', '2045.24', '511.31']);
    expect(schedule.next?.balance).toBe('2306.55');
    await f.manual(1);
    expect(f.estimate.paymentPlanSnapshot.adjustments).toBeUndefined();
    expect(f.estimate.order).toBeNull();
  });

  it.each([false, true])('adds a late City Fee at 100% without rewriting paid installments (order exists: %s)', async (created) => {
    const f = fixture({ material: 1313.10 });
    f.estimate.installationJob.permit = { status: 'PAYMENT_PENDING', permitFeeSnapshot: decimal(1500), cityFee: null };
    await f.manual(1);
    if (created) await f.approve();
    const lockedRows = structuredClone(f.estimate.paymentPlanSnapshot.locked.rows);
    expect(buildPaymentSchedule(f.estimate)?.provisional).toBe(true);
    f.estimate.installationJob.permit.cityFee = decimal(300);
    f.estimate.installationJob.permit.status = 'APPROVED';
    await synchronizeScheduleChanges(f.tx, 1);
    await synchronizeScheduleChanges(f.tx, 1);
    expect(f.estimate.paymentPlanSnapshot.locked.rows).toEqual(lockedRows);
    expect(f.estimate.paymentPlanSnapshot.adjustments).toHaveLength(1);
    const schedule = buildPaymentSchedule(f.estimate)!;
    expect(schedule.total).toBe('5113.10');
    expect(schedule.paid).toBe('2406.55');
    expect(schedule.provisional).toBe(false);
    expect(schedule.next).toMatchObject({ kind: 'CITY_FEE', amount: '300.00', balance: '300.00' });
    await expect(f.manual(101)).rejects.toThrow('acceptance');
    await expect(f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 101, user: f.actor })).rejects.toThrow('accept');
    expect(f.createSession).not.toHaveBeenCalled();
    await f.manual(101, true, true);
    expect(buildPaymentSchedule(f.estimate)?.paid).toBe('2706.55');
    expect(f.estimate.paymentPlanSnapshot.locked.rows).toEqual(lockedRows);
    expect(f.estimate.order === null).toBe(!created);
    expect(f.tx.eventLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ message: expect.stringContaining('City Fee adjustment #101: $300.00') }) }));
  });

  it('uses the first installment in the internal customer link even while the permit is pending', async () => {
    const f = fixture({ mode: 'INTERNAL', material: 1313.10 });
    f.estimate.installationJob.permit = { status: 'PAYMENT_PENDING', permitFeeSnapshot: decimal(1500), cityFee: null };
    f.estimate.installationJob.status = 'PERMIT_PAYMENT_PENDING';
    const context = await f.service.getPublicPaymentContext('customer-link');
    expect(context.payment).toMatchObject({ type: 'INSTALLMENT', sequence: 1, baseAmount: '2156.55' });
    await f.manual(1, false);
    const paid = await f.service.getPublicPaymentContext('customer-link');
    expect(paid).toMatchObject({ status: 'available', payment: { type: 'INSTALLMENT', sequence: 2 },
      schedule: { orderReviewPending: true, next: null, fullBalance: { amount: '2406.55', sequences: [2, 3] } } });
    expect(f.tx.order.create).not.toHaveBeenCalled();
  });
});

// Checkout real del servicio con persistencia y Stripe simulados: no realiza cobros externos.
describe('Selectable due installments', () => {
  async function readyFixture(internal = false) {
    const f = fixture({ material: 435.06, installation: 450, role: internal ? 'dealer' : 'client', mode: internal ? 'INTERNAL' : 'EXTERNAL' });
    Object.assign(f.estimate.user, { street: '123 Example Street', city: 'Miami', state: 'FL', postalCode: '33101' });
    f.estimate.installationJob.permit = { id: 6, status: 'SUBMITTED', permitFeeSnapshot: decimal(1500), cityFee: null };
    await f.manual(1);
    await f.approve();
    f.estimate.order.status.name = 'Ready to pick up';
    f.estimate.order.deliveries = [];
    f.estimate.order.extraCharges = [];
    f.estimate.installationJob.permit.status = 'APPROVED';
    f.estimate.installationJob.permit.cityFee = decimal(200);
    await synchronizeScheduleChanges(f.tx, 1);
    f.tx.globalParameter.findUnique.mockResolvedValue({ value: decimal(0) });
    const stripe = (f.service as any).stripe as Stripe;
    const sessions = new Map<string, any>();
    f.createSession.mockImplementation(async (params: any) => {
      const id = `cs_selection_${sessions.size + 1}`;
      const session = { id, url: `https://checkout.stripe.com/${id}`, status: 'open', payment_status: 'unpaid',
        amount_total: params.line_items.reduce((sum, line) => sum + line.price_data.unit_amount, 0), currency: 'usd',
        metadata: params.metadata, payment_intent: `pi_${id}`, ...params };
      sessions.set(id, session);
      return session;
    });
    const retrieve = jest.spyOn(stripe.checkout.sessions, 'retrieve').mockImplementation(async (id: string) => sessions.get(id));
    const expire = jest.spyOn(stripe.checkout.sessions, 'expire').mockImplementation(async (id: string) => {
      sessions.get(id).status = 'expired';
      return sessions.get(id);
    });
    const checkout = (sequences: number[], cityFeeAccepted?: boolean) => f.service.createCheckoutSessionForEstimate({
      estimateId: 1, type: PaymentType.INSTALLMENT, sequences, cityFeeAccepted, user: f.actor,
      ...(internal ? { publicToken: 'customer-link' } : {}),
    });
    const confirm = async (id: string) => {
      const session = sessions.get(id);
      session.status = 'complete'; session.payment_status = 'paid';
      return (f.service as any).processPaidCheckoutSession(f.tx, session);
    };
    return { ...f, stripe, sessions, checkout, confirm, retrieve, expire };
  }

  it('announces material release after the City Fee clears at the same order status', async () => {
    const f = await readyFixture();
    const status = f.estimate.order.status.name;
    expect(buildPaymentSchedule(f.estimate)?.next?.sequence).toBe(101);
    f.notifications.createAndSend.mockClear();
    const controller = new PaymentsController(f.service);
    await controller.createCheckoutSession({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 101, cityFeeAccepted: true }, { user: f.actor } as any);
    await f.confirm('cs_selection_1');
    await f.confirm('cs_selection_1');
    expect(f.estimate.order.status.name).toBe(status);
    expect(buildPaymentSchedule(f.estimate)?.next?.sequence).toBe(2);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    const [[notice]] = f.notifications.createAndSend.mock.calls;
    expect(notice.recipientId).toBe(7);
    expect(notice.message).toMatch(/Release/i);
    expect(notice.message).toContain('$954.02');
    expect(notice.message).not.toContain('changed to');
  });

  describe('H06/H09 — Independent delivery, extras and public selections', () => {
    async function mixedFixture() {
      const f = await readyFixture(true);
      const delivery = { id: 71, orderId: 22, sequence: 1, status: 'PAYMENT_DUE', total: decimal(150), type: 'STANDARD' };
      const delivery2 = { id: 72, orderId: 22, sequence: 2, status: 'PAYMENT_DUE', total: decimal(50), type: 'STANDARD' };
      const extra = { id: 81, orderId: 22, sequence: 1, status: 'PAYMENT_DUE', total: decimal(25) };
      f.estimate.order.deliveries = [delivery, delivery2];
      f.estimate.order.extraCharges = [extra];
      const store = (rows: any[]) => ({
        findFirst: jest.fn(async ({ where }) => rows.find(r => r.orderId === where.orderId && r.sequence === where.sequence) ?? null),
        findUnique: jest.fn(async ({ where }) => {
          const row = rows.find(r => r.id === where.id);
          return row ? { ...row, order: f.estimate.order, payment: f.estimate.payments.find(p => p.deliveryId === row.id || p.extraChargeId === row.id) } : null;
        }),
        update: jest.fn(async ({ where, data }) => Object.assign(rows.find(r => r.id === where.id), data, { updatedAt: new Date() })),
        updateMany: jest.fn(async ({ where, data }) => {
          const matches = rows.filter(row => row.id === where.id && row.status === where.status);
          matches.forEach(row => Object.assign(row, data));
          return { count: matches.length };
        }),
      });
      f.tx.orderDelivery = store([delivery, delivery2]);
      f.tx.orderExtraCharge = store([extra]);
      const select = (items: Array<{ type: PaymentType; sequence: number }>, expectedBalance: number, cityFeeAccepted?: boolean) =>
        f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', items, expectedBalance, cityFeeAccepted });
      return { ...f, delivery, delivery2, extra, select };
    }
    const release = { type: PaymentType.INSTALLMENT, sequence: 2 };
    const city = { type: PaymentType.INSTALLMENT, sequence: 101 };
    const delivery = { type: PaymentType.DELIVERY, sequence: 1 };
    const extra = { type: PaymentType.EXTRA, sequence: 1 };

    it('validates nested item types, sequences and forbids caller-provided charge amounts', async () => {
      const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
      const transform = (body: unknown) => pipe.transform(body, { type: 'body', metatype: CreatePublicCheckoutSessionDto });
      await expect(transform({ items: [delivery, extra], expectedBalance: 175 })).resolves.toMatchObject({ items: [delivery, extra] });
      for (const item of [{ type: 'OTHER', sequence: 1 }, { type: 'DELIVERY', sequence: -1 },
        { type: 'EXTRA', sequence: 1.1 }, { type: 'DELIVERY', sequence: 1, amount: 1 }, 'DELIVERY']) {
        await expect(transform({ items: [item], expectedBalance: 1 })).rejects.toThrow();
      }
    });

    it('lists every independent eligible charge and includes upcoming installments in full balance', async () => {
      const f = await mixedFixture();
      const context = await f.service.getPublicPaymentContext('customer-link');
      expect(context.payments).toEqual(expect.arrayContaining([
        expect.objectContaining({ ...release, baseAmount: '954.02', advanceOnly: false }),
        expect.objectContaining({ ...city, baseAmount: '200.00', requiresCityFeeAcceptance: true }),
        expect.objectContaining({ ...delivery, baseAmount: '150.00' }),
        expect.objectContaining({ type: 'DELIVERY', sequence: 2, baseAmount: '50.00' }),
        expect.objectContaining({ ...extra, baseAmount: '25.00' }),
        expect.objectContaining({ type: 'INSTALLMENT', sequence: 3, baseAmount: '238.51', advanceOnly: true }),
      ]));
      expect(context.fullBalance?.amount).toBe('1617.53');
      expect(context.fullBalance?.items).toHaveLength(6);
    });

    it('honors an explicit delivery request instead of charging the outstanding installment', async () => {
      const f = await mixedFixture();
      const controller = new PaymentsController(f.service);
      const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
      const dto = await pipe.transform(delivery, { type: 'body', metatype: CreatePublicCheckoutSessionDto });
      await controller.createPublicCheckoutSession('customer-link', dto);
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(15000);
      await f.confirm('cs_selection_1');
      expect(f.delivery.status).toBe('READY_TO_SCHEDULE');
      expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === 2)?.balance).toBe('954.02');
    });

    it.each([
      { items: [delivery], amount: 150 },
      { items: [extra], amount: 25 },
      { items: [delivery, extra], amount: 175 },
      { items: [release, delivery, extra], amount: 1129.02 },
      { items: [city, delivery, extra], amount: 375 },
    ])('pays the selected concepts only: $items', async ({ items, amount }) => {
      const f = await mixedFixture();
      await f.select(items, amount, items.some(item => item.sequence === 101));
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(Math.round(amount * 100));
      await f.confirm('cs_selection_1');
      const paid = f.estimate.payments.filter(p => p.stripeSessionId === 'cs_selection_1');
      expect(paid).toHaveLength(items.length);
      expect(paid.every(p => p.status === 'PAID')).toBe(true);
      expect(paid.map(p => ({ type: p.type, sequence: p.sequence }))).toEqual(expect.arrayContaining(items));
      expect(f.ledger.receipts.filter(r => r.stripeSessionId === 'cs_selection_1')).toHaveLength(items.length);
      expect(f.delivery2.status).toBe('PAYMENT_DUE');
      const count = f.ledger.receipts.length;
      await f.confirm('cs_selection_1');
      expect(f.ledger.receipts).toHaveLength(count);
    });

    it('pays the full balance including both deliveries, extras, City Fee and the final installment', async () => {
      const f = await mixedFixture();
      await expect(f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', payFullBalance: true, expectedBalance: 1617.53 })).rejects.toThrow('accept the City Fee');
      await f.service.createCheckoutSessionForPublicToken({ token: 'customer-total-link', payFullBalance: true, expectedBalance: 1617.53, cityFeeAccepted: true });
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(161753);
      await f.confirm('cs_selection_1');
      expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
      expect(f.delivery.status).toBe('READY_TO_SCHEDULE');
      expect(f.delivery2.status).toBe('READY_TO_SCHEDULE');
      expect(f.extra.status).toBe('PAID');
      expect(f.estimate.installationJob.completedAt).toBeUndefined();
      expect(await f.service.getPublicPaymentContext('customer-link')).toMatchObject({ status: 'complete', payment: null });
    });

    it('preserves legacy installation revisions when the previous sequence is paid', async () => {
      const f = await mixedFixture();
      f.estimate.paymentPlanSnapshot = null;
      f.estimate.payments.find(p => p.type === 'INSTALLATION_DEPOSIT').installationJobId = 3;
      f.estimate.installationJob.status = 'INSTALLATION_PAYMENT_PENDING';
      Object.assign(f.estimate.installationJob.quotes[0], { version: 2, total: decimal(500) });
      f.estimate.payments.push({ id: 95, idEst: 1, installationJobId: 3, type: 'INSTALLATION', sequence: 1,
        status: 'PAID', baseAmount: decimal(100), amount: decimal(100) });
      const context = await f.service.getPublicPaymentContext('customer-link');
      expect(context.payments).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'INSTALLATION', sequence: 2, baseAmount: '150.00' }),
      ]));
      await f.select([{ type: PaymentType.INSTALLATION, sequence: 2 }], 150);
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(15000);
    });

    it('still offers full balance when only independent charges remain', async () => {
      const f = await mixedFixture();
      await f.manual(2); await f.manual(101, true, true);
      f.estimate.order.status.name = 'Installed'; await f.manual(3);
      expect((await f.service.getPublicPaymentContext('customer-link')).fullBalance?.amount).toBe('225.00');
      await f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', payFullBalance: true, expectedBalance: 225 });
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(22500);
    });

    it('resumes the exact mixed selection and closes it before opening a different selection', async () => {
      const f = await mixedFixture();
      await f.select([delivery, extra], 175);
      await f.select([extra, delivery], 175);
      expect(f.createSession).toHaveBeenCalledTimes(1);
      const context = await f.service.getPublicPaymentContext('customer-link');
      expect(context.checkouts?.[0]).toMatchObject({ baseAmount: '175.00', items: [delivery, extra] });
      expect(context.installmentCheckouts).toHaveLength(0);
      await f.select([extra], 25);
      expect(f.sessions.get('cs_selection_1').status).toBe('expired');
      expect(f.sessions.get('cs_selection_2').amount_total).toBe(2500);
      expect(f.estimate.payments.find(p => p.type === 'DELIVERY').status).toBe('CANCELED');
      await f.confirm('cs_selection_2');
      expect(f.extra.status).toBe('PAID');
      expect(f.delivery.status).toBe('PAYMENT_DUE');
    });

    it('rejects changed amounts, duplicates and unknown items', async () => {
      const f = await mixedFixture();
      for (const [items, amount] of [
        [[delivery, delivery], 300], [[{ ...delivery, sequence: 999 }], 150],
        [[delivery], 149.99],
      ] as Array<[Array<{ type: PaymentType; sequence: number }>, number]>) {
        await expect(f.select(items, amount)).rejects.toThrow();
      }
      await expect(f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', items: [delivery], type: 'DELIVERY', expectedBalance: 150 })).rejects.toThrow('either');
      f.delivery.total = decimal(151);
      await expect(f.select([delivery], 150)).rejects.toThrow('balance changed');
      await expect(f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', payFullBalance: true, expectedBalance: 1617.53, cityFeeAccepted: true })).rejects.toThrow('balance changed');
      expect(f.createSession).not.toHaveBeenCalled();
    });

    it('allows one approved upcoming installment through an individual public selection', async () => {
      const f = await mixedFixture();
      await f.select([{ type: PaymentType.INSTALLMENT, sequence: 3 }], 238.51);
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(23851);
      expect(f.estimate.payments.filter(p => p.stripeSessionId === 'cs_selection_1').map(p => p.sequence)).toEqual([3]);
      await f.confirm('cs_selection_1');
      const schedule = buildPaymentSchedule(f.estimate)!;
      expect(schedule.rows.find(row => row.sequence === 3)?.status).toBe('PAID');
      expect(schedule.rows.find(row => row.sequence === 2)?.balance).toBe('954.02');
      expect(f.delivery.status).toBe('PAYMENT_DUE');
    });

    it('keeps unrelated charges available while one refund is under review', async () => {
      const f = await mixedFixture();
      await f.select([delivery], 150); await f.confirm('cs_selection_1');
      const payment = f.estimate.payments.find(p => p.type === 'DELIVERY');
      payment.refundReviewPending = true;
      const context = await f.service.getPublicPaymentContext('customer-link');
      expect(context.payments?.some(p => p.type === 'EXTRA')).toBe(true);
      expect(context.payments?.some(p => p.type === 'DELIVERY' && p.sequence === 1)).toBe(false);
      expect(context.fullBalance).toBeNull();
      await f.select([extra], 25);
      expect(f.sessions.get('cs_selection_2').amount_total).toBe(2500);
    });

    it('preserves per-item accounting and idempotency on a partial refund of mixed charges', async () => {
      const f = await mixedFixture();
      await f.select([release, delivery, extra], 1129.02); await f.confirm('cs_selection_1');
      const charge = (await f.stripe.paymentIntents.retrieve('pi_cs_selection_1')).latest_charge as any;
      const refund: any = { id: 're_mixed', charge: charge.id, amount: 10000, currency: 'usd', status: 'succeeded', created: 1700000100 };
      await reconcileChargeRefunds(f.tx, charge, [refund]);
      await reconcileChargeRefunds(f.tx, charge, [refund]);
      const allocations = f.ledger.allocations.filter(a => a.refundId === refund.id);
      expect(allocations).toHaveLength(3);
      expect(allocations.reduce((sum, a) => sum + Number(a.amount), 0)).toBeCloseTo(100, 2);
      const group = f.estimate.payments.filter(p => p.stripeSessionId === 'cs_selection_1');
      expect(group.every(p => p.refundReviewPending)).toBe(true);
      expect(buildPaymentSchedule(f.estimate)?.canRelease).toBe(false);
      await f.service.reviewRefund(1, refund.id, { note: 'Amounts remain due after refund', allocations: allocations.map(a => ({ id: a.id, creditAmount: 0 })) }, { id: 1, role: { name: 'admin' } });
      const payment = f.estimate.payments.find(p => p.type === 'DELIVERY');
      const balance = Number(payment.originalBaseAmount) - Number(payment.netPaidBaseAmount);
      expect((await f.service.getPublicPaymentContext('customer-link')).payments).toEqual(expect.arrayContaining([
        expect.objectContaining({ ...delivery, baseAmount: balance.toFixed(2) }),
      ]));
      await f.select([delivery], Number(balance.toFixed(2))); await f.confirm('cs_selection_2');
      expect(Number(payment.netPaidBaseAmount)).toBe(150);
      expect(f.delivery.status).toBe('READY_TO_SCHEDULE');
      expect(f.ledger.refunds).toHaveLength(1);
    });

    it('applies only the installment share of a reviewed mixed refund to the payment schedule', async () => {
      const f = await mixedFixture();
      await f.select([release, delivery, extra], 1129.02);
      await f.confirm('cs_selection_1');
      const charge = (await f.stripe.paymentIntents.retrieve('pi_cs_selection_1')).latest_charge as any;
      // Refund half of each receipt ($477.01, $75, $12.50) and approve a $10 reduction on each.
      const refund: any = { id: 're_mixed_credit', charge: charge.id, amount: 56451, currency: 'usd', status: 'succeeded', created: 1700000100 };
      await reconcileChargeRefunds(f.tx, charge, [refund]);
      await f.service.reviewRefund(1, refund.id, {
        note: 'Reduce each charge by ten dollars',
        allocations: f.ledger.allocations.map(a => ({ id: a.id, creditAmount: 10 })),
      }, { id: 1, role: { name: 'admin' } });
      await reconcileChargeRefunds(f.tx, charge, [refund]);

      const context = await f.service.getPublicPaymentContext('customer-link');
      expect(context.schedule).toMatchObject({
        refunded: '477.01', approvedRefundCredit: '10.00', total: '2575.06', paid: '1669.54',
        balance: '905.52', creditBalance: '0.00', fullBalance: { amount: '905.52' }, canRelease: false,
      });
      expect(context.payments).toEqual(expect.arrayContaining([
        expect.objectContaining({ ...release, baseAmount: '467.01' }),
        expect.objectContaining({ ...delivery, baseAmount: '65.00' }),
        expect.objectContaining({ ...extra, baseAmount: '2.50' }),
      ]));
      // The public checkout also includes the other $50 delivery.
      expect(context.fullBalance?.amount).toBe('1023.02');
    });

    it('permits pickup after release payment while the independent City Fee remains pending', async () => {
      const f = await mixedFixture();
      await f.select([release], 954.02); await f.confirm('cs_selection_1');
      f.estimate.order.fulfillmentMethod = 'CUSTOMER_PICKUP';
      f.tx.order.update = jest.fn(async ({ data }) => Object.assign(f.estimate.order, data));
      const deliveries = new DeliveriesService(f.tx, {} as never, {} as never,
        { createAndSend: jest.fn() } as never, { log: jest.fn() } as never, {} as never);
      await deliveries.completePickup(22, { id: 1, role: { name: 'admin' } });
      expect(f.tx.order.update).toHaveBeenCalled();
      expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === 101)?.balance).toBe('200.00');
    });

    it('uses the same release rule when scheduling a paid delivery', async () => {
      const f = await mixedFixture();
      await f.select([release, delivery], 1104.02); await f.confirm('cs_selection_1');
      const deliveries = new DeliveriesService(f.tx, {} as never, {} as never,
        { createAndSend: jest.fn() } as never, { log: jest.fn() } as never, {} as never);
      await deliveries.scheduleDelivery(71, { scheduledFor: new Date(Date.now() + 86400000).toISOString() }, { id: 1, role: { name: 'admin' } });
      expect(f.delivery.status).toBe('SCHEDULED');
      expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === 101)?.balance).toBe('200.00');
    });
  });

  describe('Voluntary full balance payments', () => {
    const fullCheckout = (f: Awaited<ReturnType<typeof readyFixture>>, expectedBalance = 1392.53, cityFeeAccepted = true) =>
      f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT,
        payFullBalance: true, expectedBalance, cityFeeAccepted, user: f.actor });

    it('pays due and future installments once without completing the installation or delivering materials', async () => {
      const f = await readyFixture();
      expect(buildPaymentSchedule(f.estimate)?.fullBalance).toEqual({ amount: '1392.53', sequences: [101, 2, 3] });
      await fullCheckout(f);
      const session = f.sessions.get('cs_selection_1');
      expect(session.amount_total).toBe(139253);
      expect(session.metadata.paymentScope).toBe('FULL_PROJECT_BALANCE');
      expect(session.line_items).toHaveLength(3);
      await f.confirm(session.id);
      const receipts = f.ledger.receipts.length;
      await f.confirm(session.id);
      expect(f.ledger.receipts).toHaveLength(receipts);
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({ balance: '0.00', paid: '2585.06', next: null,
        fullBalance: null, canInstall: true, canRelease: true });
      expect(buildPaymentSchedule(f.estimate)?.rows.every(row => row.status === 'PAID')).toBe(true);
      expect(f.estimate.order.status.name).toBe('Ready to pick up');
      expect(f.estimate.installationJob.status).toBe('INSTALLATION_PAID');
      expect(f.estimate.installationJob.completedAt).toBeUndefined();
      await expect(fullCheckout(f)).rejects.toThrow('not available');
      expect(f.createSession).toHaveBeenCalledTimes(1);
    });

    it('charges only the remaining $438.51 after material release was paid separately', async () => {
      const f = await readyFixture();
      await f.manual(2);
      await fullCheckout(f, 438.51);
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(43851);
      expect(f.estimate.payments.filter(p => p.stripeSessionId === 'cs_selection_1').map(p => p.sequence)).toEqual([3, 101]);
      await f.confirm('cs_selection_1');
      expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
    });

    it('supports a third approved charge in the full balance', async () => {
      const f = await readyFixture();
      f.estimate.installationJob.quotes[0].total = decimal(750);
      await synchronizeScheduleChanges(f.tx, 1);
      await fullCheckout(f, 1692.53);
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(169253);
      await f.confirm('cs_selection_1');
      expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
    });

    it('keeps City Fee acceptance and upcoming-only selection safeguards', async () => {
      const f = await readyFixture();
      await expect(fullCheckout(f, 1392.53, false)).rejects.toThrow('accept the City Fee');
      await expect(f.checkout([3])).rejects.toThrow('not available');
      expect(f.createSession).not.toHaveBeenCalled();
    });

    it.each([undefined, NaN, -1, 0, 1392.531, 1392.52])('rejects missing, invalid or stale reviewed amount %s', async amount => {
      const f = await readyFixture();
      await expect(f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT,
        payFullBalance: true, expectedBalance: amount, cityFeeAccepted: true, user: f.actor })).rejects.toThrow();
      expect(f.createSession).not.toHaveBeenCalled();
      expect(f.estimate.payments.filter(p => p.status === 'PENDING')).toHaveLength(0);
    });

    it('rejects mixing full balance with a partial selection or a different owner', async () => {
      const f = await readyFixture();
      for (const invalid of [{ sequence: 2 }, { sequences: [2] }, { type: PaymentType.EXTRA }, { user: { id: 99, role: { name: 'client' as const } } }]) {
        await expect(f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT,
          payFullBalance: true, expectedBalance: 1392.53, cityFeeAccepted: true, user: f.actor, ...invalid })).rejects.toThrow();
      }
      expect(f.createSession).not.toHaveBeenCalled();
    });

    it('resumes the same full checkout and safely replaces overlapping selections', async () => {
      const f = await readyFixture();
      await f.checkout([2]);
      const full = await fullCheckout(f);
      expect(f.expire).toHaveBeenCalledWith('cs_selection_1');
      expect(await fullCheckout(f)).toEqual(full);
      expect(f.createSession).toHaveBeenCalledTimes(2);
      await f.checkout([2]);
      expect(f.expire).toHaveBeenCalledWith('cs_selection_2');
      expect(f.sessions.get('cs_selection_3').amount_total).toBe(95402);
      expect(f.estimate.payments.filter(p => [3, 101].includes(p.sequence)).every(p => p.status === 'CANCELED')).toBe(true);
    });

    it('reconciles a completed overlapping payment before another full checkout can charge it', async () => {
      const f = await readyFixture();
      await f.checkout([2]);
      Object.assign(f.sessions.get('cs_selection_1'), { status: 'complete', payment_status: 'paid' });
      expect((await fullCheckout(f)).url).toContain('/orders/22');
      expect(f.createSession).toHaveBeenCalledTimes(1);
      expect(buildPaymentSchedule(f.estimate)?.fullBalance?.amount).toBe('438.51');
      await expect(fullCheckout(f)).rejects.toThrow('balance changed');
    });

    it('applies a single card surcharge with exact cent allocation', async () => {
      const f = await readyFixture();
      f.tx.globalParameter.findUnique.mockResolvedValue({ value: decimal(0.03) });
      await fullCheckout(f);
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(143431);
      expect(f.estimate.payments.filter(p => p.stripeSessionId === 'cs_selection_1')
        .reduce((sum, p) => sum.add(p.surchargeAmount), decimal(0)).toFixed(2)).toBe('41.78');
    });

    it('offers full balance through the customer link when only a future installment remains', async () => {
      const f = await readyFixture(true);
      f.estimate.publicTokenEnabled = true; f.estimate.publicToken = 'customer-link';
      await f.manual(2); await f.manual(101, true, true);
      expect(await f.service.getPublicPaymentContext('customer-link')).toMatchObject({ status: 'available',
        schedule: { next: null, fullBalance: { amount: '238.51', sequences: [3] } } });
      await f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', payFullBalance: true, expectedBalance: 238.51 });
      expect(f.sessions.get('cs_selection_1').amount_total).toBe(23851);
      await f.confirm('cs_selection_1');
      expect(await f.service.getPublicPaymentContext('customer-link')).toMatchObject({ status: 'complete', payment: null });
      expect(f.estimate.installationJob.completedAt).toBeUndefined();
    });
  });

  it.each([2, 101])('allows either due installment first (%s), keeping the other balance outstanding', async sequence => {
    const f = await readyFixture();
    await f.checkout([sequence], sequence === 101 ? true : undefined);
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(f.sessions.get('cs_selection_1').amount_total).toBe(sequence === 101 ? 20000 : 95402);
    await f.confirm('cs_selection_1');
    const schedule = buildPaymentSchedule(f.estimate)!;
    expect(schedule.rows.find(r => r.sequence === sequence)?.status).toBe('PAID');
    expect(schedule.rows.find(r => r.sequence === (sequence === 2 ? 101 : 2))?.status).toBe('DUE');
    expect(schedule.canRelease).toBe(sequence === 2);
    expect(schedule.canInstall).toBe(sequence === 2);
    expect(f.estimate.installationJob.status).toBe(sequence === 2 ? 'INSTALLATION_PAID' : 'INSTALLATION_PAYMENT_PENDING');
    expect(schedule.rows.find(r => r.sequence === 3)?.status).toBe('UPCOMING');
    await f.checkout([sequence === 2 ? 101 : 2], true);
    await f.confirm('cs_selection_2');
    expect(buildPaymentSchedule(f.estimate)?.canRelease).toBe(true);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('238.51');
  });

  it('charges $1,154.02 once, credits both concepts, and processes repeated confirmations without duplicating payments', async () => {
    const f = await readyFixture();
    await f.checkout([101, 2], true);
    const session = f.sessions.get('cs_selection_1');
    expect(session.amount_total).toBe(115402);
    expect(session.line_items).toHaveLength(2);
    const selected = f.estimate.payments.filter(p => p.stripeSessionId === session.id);
    expect(selected.map(p => p.sequence)).toEqual([2, 101]);
    expect(selected.map(p => p.baseAmount.toFixed(2))).toEqual(['954.02', '200.00']);
    await f.confirm(session.id);
    const receipts = f.ledger.receipts.length;
    await f.confirm(session.id);
    expect(f.ledger.receipts).toHaveLength(receipts);
    expect(selected.every(p => p.status === 'PAID' && p.stripePaymentIntentId === session.payment_intent)).toBe(true);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ total: '2585.06', paid: '2346.55', balance: '238.51', canRelease: true });
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
  });

  it.each([[102], [103], [102, 103], [2, 102], [101, 102], [2, 101, 102, 103]].map(sequences => ({ sequences })))('supports plan-based installation adjustments and any due combination: $sequences', async ({ sequences }) => {
    const f = await readyFixture();
    f.estimate.installationJob.quotes[0].total = decimal(750);
    await synchronizeScheduleChanges(f.tx, 1);
    expect(buildPaymentSchedule(f.estimate)?.rows.filter(r => r.status === 'DUE')).toHaveLength(4);
    const balances = { 2: 95402, 101: 20000, 102: 15000, 103: 12000 };
    await f.checkout(sequences, sequences.includes(101));
    expect(f.sessions.get('cs_selection_1').amount_total).toBe(sequences.reduce((sum, seq) => sum + balances[seq], 0));
    await f.confirm('cs_selection_1');
    for (const sequence of [2, 101, 102, 103]) {
      expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === sequence)?.status).toBe(sequences.includes(sequence) ? 'PAID' : 'DUE');
    }
    for (const sequence of [3, 104]) {
      expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === sequence)?.status).toBe('UPCOMING');
    }
  });

  it('requires City Fee acceptance only when that adjustment is selected', async () => {
    const f = await readyFixture();
    await expect(f.checkout([2, 101])).rejects.toThrow('accept the City Fee');
    await expect(f.checkout([101], false)).rejects.toThrow('accept the City Fee');
    expect(f.createSession).not.toHaveBeenCalled();
    await expect(f.checkout([2])).resolves.toHaveProperty('url');
  });

  it.each([[], [2, 2], [2, 3], [1], [999], [-1], [1.5]].map(sequences => ({ sequences })))('rejects invalid, paid or upcoming selection $sequences', async ({ sequences }) => {
    const f = await readyFixture();
    await expect(f.checkout(sequences, true)).rejects.toThrow();
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it('rejects a refunded installment and conflicting selection formats', async () => {
    const f = await readyFixture();
    f.estimate.payments.push({ id: 88, idEst: 1, type: 'INSTALLMENT', sequence: 2, status: 'REFUNDED', baseAmount: decimal(954.02) });
    await expect(f.checkout([2])).rejects.toThrow('reconciliation');
    await expect(f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 101,
      sequences: [2], user: f.actor, cityFeeAccepted: true })).rejects.toThrow('distinct installments');
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it('resumes the same selection without creating a second Stripe session', async () => {
    const f = await readyFixture();
    const first = await f.checkout([2, 101], true);
    expect(await f.checkout([101, 2], true)).toEqual(first);
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(f.expire).not.toHaveBeenCalled();
  });

  it('expires the previous combined session before opening checkout for release only', async () => {
    const f = await readyFixture();
    await f.checkout([2, 101], true);
    await f.checkout([2]);
    expect(f.expire).toHaveBeenCalledWith('cs_selection_1');
    expect(f.sessions.get('cs_selection_2').amount_total).toBe(95402);
    expect(f.estimate.payments.find(p => p.sequence === 101)).toMatchObject({ status: 'CANCELED', stripeSessionId: null });
    await f.confirm('cs_selection_2');
    expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === 101)?.balance).toBe('200.00');
  });

  it('closes both separate sessions before replacing them with one combined session', async () => {
    const f = await readyFixture();
    await f.checkout([2]); await f.checkout([101], true);
    await f.checkout([2, 101], true);
    expect(f.expire).toHaveBeenCalledTimes(2);
    expect(f.sessions.get('cs_selection_3').amount_total).toBe(115402);
    expect(f.estimate.payments.filter(p => p.stripeSessionId === 'cs_selection_3')).toHaveLength(2);
  });

  it('records an already completed session before a changed selection can cause another charge', async () => {
    const f = await readyFixture();
    await f.checkout([101], true);
    Object.assign(f.sessions.get('cs_selection_1'), { status: 'complete', payment_status: 'paid' });
    const result = await f.checkout([101, 2], true);
    expect(result.url).toContain('/orders/22');
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === 101)?.status).toBe('PAID');
    expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === 2)?.status).toBe('DUE');
  });

  it('handles payment completion racing session expiration without reopening a paid charge', async () => {
    const f = await readyFixture();
    await f.checkout([2, 101], true);
    f.expire.mockImplementationOnce(async () => {
      Object.assign(f.sessions.get('cs_selection_1'), { status: 'complete', payment_status: 'paid' });
      throw new Error('Already completed');
    });
    await f.checkout([2]);
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('238.51');
  });

  it('does not replace a session awaiting confirmation', async () => {
    const f = await readyFixture();
    await f.checkout([2, 101], true);
    f.sessions.get('cs_selection_1').status = 'complete';
    await expect(f.checkout([2])).rejects.toThrow('confirmation is pending');
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(f.expire).not.toHaveBeenCalled();
  });

  it('cancels every allocation in a combined checkout without crediting either one', async () => {
    const f = await readyFixture();
    await f.checkout([2, 101], true);
    await f.service.cancelCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 101, user: f.actor,
      checkoutRef: f.sessions.get('cs_selection_1').metadata.checkoutRef });
    expect(f.estimate.payments.filter(p => p.status === 'CANCELED').map(p => p.sequence)).toEqual([2, 101]);
    expect(buildPaymentSchedule(f.estimate)?.paid).toBe('1192.53');
    expect(buildPaymentSchedule(f.estimate)?.rows.filter(r => r.status === 'DUE')).toHaveLength(2);
  });

  it('does not let a stale cancellation page close a newer checkout', async () => {
    const f = await readyFixture();
    await f.checkout([2, 101], true);
    const oldRef = f.sessions.get('cs_selection_1').metadata.checkoutRef;
    await f.checkout([2]);
    await f.service.cancelCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 2, user: f.actor, checkoutRef: oldRef });
    expect(f.sessions.get('cs_selection_2').status).toBe('open');
    expect(f.expire).toHaveBeenCalledTimes(1);
  });

  it('rejects an amount mismatch before crediting any part of the combined payment', async () => {
    const f = await readyFixture();
    await f.checkout([2, 101], true);
    f.sessions.get('cs_selection_1').amount_total = 115401;
    await expect(f.confirm('cs_selection_1')).rejects.toThrow('amount mismatch');
    expect(f.estimate.payments.filter(p => p.stripeSessionId === 'cs_selection_1').every(p => p.status === 'PENDING')).toBe(true);
  });

  it('rounds the combined card surcharge once and preserves the exact allocated cents', async () => {
    const f = await readyFixture();
    f.estimate.paymentPlanSnapshot.locked.rows.find(r => r.sequence === 2).amount = '0.17';
    f.estimate.paymentPlanSnapshot.adjustments[0].amount = '0.17';
    f.tx.globalParameter.findUnique.mockResolvedValue({ value: decimal(0.03) });
    await f.checkout([101, 2], true);
    const rows = f.estimate.payments.filter(p => p.stripeSessionId === 'cs_selection_1');
    expect(rows.map(p => p.surchargeAmount.toFixed(2))).toEqual(['0.01', '0.00']);
    expect(f.sessions.get('cs_selection_1').amount_total).toBe(35);
  });

  it('rejects stale City Fee acceptance and a shifted allocation even when the received total matches', async () => {
    const f = await readyFixture();
    const controller = new PaymentsController(f.service);
    const receipts = JSON.stringify(f.ledger.receipts);
    const dto = { estimateId: 1, type: PaymentType.INSTALLMENT, sequences: [101, 2], cityFeeAccepted: true,
      method: PaymentMethod.CHECK, fundsVerified: true as const, reference: 'CHECK-42' };
    f.tx.eventLog.create.mockClear();
    for (const reviewed of [
      confirmedPayment([101, 20000, 25000], [2, 95402]),
      confirmedPayment([101, 19999, 20000], [2, 95403]),
    ]) {
      await expect(controller.recordManualPayment({ ...dto, ...reviewed }, { user: { id: 1, role: { name: 'admin' } } } as any))
        .rejects.toMatchObject({ status: 409, response: { code: 'MANUAL_PAYMENT_CHANGED' } });
    }
    expect(f.tx.eventLog.create).not.toHaveBeenCalled();
    expect(JSON.stringify(f.ledger.receipts)).toBe(receipts);
    expect(buildPaymentSchedule(f.estimate)?.next?.sequence).toBe(101);
  });

  it('records the same selection as a verified manual payment without a card surcharge', async () => {
    const f = await readyFixture();
    await f.service.recordManualPayment({ estimateId: 1, type: PaymentType.INSTALLMENT, sequences: [101, 2], cityFeeAccepted: true,
      ...confirmedPayment([101, 20000, 20000], [2, 95402]),
      method: PaymentMethod.CHECK, fundsVerified: true, reference: 'CHECK-42', actor: { id: 1, role: { name: 'admin' } } });
    const rows = f.estimate.payments.filter(p => [2, 101].includes(p.sequence));
    expect(rows).toHaveLength(2);
    expect(rows.every(p => p.status === 'PAID' && p.manualReference === 'CHECK-42' && p.surchargeAmount.eq(0))).toBe(true);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('238.51');
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it('closes a combined card attempt before a verified manual payment for just one of its items', async () => {
    const f = await readyFixture();
    await f.checkout([2, 101], true);
    await f.manual(2);
    expect(f.expire).toHaveBeenCalledWith('cs_selection_1');
    expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === 2)?.status).toBe('PAID');
    expect(buildPaymentSchedule(f.estimate)?.rows.find(r => r.sequence === 101)?.status).toBe('DUE');
    expect(f.estimate.payments.find(p => p.sequence === 101)?.stripeSessionId).toBeNull();
  });

  it('expires all allocations of an abandoned session during reconciliation', async () => {
    const f = await readyFixture();
    await f.checkout([2, 101], true);
    f.sessions.get('cs_selection_1').status = 'expired';
    jest.spyOn(f.service as any, 'reconcilePaidPaymentEffects').mockResolvedValue(undefined);
    await f.service.reconcilePendingCheckoutSessions();
    expect(f.retrieve).toHaveBeenCalledTimes(1);
    expect(f.estimate.payments.filter(p => [2, 101].includes(p.sequence)).every(p => p.status === 'EXPIRED' && !p.stripeSessionId)).toBe(true);
    expect(buildPaymentSchedule(f.estimate)?.paid).toBe('1192.53');
  });

  it('supports the same selection through the internal dealer customer link', async () => {
    const f = await readyFixture(true);
    f.estimate.publicTokenEnabled = true; f.estimate.publicToken = 'customer-link';
    await f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', sequences: [2], cityFeeAccepted: false });
    expect(f.sessions.get('cs_selection_1').amount_total).toBe(95402);
    await f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', sequences: [101, 2], cityFeeAccepted: true });
    expect(f.sessions.get('cs_selection_2').amount_total).toBe(115402);
    const context = await f.service.getPublicPaymentContext('customer-link');
    expect(context.installmentCheckouts?.[0]).toMatchObject({ sequences: [2, 101], totalAmount: '1154.02' });
    await expect(f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', sequences: [3] })).rejects.toThrow('not available');
  });
});

describe('Early full balance and operational milestones', () => {
  const fullManual = (f: ReturnType<typeof fixture>, expectedBalance: number, ...items: ConfirmedItem[]) => f.service.recordManualPayment({
    estimateId: 1, type: PaymentType.INSTALLMENT, payFullBalance: true, expectedBalance,
    ...confirmedPayment(...items),
    fulfillmentRevision: f.estimate.fulfillment?.revision,
    method: PaymentMethod.CHECK, fundsVerified: true, reference: 'FULL-42', actor: { id: 1, role: { name: 'admin' } },
  });

  describe('Full balance for a dealer network', () => {
    const full = { estimateId: 1, type: PaymentType.INSTALLMENT, payFullBalance: true,
      expectedBalance: 2000, fulfillmentRevision: pickupRevision };
    const dealer = (id: number) => ({ user: { id, role: { name: 'dealer' } } }) as any;
    function networkFixture(internalParent = false) {
      const f = fixture({ deposit: 0, installation: 0, material: 2400 });
      const nodes = [
        ...(internalParent ? [{ id: 5, mode: 'INTERNAL' }] : []),
        { id: 6, mode: 'EXTERNAL' }, { id: f.estimate.idUser, mode: 'EXTERNAL' },
      ];
      f.estimate.networkBillingPriceT = decimal(2000);
      f.estimate.dealerNetworkSnapshot = {
        version: 1, nodes, billingIndex: internalParent ? 1 : 0, billingAccountId: 6, billingTaxRate: '0',
        payerType: 'ACCOUNT_OWNER', payer: { name: 'Billed dealer', email: 'payer@example.test', phone: null },
      };
      f.estimate.user.parentDealerId = 6;
      f.tx.user = { findUnique: jest.fn(async ({ where }) => ({
        id: where.id, role: { name: 'dealer' }, parentDealerId: where.id === 7 ? 6 : internalParent && where.id === 6 ? 5 : null,
      })) };
      // Simulate Prisma's projection so omitting the saved network cannot silently pass.
      const findEstimate = f.tx.estimate.findUnique.getMockImplementation();
      f.tx.estimate.findUnique.mockImplementation(async args => args.select
        ? Object.fromEntries(Object.keys(args.select).map(key => [key, f.estimate[key]]))
        : findEstimate(args));
      return { ...f, controller: new PaymentsController(f.service) };
    }

    it.each([false, true])('only lets the billed dealer pay the current balance (existing order=%s)', async ordered => {
      const f = networkFixture();
      if (ordered) await f.manual(1);
      const dto = { ...full, expectedBalance: ordered ? 1000 : 2000 };
      for (const id of [f.estimate.idUser, 99])
        await expect(f.controller.createCheckoutSession(dto, dealer(id))).rejects.toMatchObject({ status: 404 });
      await expect(f.controller.createCheckoutSession({ ...dto, expectedBalance: 2400 }, dealer(6))).rejects.toThrow('balance changed');
      expect(f.createSession).not.toHaveBeenCalled();
      await f.controller.createCheckoutSession(dto, dealer(6));
      expect(f.createSession).toHaveBeenCalledTimes(1);
      const pending = f.estimate.payments.filter(p => p.status === 'PENDING');
      expect(pending.map(p => p.sequence)).toEqual(ordered ? [2] : [1, 2]);
      for (const payment of pending) {
        expect(payment).toMatchObject({ userId: 7, payerEmail: 'payer@example.test' });
        expect(payment.baseAmount.toFixed(2)).toBe('1000.00');
      }
      await (f.service as any).processPaidCheckoutSession(f.tx, {
        id: 'cs_simulated', payment_status: 'paid', payment_intent: 'pi_cs_simulated',
        amount_total: ordered ? 103000 : 206000, currency: 'usd',
      });
      expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
      expect(f.estimate.order.userId).toBe(7);
    });

    it.each(['admin', 'internal dealer'])('allows verified full payment by an authorized %s', async role => {
      const f = networkFixture(role === 'internal dealer');
      const manual = { ...full, ...confirmedPayment([1, 100000], [2, 100000]), method: PaymentMethod.CHECK,
        reference: 'NET-42', fundsVerified: true as const };
      const recorder = role === 'admin' ? { user: { id: 1, role: { name: 'admin' } } } : dealer(5);
      await expect(f.controller.recordManualPayment(manual, dealer(6))).rejects.toMatchObject({ status: 403 });
      await f.controller.recordManualPayment(manual, recorder);
      expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
      expect(f.estimate.order.userId).toBe(7);
      expect(f.estimate.payments.map(p => p.recordedById)).toEqual([recorder.user.id, recorder.user.id]);
      expect(f.createSession).not.toHaveBeenCalled();
    });

    it('still requires the customer link for a fully internal network', async () => {
      const f = fixture({ mode: 'INTERNAL', deposit: 0, installation: 0, material: 2000 });
      f.estimate.networkBillingPriceT = decimal(2000);
      f.estimate.dealerNetworkSnapshot = {
        version: 1, nodes: [{ id: 6, mode: 'INTERNAL' }, { id: 7, mode: 'INTERNAL' }],
        billingIndex: 2, billingAccountId: 7, payerType: 'CUSTOMER',
      };
      const controller = new PaymentsController(f.service);
      await expect(controller.createCheckoutSession(full, dealer(7))).rejects.toThrow('final customer');
      expect(f.createSession).not.toHaveBeenCalled();
      await controller.createPublicCheckoutSession(f.estimate.publicToken, {
        payFullBalance: true, expectedBalance: 2000, fulfillmentRevision: pickupRevision,
      });
      expect(f.createSession).toHaveBeenCalledTimes(1);
      expect(f.estimate.payments.map(p => p.payerType)).toEqual(['CUSTOMER', 'CUSTOMER']);
    });
  });

  it('announces one new order and one full payment across both installments, without replaying either notice', async () => {
    const f = fixture({ deposit: 0, installation: 0 });
    await f.service.createCheckoutSessionForEstimate({
      estimateId: 1, type: PaymentType.INSTALLMENT, payFullBalance: true,
      expectedBalance: 8000, user: f.actor, fulfillmentRevision: pickupRevision,
    });
    expect(f.estimate.order).toBeNull();
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    const payments = f.estimate.payments.filter(p => p.stripeSessionId === 'cs_simulated');
    expect(payments.map(p => p.sequence)).toEqual([1, 2]);
    const session = {
      id: 'cs_simulated', payment_intent: 'pi_cs_simulated', payment_status: 'paid', currency: 'usd',
      amount_total: payments.reduce((sum, p) => sum + Math.round(Number(p.amount) * 100), 0),
    };

    await (f.service as any).processPaidCheckoutSession(f.tx, session);

    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles.mock.calls).toEqual([
      [
        ['admin'],
        {
          message: 'Order #ORD-1022 has been created from Estimate #190999.',
          actionUrl: '/orders/22', actionLabel: 'Open order', dedupeKey: 'order:22:created:admin',
        },
        { db: f.tx },
      ],
      [
        ['admin'],
        expect.objectContaining({
          message: expect.stringContaining('Full payment of $8,240.00'),
          actionUrl: '/orders/22', dedupeKey: `payment:${payments[0].id}:received:stripe:ch_pi_cs_simulated:admin`,
        }),
        { db: f.tx },
      ],
    ]);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      recipientId: 7, dedupeKey: 'order:22:created:owner',
    }), f.tx);
    expect(f.ledger.receipts).toHaveLength(2);

    await (f.service as any).processPaidCheckoutSession(f.tx, session);

    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.ledger.receipts).toHaveLength(2);
    expect(f.notifications.createAndSendToRoles.mock.calls.filter(([, notice]) => notice.dedupeKey === 'order:22:created:admin'))
      .toHaveLength(1);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(2);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
  });

  it('credits the deposit once, pays all installments and preserves administrative order review', async () => {
    const f = fixture();
    await fullManual(f, 9750, [1, 475000], [2, 400000], [3, 100000]);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ total: '10000.00', paid: '10000.00', balance: '0.00', fullBalance: null });
    expect(f.estimate.payments.filter(p => p.type === 'INSTALLMENT').map(p => p.baseAmount.toFixed(2))).toEqual(['4750.00', '4000.00', '1000.00']);
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(f.estimate.order).toBeNull();
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledWith(['admin'], expect.objectContaining({
      message: expect.stringMatching(/Full payment of \$9,750\.00.*Pending order review\./),
      dedupeKey: expect.stringMatching(/^payment:\d+:received:manual:/),
    }), { db: f.tx });
    await f.approve();
    await f.approve();
    expect(f.notifications.createAndSendToRoles.mock.calls.filter(([, notice]) => notice.dedupeKey === 'order:22:created:admin'))
      .toHaveLength(1);
    expect(f.notifications.createAndSend.mock.calls.filter(([notice]) => notice.dedupeKey === 'order:22:created:owner'))
      .toHaveLength(1);
    expect(f.estimate.order.status.name).toBe('Pending');
    expect(f.estimate.installationJob.status).toBe('MATERIAL_PAID');
    f.estimate.order.status.name = 'Ready to pick up';
    await refreshScheduledInstallation(f.tx, 1);
    expect(f.estimate.installationJob.status).toBe('INSTALLATION_PAID');
    expect(f.estimate.installationJob.completedAt).toBeUndefined();
    expect(buildPaymentSchedule(f.estimate)?.next).toBeNull();
    await expect(fullManual(f, 9750, [1, 475000], [2, 400000], [3, 100000])).rejects.toThrow('not available');
  });

  it('preserves the zero first confirmation when the deposit already covers the order installment', async () => {
    const f = fixture({ material: 200, installation: 200 });
    expect(buildPaymentSchedule(f.estimate)?.fullBalance).toEqual({ amount: '150.00', sequences: [1, 2, 3] });
    await fullManual(f, 150, [1, 0], [2, 11000], [3, 4000]);
    expect(f.estimate.payments.filter(p => p.type === 'INSTALLMENT').map(p => p.baseAmount.toFixed(2))).toEqual(['0.00', '110.00', '40.00']);
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(buildPaymentSchedule(f.estimate)?.paid).toBe('400.00');
  });

  it('recognizes an early release payment when a material-only order later becomes ready', async () => {
    const f = fixture({ deposit: 0, installation: 0 });
    await fullManual(f, 8000, [1, 400000], [2, 400000]);
    expect(f.estimate.order.status.name).toBe('Pending');
    expect(buildPaymentSchedule(f.estimate)?.rows.every(row => row.status === 'PAID')).toBe(true);
    f.estimate.order.status.name = 'Ready to pick up';
    f.estimate.order.fulfillmentMethod = 'CUSTOMER_PICKUP';
    f.tx.order.update = jest.fn(async () => ({ status: { name: 'Picked up' } }));
    const deliveries = new DeliveriesService(f.tx, {} as never, {} as never,
      { createAndSend: jest.fn() } as never, { log: jest.fn() } as never, {} as never);
    await deliveries.completePickup(22, { id: 1, role: { name: 'admin' } });
    expect(f.tx.order.update).toHaveBeenCalledTimes(1);
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it('excludes an unknown City Fee and adds it once later without changing prepaid installments', async () => {
    const f = fixture({ material: 1313.10 });
    f.estimate.installationJob.permit = { status: 'SUBMITTED', permitFeeSnapshot: decimal(1500), cityFee: null };
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ cityFeePending: true, fullBalance: { amount: '4563.10' } });
    await fullManual(f, 4563.10, [1, 215655], [2, 192524], [3, 48131]);
    const locked = structuredClone(f.estimate.paymentPlanSnapshot.locked.rows);
    f.estimate.installationJob.permit.status = 'APPROVED';
    f.estimate.installationJob.permit.cityFee = decimal(200);
    await synchronizeScheduleChanges(f.tx, 1); await synchronizeScheduleChanges(f.tx, 1);
    expect(f.estimate.paymentPlanSnapshot.locked.rows).toEqual(locked);
    expect(f.estimate.paymentPlanSnapshot.adjustments).toHaveLength(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ cityFeePending: false, paid: '4813.10', balance: '200.00',
      next: { kind: 'CITY_FEE', balance: '200.00' }, fullBalance: { amount: '200.00', sequences: [101] } });
  });

  it.each(['DEPOSIT_PAYMENT_PENDING', 'CUSTOMER_APPROVAL_PENDING'])('does not offer full balance before prerequisites: %s', async status => {
    const f = fixture({ deposit: 0 });
    f.estimate.installationJob.status = status;
    if (status === 'CUSTOMER_APPROVAL_PENDING') f.estimate.installationJob.quotes[0].status = status;
    expect(buildPaymentSchedule(f.estimate)?.fullBalance).toBeNull();
    await expect(fullManual(f, 10000, [1, 500000], [2, 400000], [3, 100000])).rejects.toThrow('not available');
  });

  it('still requires the client to accept material details before a full initial card payment', async () => {
    const f = fixture({ role: 'client' });
    Object.assign(f.estimate.user, { street: '123 Example Street', city: 'Miami', state: 'FL', postalCode: '33101' });
    await expect(f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT,
      payFullBalance: true, expectedBalance: 9750, user: f.actor })).rejects.toThrow('accept the material details');
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it('prepays an explicit before-installation milestone while manufacturing remains pending', async () => {
    const f = fixture();
    f.estimate.paymentPlanSnapshot.definition = { ...plan, withInstallation: [
      { milestone: 'ORDER', basis: 'PROJECT', percent: 50 },
      { milestone: 'RELEASE', basis: 'PROJECT', percent: 20 },
      { milestone: 'INSTALL', basis: 'PROJECT', percent: 20 },
      { milestone: 'COMPLETE', basis: 'PROJECT', percent: 10 },
    ] };
    await f.manual(1); await f.approve();
    expect(buildPaymentSchedule(f.estimate)?.next).toBeNull();
    expect(buildPaymentSchedule(f.estimate)?.fullBalance).toEqual({ amount: '5000.00', sequences: [2, 3, 4] });
    await fullManual(f, 5000, [2, 200000], [3, 200000], [4, 100000]);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ balance: '0.00', canInstall: true });
    expect(f.estimate.order.status.name).toBe('Pending');
    expect(f.estimate.installationJob.status).toBe('MATERIAL_PAID');
    f.estimate.order.status.name = 'Ready to pick up';
    await refreshScheduledInstallation(f.tx, 1);
    expect(f.estimate.installationJob.status).toBe('INSTALLATION_PAID');
  });
});

// Regresiones de devoluciones con los servicios de pago y calendario reales.
describe('Refund review and payment recovery', () => {
  const admin: any = { id: 1, role: { name: 'admin' } };
  async function captured() {
    const f = fixture({ deposit: 0, installation: 0, role: 'client', mode: '' });
    await f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1, materialAccepted: true, user: f.actor, fulfillmentRevision: pickupRevision });
    const session: any = { id: 'cs_simulated', payment_intent: 'pi_cs_simulated', payment_status: 'paid', amount_total: 412000, currency: 'usd' };
    await (f.service as any).processPaidCheckoutSession(f.tx, session);
    const charge = (await f.stripe.paymentIntents.retrieve('pi_cs_simulated') as any).latest_charge;
    const refund: any = { id: 're_1', object: 'refund', charge: charge.id, amount: 10000, currency: 'usd', status: 'succeeded', created: 1700000100 };
    const review = (credit = 0, actor = admin) => f.service.reviewRefund(1, 're_1', {
      note: 'Reviewed project balance', allocations: f.ledger.allocations.filter(a => a.refundId === 're_1').map(a => ({ id: a.id, creditAmount: credit })),
    }, actor);
    return { ...f, session, charge, refund, review };
  }

  it('deducts only confirmed principal and pauses the affected payment until reviewed', async () => {
    const f = await captured();
    await reconcileChargeRefunds(f.tx, f.charge, [f.refund]);
    const schedule = buildPaymentSchedule(f.estimate)!;
    expect(schedule).toMatchObject({ paid: '3902.91', balance: '4097.09', refundReviewPending: true, fullBalance: null });
    expect(schedule.rows[0]).toMatchObject({ status: 'REVIEW', balance: '97.09' });
    expect(f.ledger.receipts[0].amount.toFixed(2)).toBe('4120.00');
    await expect(f.manual(1)).rejects.toThrow('not available');
    expect(f.estimate.order.status.name).toBe('Pending');
  });

  it('allows a verified manual repayment after review without losing the original Stripe receipt', async () => {
    const f = await captured();
    await reconcileChargeRefunds(f.tx, f.charge, [f.refund]);
    await f.review();
    expect(buildPaymentSchedule(f.estimate)!.next).toMatchObject({ sequence: 1, balance: '97.09', status: 'DUE' });
    expect(f.estimate.payments[0].stripeSessionId).toBeNull();
    await f.manual(1);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '4000.00', balance: '4000.00' });
    expect(f.ledger.receipts).toHaveLength(2);
    expect(f.ledger.receipts.map(r => r.paymentMethod)).toEqual(['CARD', 'CASH']);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    await expect(f.manual(1)).rejects.toThrow();
  });

  it('can collect the reviewed balance through Stripe and ignores repeated old refund events', async () => {
    const f = await captured();
    await reconcileChargeRefunds(f.tx, f.charge, [f.refund]); await f.review();
    f.createSession.mockResolvedValue({ id: 'cs_recovery', url: 'https://checkout.stripe.com/recovery' } as any);
    await f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1, materialAccepted: true, user: f.actor });
    await (f.service as any).processPaidCheckoutSession(f.tx, { id: 'cs_recovery', payment_intent: 'pi_cs_recovery', payment_status: 'paid', currency: 'usd', amount_total: 10000 });
    await reconcileChargeRefunds(f.tx, f.charge, [f.refund]);
    expect(f.ledger.receipts).toHaveLength(2);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '4000.00', balance: '4000.00', refundReviewPending: false });
    expect(f.ledger.refunds).toHaveLength(1);
  });

  it('reduces the amount owed when administration approves a new price reduction', async () => {
    const f = await captured();
    await reconcileChargeRefunds(f.tx, f.charge, [f.refund]); await f.review(97.09);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ total: '7902.91', paid: '3902.91', balance: '4000.00', refundReviewPending: false });
    expect(buildPaymentSchedule(f.estimate)!.rows[0]).toMatchObject({ status: 'PAID', amount: '3902.91', balance: '0.00' });
    await f.review(97.09); // Reintento idempotente.
    await expect(f.review(0)).rejects.toThrow('already been reviewed');
  });

  it('does not count a pending or failed refund as money already returned', async () => {
    const f = await captured();
    await reconcileChargeRefunds(f.tx, f.charge, [{ ...f.refund, status: 'pending' }]);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '4000.00', refundReviewPending: true });
    await reconcileChargeRefunds(f.tx, f.charge, [{ ...f.refund, status: 'failed', failure_reason: 'lost_or_stolen_card' }]);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '4000.00', balance: '4000.00', refundReviewPending: false });
    await expect(f.review()).rejects.toThrow('failed');
  });

  it('preserves the commercial credit if an approved pending refund later fails', async () => {
    const f = await captured();
    await reconcileChargeRefunds(f.tx, f.charge, [{ ...f.refund, status: 'pending' }]); await f.review(97.09);
    await reconcileChargeRefunds(f.tx, f.charge, [{ ...f.refund, status: 'failed' }]);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ total: '7902.91', paid: '4000.00', balance: '3902.91' });
  });

  it('handles multiple partial refunds and a final full refund without duplicate deductions', async () => {
    const f = await captured();
    const remainder: any = { ...f.refund, id: 're_2', amount: 402000, created: 1700000200 };
    await reconcileChargeRefunds(f.tx, f.charge, [remainder, f.refund]);
    await reconcileChargeRefunds(f.tx, f.charge, [f.refund, remainder]);
    expect(f.ledger.allocations).toHaveLength(2);
    expect(f.estimate.payments[0]).toMatchObject({ status: 'REFUNDED', refundReviewPending: true });
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '0.00', balance: '8000.00', refunded: '4120.00' });
    expect(f.estimate.order).not.toBeNull();
  });

  it.each(['dealer', 'client'])('denies refund review to %s, even the owner', async role => {
    const f = await captured(); await reconcileChargeRefunds(f.tx, f.charge, [f.refund]);
    await expect(f.review(0, { id: 7, role: { name: role } })).rejects.toThrow('Only administrators');
  });

  it('denies history for other owners and hides administrative notes from the customer', async () => {
    const f = await captured(); await reconcileChargeRefunds(f.tx, f.charge, [f.refund]); await f.review(35.25);
    // History API queries include receipts; model that read without bypassing ownership checks.
    const findMany = f.tx.payment.findMany;
    f.tx.payment.findMany = jest.fn(async args => (await findMany(args)).map(p => ({ ...p, receipts: f.ledger.receipts.filter(r => r.paymentId === p.id).map(r => ({ ...r,
      allocations: f.ledger.allocations.filter(a => a.receiptId === r.id).map(a => ({ ...a, refund: f.ledger.refunds.find(x => x.id === a.refundId) })) })) })));
    await expect(f.service.getPaymentHistory(1, { id: 123, role: { name: 'client' } })).rejects.toThrow('not found');
    const history = await f.service.getPaymentHistory(1, f.actor);
    expect(history.canReview).toBe(false); expect(history.refunds[0].note).toBeUndefined();
    expect(history.refunds[0].approvedReduction).toBe('35.25');
    expect(history.receipts[0]).toMatchObject({ amount: '4120.00', method: 'Card', refunded: '100.00' });
  });

  it('validates allocation amounts, complete selection and an active checkout before review', async () => {
    const f = await captured(); await reconcileChargeRefunds(f.tx, f.charge, [f.refund]);
    await expect(f.review(100)).rejects.toThrow('refunded principal');
    await expect(f.service.reviewRefund(1, 're_1', { note: 'Review', allocations: [] }, admin)).rejects.toThrow('every refund allocation');
    f.estimate.payments.push({ idEst: 1, status: 'PENDING', stripeSessionId: 'cs_open' });
    await expect(f.review()).rejects.toThrow('active checkout');
  });
  it('returns only a duplicate overpayment without manufacturing another debt', async () => {
    const f = await captured();
    const payment = f.estimate.payments[0];
    const duplicateCharge: any = { ...f.charge, id: 'ch_duplicate', payment_intent: 'pi_duplicate', amount_captured: 10300 };
    await recordStripeReceipt(f.tx, { ...payment, amount: decimal(103), baseAmount: decimal(100), surchargeAmount: decimal(3) }, duplicateCharge, 'cs_duplicate');
    await refreshPaymentAccounting(f.tx, payment.id);
    expect(buildPaymentSchedule(f.estimate)!.paid).toBe('4100.00');
    await reconcileChargeRefunds(f.tx, duplicateCharge, [{ ...f.refund, charge: 'ch_duplicate', amount: 10300, reason: 'duplicate' }]);
    await f.review();
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '4000.00', balance: '4000.00' });
    expect(buildPaymentSchedule(f.estimate)!.rows[0].balance).toBe('0.00');
    expect(f.ledger.receipts).toHaveLength(2);
  });

  it('does not reverse an installed order or a completed installation after refund', async () => {
    const f = await captured();
    f.estimate.order.status.name = 'Installed';
    f.estimate.installationJob = { id: 3, status: 'COMPLETED', completedAt: new Date(), quotes: [{ status: 'APPROVED', total: decimal(0) }], appointments: [] };
    await reconcileChargeRefunds(f.tx, f.charge, [f.refund]); await f.review();
    expect(f.estimate.order.status.name).toBe('Installed');
    expect(f.estimate.installationJob.status).toBe('COMPLETED');
  });

  it('uses current Stripe refund state when an older webhook arrives later', async () => {
    const f = await captured();
    const event: any = { type: 'refund.created', data: { object: { ...f.refund, status: 'pending' } } };
    jest.spyOn(f.stripe.webhooks, 'constructEvent').mockReturnValue(event);
    jest.spyOn(f.stripe.charges, 'retrieve').mockResolvedValue(f.charge);
    f.refunds.mockResolvedValue({ data: [f.refund], has_more: false } as any);
    await f.service.handleStripeWebhook(Buffer.from('simulated'), 'signed-test');
    await f.service.handleStripeWebhook(Buffer.from('simulated'), 'signed-test');
    expect(f.ledger.refunds[0].status).toBe('succeeded');
    expect(f.ledger.allocations).toHaveLength(1);
    expect(buildPaymentSchedule(f.estimate)!.paid).toBe('3902.91');
  });

  it('keeps an asynchronous bank payment pending until confirmed and records Bank (Link)', async () => {
    const f = fixture({ deposit: 0, installation: 0, role: 'client', mode: '' });
    await f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1, materialAccepted: true, user: f.actor, fulfillmentRevision: pickupRevision });
    const session: any = { id: 'cs_simulated', payment_intent: 'pi_cs_simulated', status: 'complete', payment_status: 'unpaid', amount_total: 412000, currency: 'usd' };
    const events = jest.spyOn(f.stripe.webhooks, 'constructEvent').mockReturnValue({ type: 'checkout.session.completed', data: { object: session } } as any);
    await f.service.handleStripeWebhook(Buffer.from('simulated'), 'signed-test');
    expect(f.estimate.payments[0].status).toBe('PENDING'); expect(f.ledger.receipts).toHaveLength(0);
    expect(f.estimate.order).toBeNull();
    f.intent.mockResolvedValue({ id: 'pi_cs_simulated', status: 'succeeded', latest_charge: { id: 'ch_bank', payment_intent: 'pi_cs_simulated',
      amount_captured: 412000, currency: 'usd', created: 1700000000, paid: true, captured: true,
      payment_method_details: { type: 'card', card: { brand: 'link', wallet: { type: 'link', link: { funding_source_group: 'lfsg_003' } } } } } } as any);
    session.payment_status = 'paid';
    events.mockReturnValue({ type: 'checkout.session.async_payment_succeeded', data: { object: session } } as any);
    await f.service.handleStripeWebhook(Buffer.from('simulated'), 'signed-test');
    expect(f.estimate.payments[0]).toMatchObject({ status: 'PAID', paymentMethod: 'BANK', paymentMethodLabel: 'Bank (Link)' });
    expect(f.ledger.receipts).toHaveLength(1); expect(f.ledger.receipts[0].paymentMethod).toBe('BANK');
    // Un evento de fallo antiguo no puede deshacer una confirmación posterior.
    jest.spyOn(f.stripe.checkout.sessions, 'retrieve').mockResolvedValue(session);
    events.mockReturnValue({ type: 'checkout.session.async_payment_failed', data: { object: { ...session, payment_status: 'unpaid' } } } as any);
    await f.service.handleStripeWebhook(Buffer.from('simulated'), 'signed-test');
    expect(f.estimate.payments[0].status).toBe('PAID'); expect(f.tx.order.create).toHaveBeenCalledTimes(1);
  });

  it('marks a failed bank checkout as failed without crediting funds or creating an order', async () => {
    const f = fixture({ deposit: 0, installation: 0 });
    await f.service.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1, user: f.actor, fulfillmentRevision: pickupRevision });
    const session: any = { id: 'cs_simulated', payment_status: 'unpaid', status: 'complete' };
    jest.spyOn(f.stripe.checkout.sessions, 'retrieve').mockResolvedValue(session);
    jest.spyOn(f.stripe.webhooks, 'constructEvent').mockReturnValue({ type: 'checkout.session.async_payment_failed', data: { object: session } } as any);
    await f.service.handleStripeWebhook(Buffer.from('simulated'), 'signed-test');
    expect(f.estimate.payments[0]).toMatchObject({ status: 'FAILED', stripeSessionId: null });
    expect(f.ledger.receipts).toHaveLength(0); expect(f.estimate.order).toBeNull();
  });

});

describe('Custom installment amounts with real schedule and receipt ledger', () => {
  const admin: any = { id: 1, role: { name: 'admin' } };
  const manualCustom = (f: ReturnType<typeof fixture>, customAmount: number, expectedBalance: number,
    items: ConfirmedItem[] = [[1, Math.round(customAmount * 100)]], cityFeeAccepted = false) =>
    f.service.recordManualPayment({ estimateId: 1, type: PaymentType.INSTALLMENT, customAmount, expectedBalance,
      ...confirmedPayment(...items),
      fulfillmentRevision: f.estimate.fulfillment?.revision,
      method: PaymentMethod.CHECK, fundsVerified: true, reference: `custom-${customAmount}`, cityFeeAccepted, actor: admin });

  it.each([CreateCheckoutSessionDto, CreatePublicCheckoutSessionDto, RecordManualPaymentDto])
  ('accepts custom principal and rejects excess precision at the API boundary: %p', async metatype => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true });
    const data = { estimateId: 1, type: 'INSTALLMENT', customAmount: 8000, expectedBalance: 10641.28,
      ...(metatype === RecordManualPaymentDto ? confirmedPayment([1, 532064], [2, 267936]) : {}),
      method: 'CHECK', fundsVerified: true, reference: 'CUSTOM-42' };
    await expect(pipe.transform(data, { type: 'body', metatype })).resolves.toMatchObject({ customAmount: 8000, expectedBalance: 10641.28 });
    await expect(pipe.transform({ ...data, customAmount: 1.001 }, { type: 'body', metatype })).rejects.toThrow();
  });

  function cardFixture(internal = false, material = 10641.28) {
    const f = fixture({ material, installation: 0, deposit: 0, mode: internal ? 'INTERNAL' : 'EXTERNAL' });
    const sessions = new Map<string, any>();
    f.createSession.mockImplementation(async (params: any) => {
      const id = `cs_custom_${sessions.size + 1}`;
      const session = { ...params, id, url: `https://checkout.stripe.com/${id}`, status: 'open', payment_status: 'unpaid',
        amount_total: params.line_items.reduce((sum, line) => sum + line.price_data.unit_amount, 0), currency: 'usd', payment_intent: `pi_${id}` };
      sessions.set(id, session); return session;
    });
    const retrieve = jest.spyOn(f.stripe.checkout.sessions, 'retrieve').mockImplementation(async id => sessions.get(id));
    const expire = jest.spyOn(f.stripe.checkout.sessions, 'expire').mockImplementation(async id => {
      sessions.get(id).status = 'expired'; return sessions.get(id);
    });
    const checkout = (customAmount: number, expectedBalance: number) => internal
      ? f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', customAmount, expectedBalance, fulfillmentRevision: pickupRevision })
      : f.service.createCheckoutSessionForEstimate({ estimateId: 1, customAmount, expectedBalance, user: f.actor, fulfillmentRevision: pickupRevision });
    const confirm = async (id: string) => {
      const session = sessions.get(id); session.status = 'complete'; session.payment_status = 'paid';
      await (f.service as any).processPaidCheckoutSession(f.tx, session);
    };
    return { ...f, sessions, retrieve, expire, checkout, confirm };
  }

  describe('Installation receipt allocation through payment collection', () => {
    const components = (material: string, installation: string, permit = '0.00', city = '0.00') =>
      ({ material, installation, permit, city, other: '0.00' });

    function awaitingDeposit(mode = 'EXTERNAL') {
      const f = fixture({ deposit: 0, mode });
      const job = f.estimate.installationJob;
      Object.assign(job, { status: 'DEPOSIT_PAYMENT_PENDING', depositAmountSnapshot: decimal(250),
        installationAddressConfirmedAt: new Date(), depositTermsSnapshot: SCHEDULE_DEPOSIT_TERMS });
      const quote = Object.assign(job.quotes[0], { id: 7, version: 1, status: 'DRAFT', lines: [],
        providerCostSnapshot: { schema: 1, total: '2000.00' } });
      f.tx.installationJob.findUnique = jest.fn(async () => job);
      f.tx.installationQuote = {
        findFirst: jest.fn(async () => quote),
        update: jest.fn(async ({ data }) => Object.assign(quote, data)),
      };
      const approveUnchangedQuote = () => {
        expect(job.status).toBe('MEASUREMENT_SCHEDULING');
        quote.status = 'APPROVED';
        job.status = 'MATERIAL_PAYMENT_PENDING';
      };
      const manualDeposit = () => f.service.recordManualPayment({
        estimateId: 1, type: PaymentType.INSTALLATION_DEPOSIT, installationDepositTermsAccepted: true,
        ...confirmedPayment([1, 25000]), method: PaymentMethod.CASH, fundsVerified: true, reference: 'deposit', actor: admin,
      });
      return { ...f, approveUnchangedQuote, manualDeposit };
    }

    it('records a new deposit entirely against installation and keeps the 50/40/10 dues across card and manual receipts', async () => {
      const f = awaitingDeposit();
      await f.manualDeposit();
      f.approveUnchangedQuote();
      expect(buildPaymentSchedule(f.estimate)?.rows.map(row => row.balance)).toEqual(['4750.00', '4000.00', '1000.00']);
      await f.service.createCheckoutSessionForEstimate({
        estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1, user: f.actor,
      });
      const session = { id: 'cs_simulated', payment_status: 'paid', payment_intent: 'pi_cs_simulated',
        amount_total: 489250, currency: 'usd' };
      await (f.service as any).processPaidCheckoutSession(f.tx, session);
      await (f.service as any).processPaidCheckoutSession(f.tx, session);
      expect(f.ledger.receipts).toHaveLength(2);
      expect(buildPaymentSchedule(f.estimate)?.paid).toBe('5000.00');
      await f.approve();
      f.estimate.order.status.name = 'Ready to pick up';
      await f.manual(2);
      f.estimate.order.status.name = 'Installed';
      f.estimate.installationJob.status = 'COMPLETED';
      await f.manual(3);
      expect(f.ledger.receipts[0].processingCostSnapshot).toMatchObject({
        allocationPolicy: 'MATERIAL_FIRST', components: components('0.00', '250.00'),
        installationShare: { components: { provider: '250.00' } },
      });
      expect(f.ledger.receipts[1].processingCostSnapshot).toMatchObject({
        allocationPolicy: 'MATERIAL_FIRST', materialSurcharge: '142.50', components: components('4892.50', '0.00'),
      });
      expect(f.ledger.receipts.slice(2).map(r => r.processingCostSnapshot.components)).toEqual([
        components('3250.00', '750.00'), components('0.00', '1000.00'),
      ]);
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '10000.00', balance: '0.00' });
    });

    it('uses actual partial payments across 40/35/25 dues with a waived deposit, permit and included City Fee', async () => {
      const f = fixture({ deposit: 0, material: 3000, installation: 5500 });
      f.estimate.installationJob.dealerMeasurementsAcceptedAt = new Date();
      f.estimate.installationJob.permit = { status: 'APPROVED', permitFeeSnapshot: decimal(1200), cityFee: decimal(300) };
      f.estimate.paymentPlanSnapshot.definition = {
        ...plan, withInstallation: plan.withInstallation.map((row, i) => ({ ...row, percent: [40, 35, 25][i] })),
      };
      expect(buildPaymentSchedule(f.estimate)?.rows.map(row => row.amount)).toEqual(['4000.00', '3500.00', '2500.00']);
      await manualCustom(f, 3600, 10000);
      expect(f.estimate.status.name).toBe('Active');
      await manualCustom(f, 700, 6400, [[1, 40000], [2, 30000]]);
      expect(f.estimate.status.name).toBe('Pending order review');
      await f.service.recordManualPayment({
        estimateId: 1, type: PaymentType.INSTALLMENT, payFullBalance: true, expectedBalance: 5700,
        ...confirmedPayment([2, 320000], [3, 250000]),
        method: PaymentMethod.CHECK, fundsVerified: true, reference: 'remaining-balance', actor: admin,
      });
      expect(f.ledger.receipts.map(r => r.processingCostSnapshot.components)).toEqual([
        components('3000.00', '0.00', '600.00'), components('0.00', '0.00', '400.00'),
        components('0.00', '0.00', '200.00', '100.00'), components('0.00', '3000.00', '0.00', '200.00'),
        components('0.00', '2500.00'),
      ]);
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '10000.00', balance: '0.00' });
    });

    it('keeps a public deposit on installation when the first installment bills separate percentages together', async () => {
      const f = awaitingDeposit('INTERNAL');
      f.tx.globalParameter.findUnique.mockResolvedValue({ value: decimal(0) });
      f.estimate.paymentPlanSnapshot.definition = { ...plan, withInstallation: [
        { milestone: 'ORDER', basis: 'MATERIAL', percent: 20 },
        { milestone: 'ORDER', basis: 'INSTALLATION', percent: 50 },
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 80 },
        { milestone: 'COMPLETE', basis: 'INSTALLATION', percent: 50 },
      ] };
      const controller = new PaymentsController(f.service);
      await controller.createPublicCheckoutSession('customer-link', {
        type: PaymentType.INSTALLATION_DEPOSIT, installationDepositTermsAccepted: true,
      });
      jest.spyOn(f.stripe.webhooks, 'constructEvent').mockReturnValueOnce({
        type: 'checkout.session.completed', data: { object: {
          id: 'cs_simulated', status: 'complete', payment_status: 'paid', amount_total: 25000,
          currency: 'usd', payment_intent: 'pi_cs_simulated',
        } },
      } as Stripe.Event);
      await f.service.handleStripeWebhook(Buffer.from('simulated'), 'signed-test');
      f.approveUnchangedQuote();
      expect(buildPaymentSchedule(f.estimate)?.next?.balance).toBe('2350.00');
      await f.manual(1);
      expect(f.ledger.receipts.map(r => r.processingCostSnapshot.components)).toEqual([
        components('0.00', '250.00'), components('1600.00', '750.00'),
      ]);
      expect(f.ledger.processingCosts[0].allocationSnapshot.installationProcessing.provider.collected).toBe('250.00');
      expect(buildPaymentSchedule(f.estimate)?.balance).toBe('7400.00');
    });

    it('pays 100% of materials before crediting the installation installment on the default plan', async () => {
      const f = awaitingDeposit();
      f.estimate.paymentPlanSnapshot.definition = defaultPlan;
      await f.manualDeposit();
      f.approveUnchangedQuote();
      expect(buildPaymentSchedule(f.estimate)?.rows.map(row => row.balance)).toEqual(['8000.00', '1750.00']);
      await manualCustom(f, 3000, 9750);
      expect(f.estimate.status.name).toBe('Active');
      await f.manual(1);
      await f.approve();
      f.estimate.order.status.name = 'Ready to pick up';
      await f.manual(2);
      expect(f.ledger.receipts.map(r => r.processingCostSnapshot.components)).toEqual([
        components('0.00', '250.00'), components('3000.00', '0.00'),
        components('5000.00', '0.00'), components('0.00', '1750.00'),
      ]);
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '10000.00', balance: '0.00' });
    });

    const separateHalves: PlanDefinition = { ...plan, withInstallation: [
      ...plan.withoutInstallation,
      { milestone: 'INSTALL', basis: 'INSTALLATION', percent: 50 },
      { milestone: 'COMPLETE', basis: 'INSTALLATION', percent: 50 },
    ] };

    it('keeps both 50% material payments intact on a public 50/50 + 50/50 plan, including tax', async () => {
      const f = awaitingDeposit('INTERNAL');
      f.estimate.paymentPlanSnapshot.definition = separateHalves;
      Object.assign(f.estimate, { customerPriceT: decimal(10000), customerTotalPayable: decimal(10700), taxAmount: decimal(700) });
      f.estimate.installationJob.quotes[0].total = decimal(10000);
      f.tx.globalParameter.findUnique.mockResolvedValue({ value: decimal(0) });
      const controller = new PaymentsController(f.service);
      const preview = await controller.getPublicPaymentContext('customer-link');
      expect(preview.payment?.terms).toBe(INSTALLATION_DEPOSIT_TERMS);
      expect(f.estimate.installationJob.depositTermsAcceptedAt).toBeFalsy();
      await controller.createPublicCheckoutSession('customer-link', {
        type: PaymentType.INSTALLATION_DEPOSIT, installationDepositTermsAccepted: true,
      });
      expect(f.estimate.installationJob.depositTermsSnapshot).toBe(INSTALLATION_DEPOSIT_TERMS);
      await (f.service as any).processPaidCheckoutSession(f.tx, {
        id: 'cs_simulated', payment_status: 'paid', payment_intent: 'pi_cs_simulated', amount_total: 25000, currency: 'usd',
      });
      f.approveUnchangedQuote();
      const after = await controller.getPublicPaymentContext('customer-link');
      expect(after.payment?.baseAmount).toBe('5350.00');
      expect(after.schedule?.rows.map(row => row.balance)).toEqual(['5350.00', '5350.00', '4750.00', '5000.00']);
      await f.manual(1);
      await f.approve();
      f.estimate.order.status.name = 'Ready to pick up';
      expect(buildPaymentSchedule(f.estimate)?.canRelease).toBe(false);
      await f.manual(2);
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({ canRelease: true, canInstall: false,
        next: { sequence: 3, credit: '250.00', balance: '4750.00' } });
      await f.manual(3);
      expect(buildPaymentSchedule(f.estimate)?.canInstall).toBe(true);
      f.estimate.order.status.name = 'Installed';
      f.estimate.installationJob.status = 'COMPLETED';
      await f.manual(4);
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '20700.00', balance: '0.00' });
      expect(f.ledger.receipts.map(r => r.processingCostSnapshot.components)).toEqual([
        components('0.00', '250.00'), components('5350.00', '0.00'), components('5350.00', '0.00'),
        components('0.00', '4750.00'), components('0.00', '5000.00'),
      ]);
    });

    it('retains the accepted order credit when retrying an older deposit checkout', async () => {
      const f = awaitingDeposit();
      f.estimate.paymentPlanSnapshot.definition = separateHalves;
      f.estimate.installationJob.depositTermsAcceptedAt = new Date(0);
      await f.manualDeposit();
      f.approveUnchangedQuote();
      expect(f.estimate.installationJob.depositTermsSnapshot).toBe(SCHEDULE_DEPOSIT_TERMS);
      expect(buildPaymentSchedule(f.estimate)?.rows.map(row => row.balance)).toEqual(['3750.00', '4000.00', '1000.00', '1000.00']);
    });

    it('covers material including tax before applying the remaining cash to installation', async () => {
      const f = awaitingDeposit();
      Object.assign(f.estimate, { priceT: decimal(10000), taxAmount: decimal(700), taxRate: decimal(7), totalPayable: decimal(10700) });
      f.estimate.installationJob.quotes[0].total = decimal(10000);
      await f.manualDeposit();
      f.approveUnchangedQuote();
      expect(buildPaymentSchedule(f.estimate)?.rows.map(row => row.balance)).toEqual(['10100.00', '8280.00', '2070.00']);
      await f.manual(1);
      await f.approve();
      f.estimate.order.status.name = 'Ready to pick up';
      await f.manual(2);
      expect(f.ledger.receipts.map(r => r.processingCostSnapshot.components)).toEqual([
        components('0.00', '250.00'), components('10100.00', '0.00'), components('600.00', '7680.00'),
      ]);
    });

    it('applies a later material reduction once alongside the separate deposit credit', async () => {
      const f = awaitingDeposit();
      f.estimate.paymentPlanSnapshot.definition = defaultPlan;
      await f.manualDeposit();
      f.approveUnchangedQuote();
      await f.manual(1);
      await f.approve();
      Object.assign(f.estimate, { priceT: decimal(7000), totalPayable: decimal(7000) });
      await synchronizeScheduleChanges(f.tx, f.estimate.id, { approvedMaterialRevision: true, materialRevisionId: 7 });
      f.estimate.order.status.name = 'Ready to pick up';
      expect(buildPaymentSchedule(f.estimate)?.balance).toBe('750.00');
      await f.manual(2);
      expect(f.ledger.receipts.at(-1).processingCostSnapshot.components).toEqual(components('0.00', '750.00'));
    });

    it('uses capture order when two public installments are opened and confirmed in reverse order', async () => {
      const f = fixture({ deposit: 0, material: 6000, installation: 4000, mode: 'INTERNAL' });
      const quote = Object.assign(f.estimate.installationJob.quotes[0], { id: 10, version: 1,
        providerCostSnapshot: { schema: 1, total: '4000.00' } });
      f.tx.globalParameter.findUnique.mockResolvedValue({ value: decimal(0) });
      const controller = new PaymentsController(f.service);
      const open = async (sequence: number, expectedBalance: number) => {
        const id = 'cs_payment_' + sequence;
        f.createSession.mockResolvedValueOnce({ id, url: '/test/' + id } as Stripe.Response<Stripe.Checkout.Session>);
        await controller.createPublicCheckoutSession('customer-link', {
          items: [{ type: PaymentType.INSTALLMENT, sequence }], expectedBalance,
        });
        return () => (f.service as any).processPaidCheckoutSession(f.tx, {
          id, payment_intent: 'pi_' + id, payment_status: 'paid', currency: 'usd', amount_total: expectedBalance * 100,
        });
      };
      const first = await open(1, 5000);
      const second = await open(2, 4000);
      quote.providerCostSnapshot.total = '2000.00';
      await second();
      await first();
      await second();
      expect(f.ledger.receipts.map(row => row.processingCostSnapshot.components)).toEqual([
        components('4000.00', '0.00'), components('2000.00', '3000.00'),
      ]);
      expect(f.ledger.receipts[1].processingCostSnapshot.installationShare.components.provider).toBe('3000.00');
      expect(f.ledger.receipts[0].processingCostSnapshot).not.toHaveProperty('checkoutInstallationBasis');
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '9000.00', balance: '1000.00' });
    });

    it('retains the proportional 50/40/10 allocation after a historical unmarked deposit', async () => {
      const f = fixture();
      await f.manual(1);
      expect(f.ledger.receipts[0].processingCostSnapshot.components).toEqual(components('3800.00', '950.00'));
      expect(f.ledger.receipts[0].processingCostSnapshot).not.toHaveProperty('allocationPolicy', 'MATERIAL_FIRST');
      expect(buildPaymentSchedule(f.estimate)?.paid).toBe('5000.00');
    });
  });

  describe('Material revisions before order creation', () => {
    async function reviseMaterial(f: ReturnType<typeof fixture>, total: number) {
      Object.assign(f.estimate, {
        priceT: decimal(total), totalPayable: decimal(total),
        customerPriceT: decimal(total), customerTotalPayable: decimal(total),
      });
      await synchronizeScheduleChanges(f.tx, f.estimate.id, { approvedMaterialRevision: true, materialRevisionId: 8 });
    }

    it('counts the confirmed contribution after canceling a later checkout when a reduction covers the first installment', async () => {
      const f = cardFixture(true, 2000);
      await f.checkout(800, 2000);
      await f.confirm('cs_custom_1');
      const receipt = f.ledger.receipts[0];
      await f.checkout(200, 1200);
      await f.service.cancelCheckoutSessionForPublicToken({
        token: f.estimate.publicToken, type: PaymentType.INSTALLMENT, sequence: 1,
        checkoutRef: f.sessions.get('cs_custom_2').metadata.checkoutRef,
      });
      expect(f.estimate.payments).toMatchObject([{ id: receipt.paymentId, status: 'CANCELED', paidAt: null }]);
      expect(f.estimate.order).toBeNull();
      await reviseMaterial(f, 1600);
      await reconcileRevisedOrder(f.tx, f.notifications as any, 1);
      await reconcileRevisedOrder(f.tx, f.notifications as any, 1);
      expect(f.estimate.order.paymentId).toBe(receipt.paymentId);
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
      expect(f.ledger.receipts.map(r => r.baseAmount.toFixed(2))).toEqual(['800.00']);
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({
        paid: '800.00', balance: '800.00', canRelease: false, next: null,
      });
    });

    it('reconciles earlier reductions by stage before conversion and keeps the allocation after conversion', async () => {
      const f = fixture({ material: 2000, threshold: 1000, installation: 0, deposit: 0 });
      await manualCustom(f, 600, 2000);
      await reviseMaterial(f, 1600);
      for (const row of f.estimate.paymentPlanSnapshot.adjustments) delete row.creditByMilestone;
      await f.service.reconcilePendingCheckoutSessions();
      expect(f.estimate.order).toBeNull();
      expect(buildPaymentSchedule(f.estimate)?.next?.balance).toBe('200.00');
      expect(f.estimate.paymentPlanSnapshot.adjustments[0].creditByMilestone).toBeUndefined();
      await f.manual(1);
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({
        paid: '800.00', balance: '800.00', canRelease: false,
        rows: [{ credit: '200.00' }, {}, { credit: '200.00', balance: '800.00' }, {}],
      });
    });

    it.each(['PAID', 'CANCELED', 'EXPIRED', 'FAILED'])('recovers an already covered reduction once after a %s attempt', async status => {
      const f = fixture({ material: 900, threshold: 1000, installation: 0, deposit: 0 });
      await manualCustom(f, 600, 900);
      await reviseMaterial(f, 600);
      if (status !== 'PAID') Object.assign(f.estimate.payments[0], { status, paidAt: null });
      f.estimate.materialRevisions = [{ activeSlot: 1 }];
      await f.service.reconcilePendingCheckoutSessions();
      expect(f.estimate.order).toBeNull();
      f.estimate.materialRevisions = [];
      f.estimate.payments[0].refundReviewPending = true;
      await f.service.reconcilePendingCheckoutSessions();
      expect(f.estimate.order).toBeNull();
      f.estimate.payments[0].refundReviewPending = false;
      await f.service.reconcilePendingCheckoutSessions();
      await f.service.reconcilePendingCheckoutSessions();
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
      expect(f.estimate.order.amount.toFixed(2)).toBe('600.00');
      expect(f.ledger.receipts).toHaveLength(1);
    });

    it('waits for the entire revised upfront amount, including during reconciliation, and returns the order on the final receipt', async () => {
      const f = fixture({ material: 600, threshold: 1000, installation: 0, deposit: 0 });
      const initial = await manualCustom(f, 500, 600);
      await reviseMaterial(f, 900);
      await f.manual(1);
      expect(f.estimate.status.name).toBe('Active');
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({
        paid: '600.00', next: { sequence: 101, milestone: 'ORDER', balance: '300.00' },
      });
      await f.service.reconcilePendingCheckoutSessions();
      expect(f.tx.orderSequence.create).not.toHaveBeenCalled();
      const last = await f.manual(101);
      expect(last).toMatchObject({ sequence: 101, order: { id: 22, paymentId: initial.id } });
      expect(f.estimate.order.amount.toFixed(2)).toBe('900.00');
      expect(f.estimate.status.name).toBe('Ordered');
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
      expect(f.ledger.receipts.map(r => r.baseAmount.toFixed(2))).toEqual(['500.00', '100.00', '300.00']);
    });

    it('retains the agreed upfront plan above the threshold when a contribution spans the initial payment and its adjustment', async () => {
      const f = fixture({ material: 600, threshold: 1000, installation: 0, deposit: 0 });
      await manualCustom(f, 500, 600);
      await reviseMaterial(f, 1200);
      await manualCustom(f, 600, 700, [[1, 10000], [101, 50000]]);
      expect(f.estimate.order).toBeNull();
      expect(buildPaymentSchedule(f.estimate)?.next).toMatchObject({ sequence: 101, milestone: 'ORDER', balance: '100.00' });
      await f.manual(101);
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
      expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
    });

    it.each([
      { scenario: 'initial installment first', selections: [[1], [101]] },
      { scenario: 'adjustment first', selections: [[101], [1]] },
      { scenario: 'one combined checkout', selections: [[101, 1]] },
    ])('creates one order at 50% on public checkout with $scenario', async ({ selections }) => {
      const f = cardFixture(true, 2000);
      const controller = new PaymentsController(f.service);
      const token = f.estimate.publicToken;
      await f.checkout(900, 2000);
      await f.confirm('cs_custom_1');
      const initialId = f.estimate.payments[0].id;
      await reviseMaterial(f, 2400);
      await expect(controller.getPublicPaymentContext(token)).resolves.toMatchObject({
        payments: expect.arrayContaining([
          expect.objectContaining({ sequence: 1, baseAmount: '100.00', advanceOnly: false }),
          expect.objectContaining({ sequence: 101, baseAmount: '200.00', advanceOnly: false }),
        ]),
      });
      for (const [index, sequences] of selections.entries()) {
        expect(f.estimate.order).toBeNull();
        await controller.createPublicCheckoutSession(token, {
          items: sequences.map(sequence => ({ type: PaymentType.INSTALLMENT, sequence })),
          expectedBalance: sequences.reduce((sum, sequence) => sum + (sequence === 1 ? 100 : 200), 0),
        });
        const session = `cs_custom_${index + 2}`;
        await f.confirm(session);
        await f.confirm(session);
      }
      expect(f.estimate.order.paymentId).toBe(initialId);
      expect(f.estimate.order.amount.toFixed(2)).toBe('1200.00');
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
      expect(f.notifications.createAndSendToRoles.mock.calls.filter(([, notice]) => notice.dedupeKey === 'order:22:created:admin'))
        .toHaveLength(1);
      expect(f.ledger.receipts).toHaveLength(3);
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({
        paid: '1200.00', balance: '1200.00', canRelease: false, next: null,
      });
    });

    it('submits a covered installation reduction to admin review, without converting it automatically', async () => {
      const f = fixture();
      await manualCustom(f, 4250, 9750);
      await reviseMaterial(f, 7000);
      await reconcileRevisedOrder(f.tx, f.notifications as any, 1);
      expect(f.estimate.status.name).toBe('Pending order review');
      expect(f.estimate.order).toBeNull();
      await f.approve();
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
      expect(f.estimate.order.amount.toFixed(2)).toBe('4250.00');
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '4500.00', balance: '4500.00', depositPaid: '250.00' });
    });

    it('keeps installations under admin review until all required order payments are covered', async () => {
      const f = fixture();
      const initial = await manualCustom(f, 4000, 9750);
      await reviseMaterial(f, 9000);
      await f.manual(1);
      expect(f.estimate.status.name).toBe('Pending order review');
      await expect(f.approve()).rejects.toThrow('approved project adjustment');
      await f.manual(101);
      expect(f.estimate.status.name).toBe('Pending order review');
      expect(f.estimate.order).toBeNull();
      expect(buildPaymentSchedule(f.estimate)).toMatchObject({
        paid: '5500.00', depositPaid: '250.00', balance: '5500.00', orderReviewBlockedReason: null,
      });
      await f.approve();
      expect(f.estimate.order.paymentId).toBe(initial.id);
      expect(f.estimate.order.amount.toFixed(2)).toBe('5250.00');
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    });
  });

  it('preserves checkout if the estimate deadline passes while verifying the session for a manual payment', async () => {
    const f = cardFixture(false, 1000);
    f.estimate.expiresAt = new Date(Date.now() + 60_000);
    await f.checkout(500, 1000);
    const clock = jest.spyOn(Date, 'now');
    f.retrieve.mockImplementationOnce(async id => {
      clock.mockReturnValue(+f.estimate.expiresAt);
      return f.sessions.get(id);
    });
    try {
      await expect(manualCustom(f, 500, 1000)).rejects.toMatchObject(expiredEstimateError);
      expect(f.retrieve).toHaveBeenCalledWith('cs_custom_1');
      expect(f.expire).not.toHaveBeenCalled();
      expect(f.ledger.receipts).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  describe.each([false, true])('Estimate deadline during checkout (public=%s)', internal => {
    async function started() {
      const f = cardFixture(internal, 1000);
      const controller = new PaymentsController(f.service);
      const selection = { type: PaymentType.INSTALLMENT, expectedBalance: 1000, fulfillmentRevision: pickupRevision };
      const pay = (customAmount: number) => internal
        ? controller.createPublicCheckoutSession(f.estimate.publicToken, { ...selection, customAmount })
        : controller.createCheckoutSession({ ...selection, estimateId: 1, customAmount }, { user: f.actor } as any);
      f.estimate.expiresAt = new Date(Date.now() + 60_000);
      await pay(500);
      f.estimate.expiresAt = fiveMinutesAgo();
      return { ...f, controller, selection, pay, session: f.sessions.get('cs_custom_1') };
    }

    it('resumes only the same open checkout and never closes it for a replacement or manual payment', async () => {
      const f = await started();
      await expect(f.pay(500)).resolves.toMatchObject({ url: f.session.url });
      await expect(f.pay(300)).rejects.toMatchObject(expiredEstimateError);
      await expect(f.controller.recordManualPayment({
        ...f.selection, estimateId: 1, customAmount: 500, reference: 'MANUAL-1',
        ...confirmedPayment([1, 50000]),
        method: PaymentMethod.CASH, fundsVerified: true,
      }, { user: admin } as any)).rejects.toMatchObject(expiredEstimateError);
      expect(f.expire).not.toHaveBeenCalled();
      expect(f.createSession).toHaveBeenCalledTimes(1);
      expect(f.estimate.payments).toMatchObject([{ status: 'PENDING', stripeSessionId: f.session.id }]);
      expect(f.ledger.receipts).toHaveLength(0);
    });

    it('does not recreate a checkout that has already expired at Stripe', async () => {
      const f = await started();
      f.session.status = 'expired';
      await expect(f.pay(500)).rejects.toMatchObject(expiredEstimateError);
      expect(f.createSession).toHaveBeenCalledTimes(1);
      expect(f.ledger.receipts).toHaveLength(0);
    });

    it('rejects an advance on the second installment while the original checkout is still open', async () => {
      const f = await started();
      const advance = internal
        ? f.controller.createPublicCheckoutSession(f.estimate.publicToken, {
            items: [{ type: PaymentType.INSTALLMENT, sequence: 2 }], expectedBalance: 500, fulfillmentRevision: pickupRevision,
          })
        : f.controller.createCheckoutSession({ ...f.selection, estimateId: 1, payFullBalance: true }, { user: f.actor } as any);
      await expect(advance).rejects.toMatchObject(expiredEstimateError);
      expect(f.expire).not.toHaveBeenCalled();
      expect(f.createSession).toHaveBeenCalledTimes(1);
      expect(f.estimate.payments).toMatchObject([{ sequence: 1, status: 'PENDING', stripeSessionId: f.session.id }]);
    });

    it('reconciles a completed checkout without creating another charge', async () => {
      const f = await started();
      Object.assign(f.session, { status: 'complete', payment_status: 'paid' });
      await f.pay(500);
      expect(f.createSession).toHaveBeenCalledTimes(1);
      expect(f.expire).not.toHaveBeenCalled();
      expect(f.ledger.receipts).toMatchObject([{ stripeSessionId: f.session.id }]);
      expect(f.tx.order.create).toHaveBeenCalledTimes(1);
      expect(buildPaymentSchedule(f.estimate)?.paid).toBe('500.00');
    });
  });

  function materialAccess(f: ReturnType<typeof cardFixture>) {
    f.estimate.pieces = [{ id: 11, mark: 'A', qty: 2, dealerMarkup: decimal(0) }];
    if (f.estimate.dealerModeSnapshot === 'INTERNAL') {
      f.estimate.dealerEarningsPlanSnapshot = {
        version: 2, planId: null, revision: null, name: 'No earnings plan assigned', basis: 'DEALER_MARKUP', percent: '0',
      };
    }
    f.tx.user = { findUnique: async () => f.estimate.user };
    f.tx.installationJob.findUnique = async () => null;
    f.tx.piece = { update: jest.fn() };
    f.tx.materialRevision = { findMany: async () => [] };
    f.tx.estimateRevision = { findMany: async () => [] };
    const estimates = new EstimatesService(f.tx, { log: jest.fn() } as any, null, null, null, null, f.workflow, null, null, f.service);
    const revisions = new MaterialRevisionsService(f.tx, null, f.workflow, null, f.notifications as any);
    return {
      edit: () => estimates.updatePieceMarkInEstimate(1, 11, { mark: 'B' }, f.actor.id),
      adminReview: () => revisions.get(1, admin),
    };
  }

  it('allows direct edits again after canceling the first checkout without a receipt', async () => {
    const f = cardFixture(false, 1000);
    const access = materialAccess(f);
    await f.checkout(100, 1000);
    await expect(access.edit()).rejects.toThrow(/payment/i);
    await f.service.cancelCheckoutSessionForEstimate({ estimateId: 1, user: f.actor, type: PaymentType.INSTALLMENT, sequence: 1 });
    await access.edit();
    expect(f.tx.piece.update).toHaveBeenCalledTimes(1);
    expect(f.ledger.receipts).toHaveLength(0);
    await expect(access.adminReview()).resolves.toMatchObject({ canBegin: false });
  });

  it.each([
    ['CANCELED', false], ['CANCELED', true], ['EXPIRED', false], ['FAILED', false],
  ] as const)('preserves the first contribution and material lock after a %s retry (public=%s)', async (status, internal) => {
    const f = cardFixture(internal, 1000);
    const access = materialAccess(f);
    await f.checkout(100, 1000);
    await f.confirm('cs_custom_1');
    await f.checkout(400, 900);
    const retry = f.sessions.get('cs_custom_2');
    if (status === 'CANCELED') {
      const attempt = { type: PaymentType.INSTALLMENT, sequence: 1, checkoutRef: retry.metadata.checkoutRef };
      if (internal) await f.service.cancelCheckoutSessionForPublicToken({ ...attempt, token: 'customer-link' });
      else await f.service.cancelCheckoutSessionForEstimate({ ...attempt, estimateId: 1, user: f.actor });
    } else if (status === 'EXPIRED') {
      retry.status = 'expired';
      f.tx.stripeProcessingCost.findMany.mockResolvedValueOnce([]);
      await f.service.reconcilePendingCheckoutSessions();
    } else {
      retry.status = 'complete';
      jest.spyOn(f.stripe.webhooks, 'constructEvent').mockReturnValue({ type: 'checkout.session.async_payment_failed', data: { object: retry } } as any);
      await f.service.handleStripeWebhook(Buffer.from('simulated'), 'signed-test');
    }

    expect(f.estimate.payments).toMatchObject([{ status, paidAt: null, stripeSessionId: null }]);
    expect(f.estimate.order).toBeNull();
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '100.00', balance: '900.00', next: { sequence: 1, balance: '400.00' } });
    await expect(access.edit()).rejects.toThrow(/payment/i);
    expect(f.tx.piece.update).not.toHaveBeenCalled();
    await expect(access.adminReview()).resolves.toMatchObject({ canBegin: true, canReviseExisting: true });
    await f.checkout(400, 900);
    await f.confirm('cs_custom_3');
    expect(f.ledger.receipts.map(receipt => receipt.baseAmount.toFixed(2))).toEqual(['100.00', '400.00']);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('500.00');
  });

  it('sends one manual receipt for $3,500 across two $2,000 installments, then distinct receipts for the reused row', async () => {
    const f = fixture({ material: 4000, installation: 0, deposit: 0, mode: 'INTERNAL' });
    f.estimate.user.dealerMode = 'INTERNAL';
    const pay = (customAmount: number, expectedBalance: number, ...items: ConfirmedItem[]) => f.service.recordManualPayment({
      estimateId: 1, type: PaymentType.INSTALLMENT, customAmount, expectedBalance,
      ...confirmedPayment(...items),
      fulfillmentRevision: pickupRevision,
      method: PaymentMethod.CHECK, fundsVerified: true, reference: 'SAME-REFERENCE',
      paidAt: '2026-08-06T12:00:00Z', actor: admin,
    });
    const adminReceipts = () => f.notifications.createAndSendToRoles.mock.calls
      .map(([, notice]) => notice).filter(notice => notice.dedupeKey.includes(':received:'));
    const ownerReceipts = () => f.notifications.createAndSend.mock.calls
      .map(([notice]) => notice).filter(notice => notice.dedupeKey.includes(':received:'));

    await pay(3500, 4000, [1, 200000], [2, 150000]);

    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ balance: '500.00', rows: [
      { amount: '2000.00', paid: '2000.00', balance: '0.00' },
      { amount: '2000.00', paid: '1500.00', balance: '500.00' },
    ] });
    expect(adminReceipts()).toHaveLength(1);
    expect(ownerReceipts()).toHaveLength(1);
    for (const notice of [...adminReceipts(), ...ownerReceipts()]) {
      expect(notice.message).toMatch(/^Payment of \$3,500\.00.*Remaining payment-plan balance: \$500\.00\./);
      expect(notice.message).not.toContain('Full payment');
    }

    await pay(250, 500, [2, 25000]);
    await pay(250, 250, [2, 25000]);

    expect(f.estimate.payments).toHaveLength(2);
    expect(f.ledger.receipts).toHaveLength(4);
    expect(adminReceipts()).toHaveLength(3);
    expect(ownerReceipts()).toHaveLength(3);
    expect(adminReceipts()[1].message).toMatch(/^Payment of \$250\.00.*Remaining payment-plan balance: \$250\.00\./);
    expect(adminReceipts()[2].message).toMatch(/^Full payment of \$250\.00/);
    expect(ownerReceipts()[2].message).toMatch(/^Full payment of \$250\.00/);
    expect(new Set(adminReceipts().map(notice => notice.dedupeKey)).size).toBe(3);
    expect(new Set(ownerReceipts().map(notice => notice.dedupeKey)).size).toBe(3);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
    expect(f.notifications.createAndSendToRoles.mock.calls.filter(([, notice]) => notice.dedupeKey === 'order:22:created:admin'))
      .toHaveLength(1);
  });

  it('sends one card receipt for $3,500 applied with $500 left and preserves grouping through replay and later payment', async () => {
    const f = cardFixture(true, 4000);
    f.estimate.user.dealerMode = 'INTERNAL';
    const adminReceipts = () => f.notifications.createAndSendToRoles.mock.calls
      .map(([, notice]) => notice).filter(notice => notice.dedupeKey.includes(':received:'));
    const ownerReceipts = () => f.notifications.createAndSend.mock.calls
      .map(([notice]) => notice).filter(notice => notice.dedupeKey.includes(':received:'));
    await f.checkout(3500, 4000);
    expect(f.sessions.get('cs_custom_1').amount_total).toBe(360500);
    await f.confirm('cs_custom_1');
    const firstCharge = (await f.stripe.paymentIntents.retrieve('pi_cs_custom_1') as any).latest_charge;

    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '3500.00', balance: '500.00' });
    expect(adminReceipts()).toHaveLength(1);
    expect(ownerReceipts()).toHaveLength(1);
    for (const notice of [...adminReceipts(), ...ownerReceipts()]) {
      expect(notice.message).toMatch(/^Payment of \$3,605\.00.*Remaining payment-plan balance: \$500\.00\./);
      expect(notice.message).toContain('Includes $105.00 in processing fees; $3,500.00 applied to the balance.');
      expect(notice.message).not.toContain('Full payment');
    }
    expect(f.ledger.receipts.map(receipt => receipt.baseAmount.toFixed(2))).toEqual(['2000.00', '1500.00']);

    await f.confirm('cs_custom_1');
    expect(adminReceipts()).toHaveLength(1);
    expect(ownerReceipts()).toHaveLength(1);
    await f.checkout(500, 500);
    await f.confirm('cs_custom_2');
    expect(adminReceipts()).toHaveLength(2);
    expect(ownerReceipts()).toHaveLength(2);
    expect(adminReceipts()[1].message).toMatch(/^Full payment of \$515\.00/);
    expect(ownerReceipts()[1].message).toMatch(/^Full payment of \$515\.00/);
    expect(adminReceipts()[1].dedupeKey).not.toBe(adminReceipts()[0].dedupeKey);
    expect(f.estimate.payments).toHaveLength(2);
    expect(f.ledger.receipts).toHaveLength(3);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');

    // The first captured amount remains immutable after installment #2 is reused.
    f.intent.mockResolvedValueOnce({ status: 'succeeded', latest_charge: firstCharge } as any);
    await f.confirm('cs_custom_1');
    await f.confirm('cs_custom_2');
    expect(adminReceipts()).toHaveLength(2);
    expect(ownerReceipts()).toHaveLength(2);
    expect(f.ledger.receipts).toHaveLength(3);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
  });

  it('records 8000 as 5320.64 plus 2679.36, then allows repeated payments of the second installment', async () => {
    const f = fixture({ material: 10641.28, installation: 0, deposit: 0 });
    await manualCustom(f, 8000, 10641.28, [[1, 532064], [2, 267936]]);
    let schedule = buildPaymentSchedule(f.estimate)!;
    expect(schedule.rows).toMatchObject([
      { sequence: 1, paid: '5320.64', balance: '0.00', status: 'PAID' },
      { sequence: 2, paid: '2679.36', balance: '2641.28' },
    ]);
    expect(schedule.canRelease).toBe(false);
    expect(f.ledger.receipts.map(receipt => receipt.baseAmount.toFixed(2))).toEqual(['5320.64', '2679.36']);
    expect(f.estimate.payments[1].originalBaseAmount.toFixed(2)).toBe('5320.64');
    await manualCustom(f, 1000, 2641.28, [[2, 100000]]);
    expect(buildPaymentSchedule(f.estimate)?.rows[1]).toMatchObject({ paid: '3679.36', balance: '1641.28' });
    await manualCustom(f, 1641.28, 1641.28, [[2, 164128]]);
    schedule = buildPaymentSchedule(f.estimate)!;
    expect(schedule).toMatchObject({ paid: '10641.28', balance: '0.00', canRelease: true });
    expect(f.ledger.receipts).toHaveLength(4);
    expect(f.estimate.payments).toHaveLength(2);
  });

  it('does not create an order for a partial first installment and preserves external deposit credit', async () => {
    const f = fixture();
    await manualCustom(f, 1000, 9750);
    expect(f.estimate.order).toBeNull();
    expect(f.estimate.status.name).toBe('Active');
    expect(f.estimate.payments.find(p => p.type === 'INSTALLMENT').originalBaseAmount.toFixed(2)).toBe('4750.00');
    await manualCustom(f, 3750, 8750);
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(f.estimate.order).toBeNull();
    await f.approve();
    expect(f.estimate.order.amount.toFixed(2)).toBe('4750.00');
    expect(buildPaymentSchedule(f.estimate)?.paid).toBe('5000.00');
  });

  it('confirms a credited zero first installment while applying money to the next installment', async () => {
    const f = fixture({ material: 200, installation: 200 });
    await manualCustom(f, 50, 150, [[1, 0], [2, 5000]]);
    expect(f.estimate.payments.filter(p => p.type === 'INSTALLMENT').map(p => p.baseAmount.toFixed(2))).toEqual(['0.00', '50.00']);
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(buildPaymentSchedule(f.estimate)?.rows[1].balance).toBe('60.00');
  });

  it.each([false, true])('supports custom Stripe checkout (public=%s) with fees only on the entered principal', async internal => {
    const f = cardFixture(internal);
    await f.checkout(8000, 10641.28);
    const session = f.sessions.get('cs_custom_1');
    expect(session.amount_total).toBe(824000);
    expect(f.estimate.payments.map(p => p.baseAmount.toFixed(2))).toEqual(['5320.64', '2679.36']);
    expect(f.estimate.payments.map(p => p.surchargeAmount.toFixed(2))).toEqual(['159.62', '80.38']);
    expect(f.estimate.payments[1].processingCostSnapshot).toMatchObject({
      components: { material: '2759.74' }, total: '2759.74', materialSurcharge: '80.38',
    });
    await f.confirm('cs_custom_1');
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '8000.00', balance: '2641.28', canRelease: false });
    await f.checkout(1000, 2641.28);
    expect(f.sessions.get('cs_custom_2').amount_total).toBe(103000);
    await f.confirm('cs_custom_2');
    expect(f.ledger.receipts.map(receipt => receipt.baseAmount.toFixed(2))).toEqual(['5320.64', '2679.36', '1000.00']);
    expect(buildPaymentSchedule(f.estimate)?.rows[1]).toMatchObject({ paid: '3679.36', balance: '1641.28' });
  });

  it('resumes an identical open amount and expires a replaced selection without losing paid principal', async () => {
    const f = cardFixture();
    await manualCustom(f, 1000, 10641.28);
    await f.checkout(500, 9641.28);
    await f.checkout(500, 9641.28);
    expect(f.createSession).toHaveBeenCalledTimes(1);
    await f.checkout(600, 9641.28);
    expect(f.expire).toHaveBeenCalledWith('cs_custom_1');
    expect(f.createSession).toHaveBeenCalledTimes(2);
    expect(buildPaymentSchedule(f.estimate)?.paid).toBe('1000.00');
    await f.confirm('cs_custom_2');
    expect(buildPaymentSchedule(f.estimate)?.paid).toBe('1600.00');
  });

  it('can switch Stripe to manual and manual to Stripe on the same partially paid installment', async () => {
    const f = cardFixture();
    await f.checkout(1000, 10641.28); await f.confirm('cs_custom_1');
    await manualCustom(f, 500, 9641.28);
    expect(f.retrieve).not.toHaveBeenCalled();
    await f.checkout(300, 9141.28); await f.confirm('cs_custom_2');
    expect(f.ledger.receipts.map(receipt => receipt.paymentMethod)).toEqual(['CARD', 'CHECK', 'CARD']);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '1800.00', balance: '8841.28' });
    expect(f.estimate.order).toBeNull();
  });

  it('keeps refund review and replacement collection available past the estimate deadline', async () => {
    const f = cardFixture(false, 1000);
    await f.checkout(100, 1000);
    await f.confirm('cs_custom_1');
    const charge = (await f.stripe.paymentIntents.retrieve('pi_cs_custom_1') as any).latest_charge;
    await reconcileChargeRefunds(f.tx, charge, [{ id: 're_full', charge: charge.id, amount: charge.amount_captured,
      currency: 'usd', status: 'succeeded', created: 1700000200 } as any]);
    f.estimate.expiresAt = fiveMinutesAgo();
    await expect(manualCustom(f, 100, 1000)).rejects.toThrow('not available');
    await f.service.reviewRefund(1, 're_full', { note: 'Collect the remaining principal',
      allocations: f.ledger.allocations.map(allocation => ({ id: allocation.id, creditAmount: 0 })) }, admin);
    await manualCustom(f, 100, 1000);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '100.00', balance: '900.00' });
    expect(f.ledger.receipts).toHaveLength(2);
    expect(f.estimate.order).toBeNull();
  });

  it('blocks an unreviewed refund of a partial receipt and accepts a later abono without losing its history', async () => {
    const f = cardFixture();
    await f.checkout(1000, 10641.28); await f.confirm('cs_custom_1');
    const charge = (await f.stripe.paymentIntents.retrieve('pi_cs_custom_1') as any).latest_charge;
    await reconcileChargeRefunds(f.tx, charge, [{ id: 're_custom', charge: charge.id, amount: 10300,
      currency: 'usd', status: 'succeeded', created: 1700000200 } as any]);
    expect(buildPaymentSchedule(f.estimate)?.fullBalance).toBeNull();
    await expect(manualCustom(f, 100, 9741.28)).rejects.toThrow('not available');
    await f.service.reviewRefund(1, 're_custom', { note: 'Refund reviewed; collect the remaining principal',
      allocations: f.ledger.allocations.map(allocation => ({ id: allocation.id, creditAmount: 0 })) }, admin);
    await manualCustom(f, 300, 9741.28);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '1200.00', balance: '9441.28' });
    expect(f.ledger.receipts.map(receipt => receipt.baseAmount.toFixed(2))).toEqual(['1000.00', '300.00']);
    expect(f.ledger.allocations).toHaveLength(1);
    expect(f.estimate.payments[0].originalBaseAmount.toFixed(2)).toBe('5320.64');
  });

  it('allocates an approved City Fee before later milestones and requires its acceptance', async () => {
    const f = fixture();
    f.estimate.installationJob.permit = { id: 6, status: 'SUBMITTED', permitFeeSnapshot: decimal(0), cityFee: null };
    await f.manual(1);
    f.estimate.installationJob.permit.cityFee = decimal(200);
    await synchronizeScheduleChanges(f.tx, 1);
    await expect(manualCustom(f, 100, 5200, [[101, 10000, 20000]])).rejects.toThrow('acceptance');
    await manualCustom(f, 100, 5200, [[101, 10000, 20000]], true);
    expect(buildPaymentSchedule(f.estimate)?.rows.find(row => row.sequence === 101)).toMatchObject({ paid: '100.00', balance: '100.00' });
    expect(buildPaymentSchedule(f.estimate)?.rows.find(row => row.sequence === 2)?.paid).toBe('0.00');
  });

  it('rejects stale or excessive balances, malformed and mutually exclusive choices before charging', async () => {
    const f = cardFixture();
    for (const overrides of [
      { customAmount: 0 }, { customAmount: 0.001 }, { customAmount: 10641.29 }, { expectedBalance: 10641.27 },
      { sequence: 1 }, { sequences: [1] }, { payFullBalance: true }, { payFullBalance: false },
      { items: [{ type: PaymentType.INSTALLMENT, sequence: 1 }] }, { type: PaymentType.EXTRA },
    ]) {
      await expect(f.service.createCheckoutSessionForEstimate({ estimateId: 1, customAmount: 1000, expectedBalance: 10641.28,
        user: f.actor, ...overrides })).rejects.toThrow();
    }
    expect(f.createSession).not.toHaveBeenCalled();
    expect(f.ledger.receipts).toHaveLength(0);
  });

  it('retains customer material acceptance and pending approval/revision/refund restrictions', async () => {
    const client = fixture({ role: 'client', deposit: 0, installation: 0 });
    await expect(client.service.createCheckoutSessionForEstimate({ estimateId: 1, customAmount: 100, expectedBalance: 8000, user: client.actor }))
      .rejects.toThrow('accept the material details');
    for (const block of ['quote', 'revision', 'refund']) {
      const f = fixture();
      if (block === 'quote') f.estimate.installationJob.quotes[0].status = 'DRAFT';
      if (block === 'revision') f.estimate.materialRevisions = [{ activeSlot: 1 }];
      if (block === 'refund') Object.assign(f.estimate.payments[0], { refundReviewPending: true, refundReviewBaseAmount: decimal(100), netPaidBaseAmount: decimal(150) });
      await expect(manualCustom(f, 100, 9750)).rejects.toThrow('not available');
    }
  });

  it('requires a current signature on the public route even for a partial amount', async () => {
    const f = cardFixture(true);
    await expect(f.service.createCheckoutSessionForPublicToken({ token: 'customer-link', customAmount: 100,
      expectedBalance: 10641.28, agreementId: 'unsigned-agreement' })).rejects.toThrow('sign the current agreement');
    expect(f.createSession).not.toHaveBeenCalled();
  });

  it('uses only the schedule balance on a public link that also has delivery and extra charges', async () => {
    const f = cardFixture(true);
    await manualCustom(f, 5320.64, 10641.28);
    f.estimate.order.deliveries = [{ sequence: 1, status: 'PAYMENT_DUE', total: decimal(150) }];
    f.estimate.order.extraCharges = [{ sequence: 1, status: 'PAYMENT_DUE', total: decimal(25) }];
    // The public wrapper can expose other charges; custom allocation still reads
    // the authoritative installment schedule under the payment lock.
    jest.spyOn(f.service, 'getPublicPaymentContext').mockResolvedValue({ enabled: true, payment: { type: 'DELIVERY', sequence: 1 } } as any);
    await f.checkout(100, 5320.64);
    expect(f.estimate.payments.every(p => p.type === 'INSTALLMENT')).toBe(true);
    expect(f.sessions.get('cs_custom_1').amount_total).toBe(10300);
    await expect(f.checkout(100, 5495.64)).rejects.toThrow('balance changed');
  });
});

describe('Confirmation from the unchanged remeasurement notice', () => {
  it('allows the internal customer to submit for order review from the public link when the deposit covers the first installment', async () => {
    const f = fixture({ mode: 'INTERNAL', installation: 100, material: 300, deposit: 250 });
    const controller = new PaymentsController(f.service);
    const context = await controller.getPublicPaymentContext('customer-link');
    expect(context.payment).toMatchObject({ type: 'INSTALLMENT', sequence: 1, baseAmount: '0.00', advanceOnly: false });
    expect(context.schedule?.requiresOrderReview).toBe(true);
    await controller.createPublicCheckoutSession('customer-link', {
      items: [{ type: PaymentType.INSTALLMENT, sequence: 1 }], expectedBalance: 0,
    });
    expect(f.createSession).toHaveBeenCalledTimes(1);
    expect(f.createSession).toHaveBeenCalledWith(expect.objectContaining({
      line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: 0 }) })],
    }));
    await (f.service as any).processPaidCheckoutSession(f.tx, {
      id: 'cs_simulated', status: 'complete', payment_status: 'no_payment_required', amount_total: 0, currency: 'usd', payment_intent: null,
    });
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(f.estimate.order).toBeNull();
    expect(f.estimate.payments.find(p => p.type === 'INSTALLMENT')).toMatchObject({ status: 'PAID', paymentMethodLabel: 'No payment required' });
    expect(f.intent).not.toHaveBeenCalled();
  });
});
