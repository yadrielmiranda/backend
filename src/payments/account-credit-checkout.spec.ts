import { ConflictException } from '@nestjs/common';
import { PaymentType, Prisma } from '@prisma/client';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { buildPaymentSchedule } from '@/payment-plans/payment-schedule';
import type { CreateCheckoutSessionDto } from './dto/create-checkout-session.dto';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { attachLedgerStore } from './testing/ledger-store';

jest.mock('stripe', () => jest.fn());

const usd = (amount: string | number) => new Prisma.Decimal(amount);
const selection = { estimateId: 1, type: PaymentType.INSTALLMENT, sequences: [1] };
const fulfillmentRevision = 'faf00cb2-ff42-4f6b-af7e-4d50526dd7f2';

// Real selection, pricing, credit, order and webhook handlers. Only the store,
// external notifications and the Stripe client are replaced.
function fixture(available = '42.59') {
  const user = { id: 7, role: { name: 'dealer' }, firstName: 'Owner', lastName: 'Test', email: 'test@example.test' };
  const payments: any[] = [];
  const uses: any[] = [];
  const lot = { id: 'earlier-order', accountId: user.id, estimateId: 81, available: usd(available), frozen: false };
  const estimate: any = {
    id: 1, idUser: 7, number: 'TEST', user, units: 1, status: { name: 'Active' }, order: null,
    fulfillment: { choice: 'PICKUP', revision: fulfillmentRevision },
    dealerModeSnapshot: 'EXTERNAL', installationJob: null, payments, materialRevisions: [], customerCharges: [],
    customerFirstName: 'Example', customerLastName: 'Customer', customerEmail: 'customer@example.test',
    customerPhone: '+13055550111', customerStreet: '1 Example Ave', customerCity: 'Miami', customerState: 'FL',
    customerPostalCode: '33101',
    rateT: usd(70), priceT: usd(100), totalPayable: usd(100), customerPriceT: usd(100),
    customerTotalPayable: usd(100), taxAmount: usd(0), taxRate: usd(0),
    paymentPlanSnapshot: { version: 1, planId: 2, name: 'Full', definition: defaultPlan },
  };
  const matching = (row: any, where: any) => Object.entries(where).every(([key, value]: [string, any]) => {
    if (key === 'idEst_type_sequence') return matching(row, value);
    if (value?.in) return value.in.includes(row[key]);
    if (value?.notIn) return !value.notIn.includes(row[key]);
    if (value?.not !== undefined) return row[key] !== value.not;
    return row[key] === value;
  });
  const readPayment = async ({ where }) => {
    const row = payments.find(p => matching(p, where));
    return row ? { ...row, estimate, order: estimate.order } : null;
  };
  const writePayment = (p: any, data: any) => {
    const update = { ...data };
    if (update.creditApplied?.increment) update.creditApplied = p.creditApplied.add(update.creditApplied.increment);
    if (update.creditReserved != null) update.creditReserved = usd(update.creditReserved);
    if (update.netPaidBaseAmount != null) update.netPaidBaseAmount = usd(update.netPaidBaseAmount);
    return Object.assign(p, update);
  };
  const tx: any = {
    $transaction: jest.fn(async work => work({ ...tx })),
    $queryRaw: jest.fn(async () => [{ id: estimate.id }]),
    estimate: {
      findUnique: async () => estimate, findUniqueOrThrow: async () => estimate, findFirst: async () => estimate,
      update: async ({ data }) => Object.assign(estimate, data, data.statusId === 2 ? { status: { name: 'Ordered' } } : {}),
    },
    creditLot: {
      findMany: jest.fn(async ({ where }) => lot.accountId === where.accountId && lot.estimateId !== where.estimateId.not &&
        lot.available.gt(where.available.gt) && lot.frozen === where.frozen ? [{ ...lot }] : []),
      updateMany: jest.fn(async ({ where, data }) => {
        if (where.id !== lot.id || where.frozen !== lot.frozen || lot.available.lt(where.available.gte)) return { count: 0 };
        lot.available = lot.available.minus(data.available.decrement);
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }) => { lot.available = lot.available.add(data.available.increment); }),
    },
    creditUse: {
      create: async ({ data }) => {
        const item = { id: String(uses.length + 1), stripeSessionId: null, ...data };
        uses.push(item);
        return item;
      },
      findMany: async ({ where }) => uses.filter(row => matching(row, where)),
      updateMany: async ({ where, data }) => {
        const matches = uses.filter(row => matching(row, where));
        matches.forEach(item => Object.assign(item, data));
        return { count: matches.length };
      },
    },
    payment: {
      findUnique: readPayment,
      findMany: async ({ where = {} }) => payments.filter(p => matching(p, where)).map(p => ({ ...p, estimate })),
      upsert: jest.fn(async ({ where, create, update }) => {
        const prior = payments.find(p => matching(p, where));
        if (prior) return writePayment(prior, update);
        const row = writePayment({ id: 40 + payments.length, creditApplied: usd(0), creditReserved: usd(0),
          refundedAmount: usd(0), refundCreditAmount: usd(0), refundReviewBaseAmount: usd(0),
          refundReviewPending: false, stripeSessionId: null }, create);
        payments.push(row);
        return row;
      }),
      update: async ({ where, data }) => writePayment(payments.find(p => matching(p, where)), data),
      updateMany: async ({ where, data }) => {
        const matches = payments.filter(p => matching(p, where));
        matches.forEach(p => writePayment(p, data));
        return { count: matches.length };
      },
    },
    referralAttribution: { findUnique: async () => null },
    estimateAgreement: { findFirst: async () => null },
    installationJob: {
      findUnique: async () => estimate.installationJob,
      update: async ({ data }) => Object.assign(estimate.installationJob, data),
    },
    globalParameter: { findUnique: async ({ where }) => ({ value: usd(where.key === 'CARD_SURCHARGE_PERCENT' ? 0.03 : 0) }) },
    orderSequence: { create: async () => ({ id: 22 }) },
    orderStatus: { findUnique: async () => ({ id: 1, name: 'Pending' }) },
    estimateStatus: { findUnique: async () => ({ id: 2, name: 'Ordered' }),
      upsert: async () => ({ id: 3, name: 'Pending order review' }) },
    order: {
      create: jest.fn(async ({ data }) => {
        estimate.order = { id: 22, ...data, status: { name: 'Pending' }, deliveries: [], extraCharges: [] };
        return estimate.order;
      }),
      findUnique: async () => estimate.order, findUniqueOrThrow: async () => estimate.order,
    },
    eventLog: { create: jest.fn(), findMany: async () => [], createMany: jest.fn() },
  };
  const ledger = attachLedgerStore(tx, () => payments);
  const workflow = new InstallationWorkflowService(tx, {} as never, {} as never, {} as never, {} as never, {} as never);
  jest.spyOn(workflow, 'refreshUnpaidDealerMeasurements').mockResolvedValue(undefined);
  const notifications = { createAndSend: jest.fn(), createAndSendToRoles: jest.fn() };
  const service = new PaymentsService(tx, { get: () => 'test' } as never, workflow, notifications as never);
  const sessions = {
    create: jest.fn(async (_data: any) => ({ id: 'cs_fake', url: '/fake-session' })),
    retrieve: jest.fn(async (): Promise<any> => ({ id: 'cs_fake', url: '/fake-session', status: 'open', payment_status: 'unpaid' })),
    expire: jest.fn(),
  };
  const captured = () => payments.reduce((total, row) => total + Number(row.amount.mul(100)), 0);
  Object.assign(service, { stripe: {
    checkout: { sessions },
    webhooks: { constructEvent: () => ({ type: 'checkout.session.completed', data: { object: {
      id: 'cs_fake', status: 'complete', payment_status: 'paid', currency: 'usd', amount_total: captured(), payment_intent: 'pi_fake',
    } } }) },
    paymentIntents: { retrieve: async () => ({ id: 'pi_fake', status: 'succeeded', latest_charge: {
      id: 'ch_fake', payment_intent: 'pi_fake', paid: true, captured: true, currency: 'usd', amount_captured: captured(),
      payment_method_details: { type: 'card', card: { brand: 'visa' } }, created: 1700000000,
    } }) },
    refunds: { list: async () => ({ data: [], has_more: false }) },
  } });
  const controller = new PaymentsController(service);
  const request = { user } as never;
  const preview = (applyAccountCredit = true) => controller.previewPayment({ ...selection, applyAccountCredit }, request);
  const checkout = (confirmation?: string) =>
    controller.createCheckoutSession({ ...selection, fulfillmentRevision, applyAccountCredit: true, confirmation }, request);
  const webhook = () => service.handleStripeWebhook(Buffer.from('{}'), 'test');
  return { controller, service, user, request, tx, notifications, sessions, lot, estimate, uses, ledger, payments, preview, checkout, webhook };
}

function installationFixture(available = '100') {
  const f = fixture(available);
  f.estimate.installationJob = { id: 3, estimateId: 1, status: 'MATERIAL_PAYMENT_PENDING',
    quotes: [{ status: 'APPROVED', total: usd(50) }], permit: null, appointments: [] };
  f.estimate.fulfillment = null;
  const pay = async (dto: CreateCheckoutSessionDto) => {
    const { confirmation } = await f.controller.previewPayment(dto, f.request);
    return f.controller.createCheckoutSession({ ...dto, confirmation }, f.request);
  };
  return { ...f, pay };
}

function expectCreditReview(f: ReturnType<typeof installationFixture>) {
  expect(f.estimate.status.name).toBe('Pending order review');
  expect(f.estimate.order).toBeNull();
  const { createAndSend, createAndSendToRoles } = f.notifications;
  expect(createAndSend).toHaveBeenCalledTimes(1);
  expect(createAndSend.mock.calls[0][0]).toMatchObject({
    recipientId: f.estimate.idUser, notifyActor: true, dedupeKey: 'estimate:1:order-review:owner',
    actionUrl: '/estimates/1/edit', actionLabel: 'View estimate',
  });
  expect(createAndSendToRoles).toHaveBeenCalledTimes(1);
  const [roles, notice, options] = createAndSendToRoles.mock.calls[0];
  expect(roles).toEqual(['admin']);
  expect(notice).toEqual({
    dedupeKey: 'estimate:1:order-review:credit:admin',
    actionUrl: '/estimates/1/edit', actionLabel: 'Review order',
    message: 'Estimate #TEST is pending order review. The required payment was completed using account credit.',
  });
  expect(options.db).toBe(createAndSend.mock.calls[0][1]);
  expect(options.db).not.toBe(f.tx);
}

describe('Account credit in private checkout', () => {
  it('offers the account credit without spending it, and quotes a surcharge only on the card portion', async () => {
    const f = fixture();
    await expect(f.preview(false)).resolves.toMatchObject({
      accountCreditAvailable: '42.59', baseAmount: '100.00', surchargeAmount: '3.00', totalAmount: '103.00',
    });
    await expect(f.preview()).resolves.toMatchObject({
      amountBeforeCredit: '100.00', accountCreditApplied: '42.59', baseAmount: '57.41',
      surchargeAmount: '1.72', totalAmount: '59.13', items: [{ baseAmount: '100.00', remaining: '0.00' }],
    });
    expect(f.uses).toHaveLength(0);
    expect(f.payments).toHaveLength(0);
    expect(f.lot.available.toFixed(2)).toBe('42.59');
  });

  it('retains the unused credit when the residual charge would be below the card minimum', async () => {
    const f = fixture('99.99');
    const quote = await f.preview();
    expect(quote).toMatchObject({ amountBeforeCredit: '100.00', accountCreditApplied: '99.50',
      baseAmount: '0.50', surchargeAmount: '0.02', totalAmount: '0.52' });
    await f.checkout(quote.confirmation);
    expect(f.sessions.create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(52);
    expect(f.lot.available.toFixed(2)).toBe('0.49');
    await f.webhook();
    expect(f.uses).toMatchObject([{ status: 'APPLIED' }]);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '100.00', balance: '0.00' });
  });

  it.each([0.49, 0.50])('does not offer unusable partial credit for a $%s payment', async customAmount => {
    const f = fixture('0.30');
    const dto = { estimateId: 1, type: PaymentType.INSTALLMENT, expectedBalance: 100, customAmount };
    const quote = await f.controller.previewPayment(dto, f.request);
    expect(Number(quote.accountCreditAvailable ?? 0)).toBe(0);
    await expect(f.controller.previewPayment({ ...dto, applyAccountCredit: true }, f.request))
      .rejects.toThrow(ConflictException);
    f.lot.available = usd(customAmount);
    await expect(f.controller.previewPayment({ ...dto, applyAccountCredit: true }, f.request))
      .resolves.toMatchObject({ accountCreditApplied: customAmount.toFixed(2), totalAmount: '0.00' });
  });

  it('rejects a missing or stale confirmation and a credit already spent by another checkout', async () => {
    const f = fixture();
    await expect(f.checkout()).rejects.toThrow(ConflictException);
    await expect(f.checkout((await f.preview(false)).confirmation)).rejects.toThrow(ConflictException);
    const { confirmation } = await f.preview();
    f.lot.available = usd(10);
    await expect(f.checkout(confirmation)).rejects.toThrow(ConflictException);
    f.lot.available = usd(0);
    await expect(f.checkout(confirmation)).rejects.toThrow(ConflictException);
    expect(f.uses).toHaveLength(0);
    expect(f.sessions.create).not.toHaveBeenCalled();
  });

  it('refuses a reservation if a concurrent checkout wins the conditional debit', async () => {
    const f = fixture();
    const { confirmation } = await f.preview();
    f.tx.creditLot.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(f.checkout(confirmation)).rejects.toThrow(ConflictException);
    expect(f.uses).toHaveLength(0);
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.tx.order.create).not.toHaveBeenCalled();
  });

  it('keeps unavailable, unrelated and originating-project balances out of the quote', async () => {
    for (const change of [{ frozen: true }, { estimateId: 1 }, { accountId: 8 }]) {
      const f = fixture();
      Object.assign(f.lot, change);
      await expect(f.preview(false)).resolves.not.toHaveProperty('accountCreditAvailable');
      await expect(f.preview()).rejects.toThrow(ConflictException);
    }
  });

  it('does not offer account credit on manual or customer-link payments', async () => {
    const f = fixture();
    await expect(f.controller.previewPayment({ ...selection, manual: true },
      { user: { id: 9, role: { name: 'admin' } } } as never)).resolves.not.toHaveProperty('accountCreditAvailable');
    Object.assign(f.estimate, { dealerModeSnapshot: 'INTERNAL', publicTokenEnabled: true, publicToken: 'test-link' });
    await expect(f.preview()).rejects.toThrow(ConflictException);
    const publicQuote = await f.controller.previewPublicPayment('test-link', {
      items: [{ type: PaymentType.INSTALLMENT, sequence: 1 }], expectedBalance: 100,
    });
    expect(publicQuote).not.toHaveProperty('accountCreditAvailable');
    expect(publicQuote).not.toHaveProperty('accountCreditApplied');
    expect(f.tx.creditLot.findMany).not.toHaveBeenCalled();
  });

  it('keeps the material acceptance and pickup gates on a fully covered client purchase', async () => {
    const f = fixture('120');
    f.user.role.name = 'client';
    f.estimate.dealerModeSnapshot = null;
    const { confirmation } = await f.preview();
    await expect(f.checkout(confirmation)).rejects.toThrow('accept the material');
    await expect(f.controller.createCheckoutSession({ ...selection, materialAccepted: true, applyAccountCredit: true,
      confirmation }, f.request)).rejects.toThrow(ConflictException);
    expect(f.uses).toHaveLength(0);
    expect(f.sessions.create).not.toHaveBeenCalled();
  });

  it.each([false, true])('creates the normal order once with excess credit (canceled installation: %s)', async canceled => {
    const f = fixture('120');
    if (canceled) f.estimate.installationJob = { id: 3, status: 'CANCELED' };
    const quote = await f.preview();
    expect(quote).toMatchObject({ accountCreditApplied: '100.00', totalAmount: '0.00', surchargeAmount: '0.00' });
    await expect(f.checkout(quote.confirmation)).resolves.toMatchObject({ url: expect.stringContaining('/checkout/success?') });
    expect(f.estimate.status.name).toBe('Ordered');
    expect(f.estimate.order.amount.toFixed(2)).toBe('100.00');
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '100.00', balance: '0.00' });
    expect(f.lot.available.toFixed(2)).toBe('20.00');
    expect(f.uses).toMatchObject([{ status: 'APPLIED', stripeSessionId: null }]);
    expect(f.ledger.receipts).toHaveLength(0);
    await expect(f.checkout(quote.confirmation)).rejects.toThrow();
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles.mock.calls[0][1].dedupeKey).toBe('order:22:created:admin');
    expect(f.lot.available.toFixed(2)).toBe('20.00');
    expect(f.sessions.create).not.toHaveBeenCalled();
  });

  it('covers a legacy material purchase without a payment plan', async () => {
    const f = fixture('100');
    f.estimate.paymentPlanSnapshot = null;
    const dto = { estimateId: 1, type: PaymentType.MATERIAL, applyAccountCredit: true };
    const { confirmation } = await f.controller.previewPayment(dto, f.request);
    await f.controller.createCheckoutSession({ ...dto, fulfillmentRevision, confirmation }, f.request);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.estimate.order.amount.toFixed(2)).toBe('100.00');
    expect(f.lot.available.toFixed(2)).toBe('0.00');
    expect(f.sessions.create).not.toHaveBeenCalled();
  });

  it('announces review once when credit covers the initial installment, even after retry and later payment', async () => {
    const f = installationFixture('150');
    const { confirmation } = await f.preview();
    const submit = () => f.controller.createCheckoutSession({ ...selection, applyAccountCredit: true, confirmation }, f.request);
    await submit();
    expectCreditReview(f);
    expect(f.uses).toMatchObject([{ status: 'APPLIED' }]);
    await expect(submit()).rejects.toThrow(ConflictException);
    await f.pay({ estimateId: 1, type: PaymentType.INSTALLMENT, payFullBalance: true, expectedBalance: 50, applyAccountCredit: true });
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('0.00');
    expectCreditReview(f);
    expect(f.ledger.receipts).toHaveLength(0);
    expect(f.sessions.create).not.toHaveBeenCalled();
  });

  it.each(['card', 'credit'])('waits for the last credit payment after a partial %s payment', async source => {
    const f = installationFixture();
    await f.pay({ estimateId: 1, type: PaymentType.INSTALLMENT, customAmount: 40, expectedBalance: 150,
      applyAccountCredit: source === 'credit' });
    if (source === 'card') {
      await f.webhook();
      expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
      expect(f.notifications.createAndSendToRoles.mock.calls[0][1].dedupeKey).toBe('payment:40:received:stripe:ch_fake:admin');
      f.notifications.createAndSendToRoles.mockClear();
    }
    expect(f.estimate.status.name).toBe('Active');
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    await f.pay({ ...selection, applyAccountCredit: true });
    expectCreditReview(f);
    expect(f.ledger.receipts).toHaveLength(source === 'card' ? 1 : 0);
    expect(buildPaymentSchedule(f.estimate)?.balance).toBe('50.00');
  });

  it('sends one review notice for a client covering multiple installments in one checkout', async () => {
    const f = installationFixture('150');
    f.estimate.dealerModeSnapshot = null;
    f.user.role.name = 'client';
    Object.assign(f.user, { phone: '+13055550111', street: '1 Example Ave', city: 'Miami', state: 'FL', postalCode: '33101' });
    await f.pay({ estimateId: 1, type: PaymentType.INSTALLMENT, payFullBalance: true, expectedBalance: 150,
      materialAccepted: true, applyAccountCredit: true });
    expect(f.uses).toMatchObject([{ status: 'APPLIED' }, { status: 'APPLIED' }]);
    expectCreditReview(f);
    expect(f.sessions.create).not.toHaveBeenCalled();
  });

  it('preserves the subdealer owner notice when the parent pays with network account credit', async () => {
    const f = installationFixture();
    const owner = { ...f.user, id: 8, parentDealerId: f.user.id };
    Object.assign(f.estimate, { idUser: owner.id, user: owner, networkBillingPriceT: usd(100),
      dealerNetworkSnapshot: {
        version: 1, payerType: 'ACCOUNT_OWNER', billingAccountId: f.user.id, billingIndex: 0, billingTaxRate: '0',
        nodes: [{ id: f.user.id, mode: 'EXTERNAL' }, { id: owner.id, mode: 'EXTERNAL' }],
        payer: { name: 'Parent', email: f.user.email, phone: null },
      },
    });
    f.tx.user = { findUnique: async ({ where }) => where.id === owner.id ? owner : f.user };
    await f.pay({ ...selection, applyAccountCredit: true });
    expectCreditReview(f);
    expect(f.payments[0].payerName).toBe('Parent');
  });

  it('keeps only the card receipt notice for mixed checkout, even when credit covers the first row', async () => {
    const f = installationFixture();
    await f.pay({ estimateId: 1, type: PaymentType.INSTALLMENT, payFullBalance: true, expectedBalance: 150, applyAccountCredit: true });
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    await f.webhook();
    await f.webhook();
    expect(f.estimate.status.name).toBe('Pending order review');
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles.mock.calls[0][1]).toMatchObject({
      dedupeKey: 'payment:40:received:stripe:ch_fake:admin', actionLabel: 'Review order',
      message: expect.stringContaining('$51.50'),
    });
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
  });

  it('announces review for legacy material paid with account credit on an installation', async () => {
    const f = installationFixture();
    f.estimate.paymentPlanSnapshot = null;
    await f.pay({ estimateId: 1, type: PaymentType.MATERIAL, applyAccountCredit: true });
    expectCreditReview(f);
    expect(f.estimate.installationJob.status).toBe('MATERIAL_PAID');
  });

  it('keeps a credit-only partial installment open and creates the order when the remainder is covered', async () => {
    const f = fixture('100');
    const dto = { estimateId: 1, type: PaymentType.INSTALLMENT, applyAccountCredit: true, customAmount: 40, expectedBalance: 100 };
    const { confirmation } = await f.controller.previewPayment(dto, f.request);
    await f.controller.createCheckoutSession({ ...dto, fulfillmentRevision, confirmation }, f.request);
    expect(f.estimate.order).toBeNull();
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '40.00', balance: '60.00' });
    const remaining = await f.preview();
    expect(remaining).toMatchObject({ accountCreditApplied: '60.00', totalAmount: '0.00' });
    await f.checkout(remaining.confirmation);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.estimate.order.amount.toFixed(2)).toBe('100.00');
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '100.00', balance: '0.00' });
    expect(f.uses).toMatchObject([{ status: 'APPLIED' }, { status: 'APPLIED' }]);
    expect(f.lot.available.toFixed(2)).toBe('0.00');
    expect(f.sessions.create).not.toHaveBeenCalled();
  });

  it('applies account credit before splitting a mixed project charge, without adding cash or card fees for credit', async () => {
    const f = installationFixture('70');
    f.estimate.paymentPlanSnapshot.definition = { ...defaultPlan, withInstallation: [
      { milestone: 'ORDER', basis: 'PROJECT', percent: 50 },
      { milestone: 'INSTALL', basis: 'PROJECT', percent: 50 },
    ] };
    await f.pay({ estimateId: 1, type: PaymentType.INSTALLMENT, applyAccountCredit: true,
      payFullBalance: true, expectedBalance: 150 });
    expect(f.sessions.create.mock.calls[0][0].line_items).toMatchObject([
      { price_data: { unit_amount: 515 } }, { price_data: { unit_amount: 7725 } },
    ]);
    // An older advance attempt may have created the second payment first.
    f.payments.reverse();
    await f.webhook();
    await f.webhook();
    expect(f.uses).toMatchObject([{ status: 'APPLIED' }]);
    expect(f.ledger.receipts.map(row => row.processingCostSnapshot.principalComponents).reverse()).toMatchObject([
      { material: '5.00', installation: '0.00' }, { material: '25.00', installation: '50.00' },
    ]);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '150.00', balance: '0.00' });
  });

  it('preserves full-balance installment allocations when the first installment is fully covered by credit', async () => {
    const f = fixture('70');
    f.estimate.paymentPlanSnapshot.definition = { ...defaultPlan, withoutInstallation: [
      { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
      { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
    ] };
    const dto = { estimateId: 1, type: PaymentType.INSTALLMENT, applyAccountCredit: true, payFullBalance: true, expectedBalance: 100 };
    const quote = await f.controller.previewPayment(dto, f.request);
    expect(quote).toMatchObject({ accountCreditApplied: '70.00', amountBeforeCredit: '100.00', totalAmount: '30.90',
      items: [{ baseAmount: '50.00' }, { baseAmount: '50.00' }] });
    await f.controller.createCheckoutSession({ ...dto, fulfillmentRevision, confirmation: quote.confirmation }, f.request);
    expect(f.sessions.create.mock.calls[0][0].line_items).toMatchObject([{ price_data: { unit_amount: 3090 } }]);
    await f.webhook();
    await f.webhook();
    expect(f.uses).toMatchObject([{ status: 'APPLIED' }, { status: 'APPLIED' }]);
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.estimate.order.amount.toFixed(2)).toBe('50.00');
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '100.00', balance: '0.00' });
  });

  it('reserves once, resumes the same card checkout and consumes only once on a replayed webhook', async () => {
    const f = fixture();
    const { confirmation } = await f.preview();
    await f.checkout(confirmation);
    expect(f.sessions.create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(5913);
    expect(f.uses).toMatchObject([{ status: 'RESERVED', stripeSessionId: 'cs_fake' }]);
    expect(f.estimate.order).toBeNull();
    const saved = await f.preview(false);
    expect(saved).toMatchObject({ checkoutStarted: true, confirmation, accountCreditApplied: '42.59', totalAmount: '59.13' });
    await f.controller.createCheckoutSession({ ...selection, confirmation, fulfillmentRevision }, f.request);
    expect(f.sessions.create).toHaveBeenCalledTimes(1);
    await f.webhook();
    await f.webhook();
    expect(f.uses).toMatchObject([{ status: 'APPLIED' }]);
    expect(f.lot.available.toFixed(2)).toBe('0.00');
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
    expect(f.estimate.order.amount.toFixed(2)).toBe('100.00');
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '100.00', balance: '0.00' });
    expect(f.ledger.receipts).toHaveLength(1);
    expect(f.ledger.receipts[0].baseAmount.toFixed(2)).toBe('57.41');
  });

  it('releases a canceled reservation only once and leaves the original installment due', async () => {
    const f = fixture();
    await f.checkout((await f.preview()).confirmation);
    expect(f.lot.available.toFixed(2)).toBe('0.00');
    const cancel = () => f.controller.cancelCheckoutSession({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1 }, f.request);
    await cancel();
    await cancel();
    expect(f.sessions.expire).toHaveBeenCalledTimes(1);
    expect(f.uses).toMatchObject([{ status: 'RELEASED' }]);
    expect(f.lot.available.toFixed(2)).toBe('42.59');
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '0.00', balance: '100.00' });
    expect(f.estimate.order).toBeNull();
  });

  it('keeps a partial credit payment when the follow-up card payment is canceled', async () => {
    const f = fixture('40');
    const dto = { estimateId: 1, type: PaymentType.INSTALLMENT, applyAccountCredit: true, customAmount: 40, expectedBalance: 100 };
    const { confirmation } = await f.controller.previewPayment(dto, f.request);
    await f.controller.createCheckoutSession({ ...dto, fulfillmentRevision, confirmation }, f.request);
    const paidAt = f.payments[0].paidAt;
    const second = await f.preview(false);
    await f.controller.createCheckoutSession({ ...selection, fulfillmentRevision, confirmation: second.confirmation }, f.request);
    await f.controller.cancelCheckoutSession({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1 }, f.request);
    expect(f.payments[0].paidAt).toEqual(paidAt);
    expect(buildPaymentSchedule(f.estimate)).toMatchObject({ paid: '40.00', balance: '60.00' });
    expect(f.lot.available.toFixed(2)).toBe('0.00');
    expect(f.estimate.order).toBeNull();
  });

  it('consumes a reservation if the card payment completed before a cancellation attempt', async () => {
    const f = fixture();
    await f.checkout((await f.preview()).confirmation);
    f.sessions.retrieve.mockResolvedValueOnce({ id: 'cs_fake', status: 'complete', payment_status: 'paid',
      currency: 'usd', amount_total: 5913, payment_intent: 'pi_fake' });
    await expect(f.controller.cancelCheckoutSession({ estimateId: 1, type: PaymentType.INSTALLMENT, sequence: 1 },
      f.request)).resolves.toMatchObject({ status: 'paid', orderId: 22 });
    expect(f.sessions.expire).not.toHaveBeenCalled();
    expect(f.uses).toMatchObject([{ status: 'APPLIED' }]);
    expect(f.lot.available.toFixed(2)).toBe('0.00');
    expect(f.tx.order.create).toHaveBeenCalledTimes(1);
  });

  it('releases an expired reservation during checkout reconciliation', async () => {
    const f = fixture();
    await f.checkout((await f.preview()).confirmation);
    f.sessions.retrieve.mockResolvedValueOnce({ id: 'cs_fake', status: 'expired', payment_status: 'unpaid' });
    await f.service.reconcilePendingCheckoutSessions();
    await f.service.reconcilePendingCheckoutSessions();
    expect(f.uses).toMatchObject([{ status: 'RELEASED' }]);
    expect(f.lot.available.toFixed(2)).toBe('42.59');
    expect(f.payments[0].status).toBe('EXPIRED');
    expect(f.tx.order.create).not.toHaveBeenCalled();
  });
});
