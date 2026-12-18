import { BadRequestException, ConflictException, HttpException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { PaymentType, Prisma } from '@prisma/client';
import { Socket } from 'node:net';
import { IS_PUBLIC_KEY } from '@/auth/public.decorator';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { withReviewedBalance } from './payment-accounting';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { CreateCheckoutSessionDto, PreviewPaymentDto } from './dto/create-checkout-session.dto';
import { CreatePublicCheckoutSessionDto } from './dto/create-public-checkout-session.dto';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';

jest.mock('stripe', () => jest.fn());

const decimal = (amount: number) => new Prisma.Decimal(amount);
const user = { id: 7, role: { name: 'dealer' } } as const;
const token = 'customer-test';
const fulfillmentRevision = '41a0890a-7419-488b-ba80-6dd1cd2c4c8f';
const installment = { type: PaymentType.INSTALLMENT, sequence: 1 };
const request = { estimateId: 1, user, ...installment };
const publicRequest = { token, items: [installment], expectedBalance: 100.50 };
const custom = { customAmount: 150.50, expectedBalance: 201 };

function savedCheckout(base = 100.50, fee = 1.01) {
  return {
    ...installment, id: 10, idEst: 1, stripeSessionId: 'pending-session', status: 'PENDING',
    baseAmount: decimal(base), surchargePercent: decimal(1), surchargeAmount: decimal(fee),
    amount: decimal(base).plus(fee),
  };
}

function fixture(mode: 'INTERNAL' | 'EXTERNAL' = 'EXTERNAL') {
  const estimate: any = {
    id: 1, idUser: user.id, user, number: 'TEST', units: 1, status: { name: 'Active' },
    order: null, installationJob: null, payments: [], materialRevisions: [], customerCharges: [],
    fulfillment: { choice: 'PICKUP', revision: fulfillmentRevision },
    dealerModeSnapshot: mode, publicTokenEnabled: true, publicToken: token, publicTotalToken: 'total-test',
    totalPayable: decimal(mode === 'INTERNAL' ? 125 : 201), customerTotalPayable: decimal(201),
    paymentPlanSnapshot: { version: 1, planId: 2, name: '50/50', definition: {
      ...defaultPlan, withoutInstallation: [
        { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
      ],
    } },
  };
  const writes = jest.fn();
  const settings = { rate: 0.03 };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
    $transaction: jest.fn(async work => {
      const payments = estimate.payments.map(row => ({ ...row }));
      try {
        return await work(tx);
      } catch (error) {
        // A status update inside a failed transaction would leave the stale checkout on refresh.
        estimate.payments = payments;
        throw error;
      }
    }),
    estimate: {
      findFirst: jest.fn(async ({ where }) => {
        if (!estimate.publicTokenEnabled || (where.dealerModeSnapshot && where.dealerModeSnapshot !== mode)) return null;
        return where.OR?.some(o => o.publicToken === token || o.publicTotalToken === estimate.publicTotalToken)
          ? estimate : null;
      }),
      findUnique: jest.fn(async () => estimate),
      findUniqueOrThrow: jest.fn(async () => estimate),
      update: writes,
    },
    globalParameter: { findUnique: jest.fn(async ({ where }) => ({
      value: decimal(where.key === 'CARD_SURCHARGE_PERCENT' ? settings.rate : 0),
    })) },
    estimateAgreement: { findFirst: jest.fn().mockResolvedValue(null) },
    orderDelivery: { findFirst: jest.fn(async ({ where }) =>
      estimate.order?.deliveries.find(row => row.sequence === where.sequence)) },
    orderExtraCharge: { findFirst: jest.fn(async ({ where }) =>
      estimate.order?.extraCharges.find(row => row.sequence === where.sequence)) },
    installationJob: { update: writes },
    payment: {
      findUnique: jest.fn(async ({ where }) => estimate.payments.find(p =>
        p.type === where.idEst_type_sequence.type && p.sequence === where.idEst_type_sequence.sequence) ?? null),
      findMany: jest.fn(async ({ where }) => estimate.payments.filter(row => row.stripeSessionId === where.stripeSessionId)),
      upsert: jest.fn(async ({ create }) => ({ ...create, id: create.sequence })),
      update: writes,
      updateMany: jest.fn(async ({ where, data }) => {
        const matches = estimate.payments.filter(row => row.stripeSessionId === where.stripeSessionId &&
          (where.idEst == null || row.idEst === where.idEst) &&
          (typeof where.status === 'string' ? where.status === row.status : !where.status?.notIn?.includes(row.status)));
        matches.forEach(row => Object.assign(row, data));
        return { count: matches.length };
      }),
    },
  };
  const workflow = new InstallationWorkflowService(tx as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const service = new PaymentsService(tx as never, { get: () => 'test' } as never, workflow, { createAndSend: writes } as never);
  const sessions = {
    create: jest.fn().mockResolvedValue({ id: 'new-session', url: 'new-checkout' }),
    retrieve: jest.fn().mockResolvedValue({ status: 'open', url: 'existing-checkout' }),
    expire: jest.fn(),
  };
  // Replace the whole client before any checkout call, including unexpected Stripe paths.
  Object.assign(service, { stripe: { checkout: { sessions } } });
  const expectReadOnly = () => {
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(tx.payment.upsert).not.toHaveBeenCalled();
    expect(tx.payment.updateMany).not.toHaveBeenCalled();
    expect(sessions.retrieve).not.toHaveBeenCalled();
    expect(sessions.expire).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
    expect(estimate.paymentPlanSnapshot?.locked).toBeUndefined();
  };
  return { service, controller: new PaymentsController(service), estimate, tx, sessions, settings, expectReadOnly };
}

describe('Payment previews', () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } });
  const blockedNetwork = () => { throw new Error('Network access is disabled in payment preview tests'); };
  beforeEach(() => {
    jest.spyOn(Socket.prototype, 'connect').mockImplementation(blockedNetwork);
    jest.spyOn(globalThis, 'fetch').mockImplementation(blockedNetwork);
  });
  afterEach(() => {
    try {
      expect(Socket.prototype.connect).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('takes the payer from the session and removes client-supplied prices', async () => {
    const f = fixture();
    const dto = await pipe.transform({ ...request, user: { id: 25 }, baseAmount: 1, totalAmount: 1, surchargePercent: 0 },
      { type: 'body', metatype: PreviewPaymentDto });
    expect(dto).toEqual({ estimateId: 1, ...installment });
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, f.controller.previewPayment)).toBeFalsy();
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, f.controller.previewPublicPayment)).toBe(true);
    await expect(f.controller.previewPayment(dto, { user } as never)).resolves.toMatchObject({ totalAmount: '103.52' });
    f.expectReadOnly();
  });

  it('quotes a half cent exactly, then bills the same amount on private checkout', async () => {
    const f = fixture();
    const quote = await f.service.previewPayment(request);
    expect(quote).toMatchObject({
      baseAmount: '100.50', surchargeAmount: '3.02', totalAmount: '103.52',
      checkoutStarted: false, confirmation: expect.any(String),
    });
    f.expectReadOnly();
    await f.service.createCheckoutSessionForEstimate({ ...request, fulfillmentRevision, confirmation: quote.confirmation });
    expect(f.sessions.create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(10352);
  });

  it('rounds once across installments and preserves the selected principal', async () => {
    const f = fixture();
    const quote = await f.service.previewPayment({
      estimateId: 1, type: PaymentType.INSTALLMENT, user, payFullBalance: true, expectedBalance: 201,
    });
    expect(quote).toMatchObject({
      baseAmount: '201.00', surchargeAmount: '6.03', totalAmount: '207.03',
      items: [{ ...installment, baseAmount: '100.50' }, { ...installment, sequence: 2, baseAmount: '100.50' }],
    });
    f.expectReadOnly();
  });

  it.each(['EXTERNAL', 'INTERNAL'] as const)('reads the %s checkout inputs once per multi-installment preview', async mode => {
    const f = fixture(mode);
    const preview = async () => mode === 'INTERNAL'
      ? (await f.service.getPublicPaymentContext(token)).payments!.map(option => option.quote)
      : [await f.service.previewPayment({ estimateId: 1, user, type: PaymentType.INSTALLMENT, ...custom })];
    const expectReads = (count: number) => {
      const estimates = f.tx.estimate.findUnique.mock.calls as unknown as Array<[{ include?: { fulfillment?: boolean } }]>;
      expect(estimates.filter(([args]) => args.include?.fulfillment)).toHaveLength(count);
      expect(f.tx.estimate.findUniqueOrThrow).toHaveBeenCalledTimes(count);
      expect(f.tx.globalParameter.findUnique.mock.calls.filter(([args]) => args.where.key === 'CARD_SURCHARGE_PERCENT'))
        .toHaveLength(count);
    };
    const quotes = await preview();
    expect(quotes.flatMap(quote => quote.items)).toHaveLength(2);
    expect(quotes[0].surchargePercent).toBe('3.0000');
    expectReads(1);
    f.settings.rate = 0.04;
    expect((await preview())[0].surchargePercent).toBe('4.0000');
    expectReads(2);
    f.expectReadOnly();
  });

  it.each(['EXTERNAL', 'INTERNAL'] as const)('allocates a partial payment without locking %s terms', async mode => {
    const f = fixture(mode);
    const quote = mode === 'INTERNAL'
      ? await f.service.previewPublicPayment({ token, ...custom })
      : await f.service.previewPayment({ estimateId: 1, user, type: PaymentType.INSTALLMENT, ...custom });
    expect(quote).toMatchObject({
      baseAmount: '150.50', surchargeAmount: '4.52', totalAmount: '155.02',
      items: [
        { ...installment, baseAmount: '100.50', remaining: '0.00' },
        { ...installment, sequence: 2, baseAmount: '50.00', remaining: '50.50' },
      ],
    });
    f.expectReadOnly();
  });

  it.each([token, 'total-test'])('quotes only the customer price on public link %s', async publicToken => {
    const f = fixture('INTERNAL');
    const context = await f.service.getPublicPaymentContext(publicToken);
    const input = { ...publicRequest, token: publicToken };
    const quote = await f.service.previewPublicPayment(input);
    expect(quote).toMatchObject({ baseAmount: '100.50', surchargeAmount: '3.02', totalAmount: '103.52' });
    expect(context.payment?.quote).toEqual(quote);
    expect(presentApiResponse(context).payment.quote).toEqual(quote);
    expect(presentApiResponse(quote)).toEqual(quote);
    expect(JSON.stringify(quote)).not.toMatch(/totalPayable|125\.00|markup|dealer|stripeSessionId|customer-test/i);
    f.expectReadOnly();
    await f.service.createCheckoutSessionForPublicToken({ ...input, fulfillmentRevision, confirmation: quote.confirmation });
    expect(f.sessions.create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(10352);
  });

  it('keeps delivery and extras outside the public project balance even when both can be paid', async () => {
    const f = fixture('INTERNAL');
    f.estimate.status.name = 'Ordered';
    f.estimate.installationJob = {
      id: 3, status: 'COMPLETED', quotes: [{ version: 1, status: 'APPROVED', total: decimal(250) }],
    };
    f.estimate.order = {
      id: 2, status: { name: 'Delivered' },
      deliveries: [{ sequence: 1, type: 'STANDARD', status: 'PAYMENT_DUE', total: decimal(150) }],
      extraCharges: [{ sequence: 1, status: 'PAYMENT_DUE', total: decimal(25) }],
    };
    const options = await f.service.getPublicPaymentContext(token);
    expect(options.fullBalance?.amount).toBe('626.00');
    expect(options.schedule?.fullBalance?.amount).toBe('451.00');
    expect(options.projectFullBalance?.amount).toBe('451.00');
    const project = await f.service.previewPublicPayment({ token, customAmount: 451, expectedBalance: 451 });
    expect(project.totalAmount).toBe('464.53');
    expect(project.items.every(row => row.type === 'INSTALLMENT')).toBe(true);
    const items = [{ type: PaymentType.DELIVERY, sequence: 1 }, { type: PaymentType.EXTRA, sequence: 1 }];
    await expect(f.service.previewPublicPayment({ token, items, expectedBalance: 175 }))
      .resolves.toMatchObject({ baseAmount: '175.00', surchargeAmount: '5.25', totalAmount: '180.25' });
    f.expectReadOnly();
  });

  it('uses only the reviewed refund balance for legacy material', async () => {
    const f = fixture();
    f.estimate.paymentPlanSnapshot = null;
    f.estimate.payments.push({
      type: 'MATERIAL', sequence: 1, status: 'REFUNDED', baseAmount: decimal(201), originalBaseAmount: decimal(201),
      netPaidBaseAmount: decimal(100), refundedAmount: decimal(101), refundCreditAmount: decimal(25),
      amount: decimal(203.01), surchargeAmount: decimal(2.01), surchargePercent: decimal(1),
    });
    const input = { ...request, type: PaymentType.MATERIAL };
    expect(withReviewedBalance(f.estimate.payments[0]).hasReviewedBalance).toBe(true);
    expect(withReviewedBalance({ ...f.estimate.payments[0], refundCreditAmount: decimal(101) }).hasReviewedBalance).toBe(false);
    await expect(f.service.previewPayment(input)).resolves.toMatchObject({
      checkoutStarted: false, baseAmount: '76.00', surchargeAmount: '2.28', totalAmount: '78.28',
    });
    f.estimate.payments[0].refundReviewPending = true;
    expect(withReviewedBalance(f.estimate.payments[0]).hasReviewedBalance).toBe(false);
    await expect(f.service.previewPayment(input)).rejects.toBeInstanceOf(ConflictException);
    f.expectReadOnly();
  });

  it('previews the installation deposit without accepting terms or changing the quote', async () => {
    const f = fixture('INTERNAL');
    f.estimate.installationJob = {
      id: 3, status: 'DEPOSIT_PAYMENT_PENDING', quotes: [{ version: 1, status: 'DRAFT', total: decimal(550) }],
      depositAmountSnapshot: decimal(250), depositTermsAcceptedAt: null,
    };
    const items = [{ type: PaymentType.INSTALLATION_DEPOSIT, sequence: 1 }];
    const quote = await f.service.previewPublicPayment({ token, items, expectedBalance: 250 });
    expect(quote).toMatchObject({ baseAmount: '250.00', surchargeAmount: '7.50', totalAmount: '257.50' });
    expect(f.estimate.installationJob.depositTermsAcceptedAt).toBeNull();
    expect(f.estimate.installationJob.quotes[0].status).toBe('DRAFT');
    f.expectReadOnly();
  });

  it('quotes the billing account share and rejects access from a different owner', async () => {
    const f = fixture();
    f.estimate.dealerNetworkSnapshot = {
      version: 1, payerType: 'ACCOUNT_OWNER', billingIndex: 0, billingAccountId: 9,
      nodes: [{ id: 9 }, { id: user.id }], billingTaxRate: '0',
    };
    f.estimate.networkBillingPriceT = decimal(160);
    const detail = { estimate: f.estimate, legacyPaymentSummary: { installationBalance: '84.00' } };
    expect(presentApiResponse(detail, user).legacyPaymentSummary).toBeUndefined();
    expect(presentApiResponse(detail, { ...user, id: 9 }).legacyPaymentSummary).toEqual(detail.legacyPaymentSummary);
    await expect(f.service.previewPayment(request)).rejects.toBeInstanceOf(NotFoundException);
    await expect(f.service.previewPayment({ ...request, user: { ...user, id: 9 } }))
      .resolves.toMatchObject({ baseAmount: '80.00', totalAmount: '82.40' });
    f.expectReadOnly();
  });

  it('keeps internal dealer card access separate from manual collections', async () => {
    const f = fixture('INTERNAL');
    await expect(f.service.previewPayment(request)).rejects.toBeInstanceOf(HttpException);
    await expect(f.service.previewPayment({ ...request, manual: true, user: { ...user, id: 8 } }))
      .rejects.toBeInstanceOf(HttpException);
    await expect(f.service.previewPayment({ ...request, manual: true }))
      .resolves.toMatchObject({ baseAmount: '100.50', surchargeAmount: '0.00', totalAmount: '100.50' });
    f.expectReadOnly();
  });

  it('keeps the internal dealer amount visible for a pending customer link without accepting an expired manual payment', async () => {
    const f = fixture('INTERNAL');
    f.estimate.expiresAt = new Date(0);
    f.estimate.payments.push(savedCheckout());
    await expect(f.service.previewPayment({ ...request, manual: true })).resolves.toMatchObject({
      baseAmount: '100.50', totalAmount: '100.50', surchargeAmount: '0.00', checkoutStarted: false,
    });
    await expect(f.service.recordManualPayment({
      ...request, actor: user, confirmedAmountCents: 10050, confirmedItems: [{ sequence: 1, amountCents: 10050 }],
      method: 'CASH', fundsVerified: true, reference: 'test receipt',
    })).rejects.toMatchObject({ response: { code: 'ESTIMATE_EXPIRED' } });
    f.expectReadOnly();
  });

  it('allows the client to preview a card charge and only an admin to preview its manual collection', async () => {
    const f = fixture();
    const client = { id: user.id, role: { name: 'client' } } as const;
    f.estimate.user = client;
    f.estimate.dealerModeSnapshot = null;
    await expect(f.service.previewPayment({ ...request, user: client })).resolves.toMatchObject({ totalAmount: '103.52' });
    await expect(f.service.previewPayment({ ...request, manual: true, user: client })).rejects.toBeInstanceOf(HttpException);
    await expect(f.service.previewPayment({ ...request, manual: true, user: { id: 1, role: { name: 'operator' } } }))
      .rejects.toBeInstanceOf(HttpException);
    await expect(f.service.previewPayment({ ...request, manual: true, user: { id: 1, role: { name: 'admin' } } }))
      .resolves.toMatchObject({ totalAmount: '100.50', surchargeAmount: '0.00' });
    f.expectReadOnly();
  });

  it('rejects external, invalid and disabled public links', async () => {
    const external = fixture();
    await expect(external.service.previewPublicPayment(publicRequest)).rejects.toBeInstanceOf(HttpException);
    external.expectReadOnly();
    const f = fixture('INTERNAL');
    await expect(f.service.previewPublicPayment({ ...publicRequest, token: 'unrelated' })).rejects.toBeInstanceOf(HttpException);
    f.estimate.publicTokenEnabled = false;
    await expect(f.service.previewPublicPayment(publicRequest)).rejects.toBeInstanceOf(HttpException);
    f.expectReadOnly();
  });

  it('rejects unavailable installments, stale balances and amounts exceeding the schedule', async () => {
    const f = fixture();
    const input = { estimateId: 1, user, type: PaymentType.INSTALLMENT, ...custom };
    await expect(f.service.previewPayment({ ...request, sequence: 42 })).rejects.toBeInstanceOf(ConflictException);
    await expect(f.service.previewPayment({ ...input, expectedBalance: 200 })).rejects.toBeInstanceOf(ConflictException);
    await expect(f.service.previewPayment({ ...input, customAmount: 202 })).rejects.toBeInstanceOf(BadRequestException);
    f.estimate.status.name = 'Canceled';
    await expect(f.service.previewPayment(request)).rejects.toBeInstanceOf(HttpException);
    f.expectReadOnly();
  });

  it('with an expired estimate resumes only the exact partial installment already in progress', async () => {
    const f = fixture();
    f.estimate.expiresAt = new Date(0);
    f.estimate.payments.push(savedCheckout(20, 0.20));
    const resume = { estimateId: 1, user, type: PaymentType.INSTALLMENT, resumeSequence: 1 };
    await expect(f.service.previewPayment(request)).rejects.toMatchObject({ response: { code: 'ESTIMATE_EXPIRED' } });
    await expect(f.service.previewPayment({ ...resume, resumeSequence: 2 })).rejects.toBeInstanceOf(ConflictException);
    await expect(f.service.previewPayment(resume)).resolves.toMatchObject({
      checkoutStarted: true, baseAmount: '20.00', totalAmount: '20.20',
      items: [{ ...installment, remaining: '80.50' }],
    });
    f.expectReadOnly();
  });

  it.each(['EXTERNAL', 'INTERNAL'] as const)('clears only the verified expired session on an expired %s estimate', async mode => {
    const f = fixture(mode);
    f.estimate.expiresAt = new Date(0);
    f.settings.rate = 0.01;
    f.estimate.payments.push(savedCheckout(), { ...savedCheckout(), type: PaymentType.EXTRA, stripeSessionId: 'other' });
    f.sessions.retrieve.mockResolvedValue({ status: 'expired' });
    const quote = mode === 'INTERNAL' ? await f.service.previewPublicPayment(publicRequest) : await f.service.previewPayment(request);
    const confirmation = { confirmation: quote.confirmation, fulfillmentRevision };
    const result = mode === 'INTERNAL'
      ? f.service.createCheckoutSessionForPublicToken({ ...publicRequest, ...confirmation })
      : f.service.createCheckoutSessionForEstimate({ ...request, ...confirmation });
    await expect(result).rejects.toMatchObject({ response: { code: 'ESTIMATE_EXPIRED' } });
    expect(f.estimate.payments[0]).toMatchObject({ stripeSessionId: null, status: 'EXPIRED' });
    expect(f.estimate.payments[1]).toMatchObject({ stripeSessionId: 'other', status: 'PENDING' });
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.sessions.expire).not.toHaveBeenCalled();
  });

  it.each(['EXTERNAL', 'INTERNAL'] as const)('uses the full %s principal and zero surcharge when configured at zero', async mode => {
    const f = fixture(mode);
    f.settings.rate = 0;
    const amount = { customAmount: 201, expectedBalance: 201 };
    const quote = mode === 'INTERNAL'
      ? await f.service.previewPublicPayment({ token, ...amount })
      : await f.service.previewPayment({ estimateId: 1, user, type: PaymentType.INSTALLMENT, ...amount });
    expect(quote).toMatchObject({ baseAmount: '201.00', surchargeAmount: '0.00', totalAmount: '201.00' });
    expect(quote.items.map(row => row.baseAmount)).toEqual(['100.50', '100.50']);
    f.expectReadOnly();
  });

  it.each(['EXTERNAL', 'INTERNAL'] as const)('preserves the %s pending session fee when the rate changes', async mode => {
    const f = fixture(mode);
    f.estimate.payments.push(savedCheckout());
    const quote = mode === 'INTERNAL' ? await f.service.previewPublicPayment(publicRequest) : await f.service.previewPayment(request);
    expect(quote).toMatchObject({ checkoutStarted: true, baseAmount: '100.50', surchargeAmount: '1.01', totalAmount: '101.51' });
    f.expectReadOnly();
    const confirmation = { confirmation: quote.confirmation, fulfillmentRevision };
    const result = mode === 'INTERNAL'
      ? await f.service.createCheckoutSessionForPublicToken({ ...publicRequest, ...confirmation })
      : await f.service.createCheckoutSessionForEstimate({ ...request, ...confirmation });
    expect(result.url).toBe('existing-checkout');
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.sessions.expire).not.toHaveBeenCalled();
  });

  it.each(['EXTERNAL', 'INTERNAL'] as const)('requires a new review before %s checkout if only the rate changed', async mode => {
    const f = fixture(mode);
    const req = { user } as never;
    const quote = mode === 'INTERNAL'
      ? await f.controller.previewPublicPayment(token, publicRequest)
      : await f.controller.previewPayment(request, req);
    f.settings.rate = 0.04;
    const dto = await pipe.transform({
      ...(mode === 'INTERNAL' ? publicRequest : request), confirmation: quote.confirmation, fulfillmentRevision,
    }, { type: 'body', metatype: mode === 'INTERNAL' ? CreatePublicCheckoutSessionDto : CreateCheckoutSessionDto });
    const result = mode === 'INTERNAL'
      ? f.controller.createPublicCheckoutSession(token, dto)
      : f.controller.createCheckoutSession(dto, req);
    await expect(result).rejects.toMatchObject({ response: { code: 'PAYMENT_QUOTE_CHANGED' } });
    expect(f.tx.payment.upsert).not.toHaveBeenCalled();
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.sessions.expire).not.toHaveBeenCalled();
  });

  it('leaves an unrelated amount in flight when its replacement quote has changed', async () => {
    const f = fixture();
    f.estimate.payments.push(savedCheckout(20, 0.20));
    const quote = await f.service.previewPayment(request);
    expect(quote).toMatchObject({ checkoutStarted: false, totalAmount: '103.52' });
    f.expectReadOnly();
    f.settings.rate = 0.04;
    await expect(f.service.createCheckoutSessionForEstimate({ ...request, fulfillmentRevision, confirmation: quote.confirmation }))
      .rejects.toMatchObject({ response: { code: 'PAYMENT_QUOTE_CHANGED' } });
    expect(f.sessions.expire).not.toHaveBeenCalled();
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.tx.payment.upsert).not.toHaveBeenCalled();
  });

  it.each(['EXTERNAL', 'INTERNAL', 'LEGACY'] as const)('clears a stale %s session even when the updated fee needs confirmation', async mode => {
    const f = fixture(mode === 'INTERNAL' ? 'INTERNAL' : 'EXTERNAL');
    const input = mode === 'LEGACY' ? { ...request, type: PaymentType.MATERIAL } : request;
    if (mode === 'LEGACY') f.estimate.paymentPlanSnapshot = null;
    f.estimate.payments.push({ ...savedCheckout(), type: input.type });
    f.sessions.retrieve.mockResolvedValue({ id: 'pending-session', status: 'expired', payment_status: 'unpaid' });
    const preview = () => mode === 'INTERNAL'
      ? f.service.previewPublicPayment(publicRequest)
      : f.service.previewPayment(input);
    const original = await preview();
    expect(original).toMatchObject({ checkoutStarted: true, totalAmount: '101.51' });
    f.expectReadOnly();
    const confirmation = { confirmation: original.confirmation, fulfillmentRevision };
    const result = mode === 'INTERNAL'
      ? f.service.createCheckoutSessionForPublicToken({ ...publicRequest, ...confirmation })
      : f.service.createCheckoutSessionForEstimate({ ...input, ...confirmation });
    await expect(result).rejects.toMatchObject({ response: { code: 'PAYMENT_QUOTE_CHANGED' } });
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.sessions.expire).not.toHaveBeenCalled();
    expect(f.tx.payment.upsert).not.toHaveBeenCalled();
    expect(f.estimate.payments[0]).toMatchObject({ status: 'EXPIRED', stripeSessionId: null });
    const refreshed = await preview();
    expect(refreshed).toMatchObject({ checkoutStarted: false, totalAmount: mode === 'LEGACY' ? '207.03' : '103.52' });
    expect(refreshed.confirmation).not.toBe(original.confirmation);
  });
});
