import { getCheckoutPaymentContext } from '@/installation/checkout-payment-context';
import { Prisma } from '@prisma/client';
import { getAgreementPaymentRequirement } from '@/contracts/agreement-payment';
import { readInstallmentNoticeEligibility } from './installment-notice-eligibility';

jest.mock('@/contracts/agreement-payment', () => ({ getAgreementPaymentRequirement: jest.fn() }));

const dec = (n: number) => new Prisma.Decimal(n);
function fixture() {
  const estimate = {
    id: 4, number: 'E100', idUser: 12, dealerModeSnapshot: 'EXTERNAL', units: 1,
    networkBillingPriceT: null, dealerNetworkSnapshot: null,
    priceT: dec(900), totalPayable: dec(900), customerTotalPayable: dec(1500), customerPriceT: dec(1500),
    order: { id: 31, number: 'O901', status: { name: 'In production' }, deliveries: [], extraCharges: [] },
    installationJob: null, user: { id: 12, role: { name: 'dealer' }, dealerMode: 'EXTERNAL', isActive: true },
    status: { name: 'Ordered' }, customerCharges: [], materialRevisions: [],
    payments: [{ type: 'INSTALLMENT', sequence: 1, baseAmount: dec(450), status: 'PAID' }],
    paymentPlanSnapshot: { version: 1, name: 'Two installments', definition: {
      withoutInstallation: [{ milestone: 'ORDER', basis: 'MATERIAL', percent: 50 }, { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 }],
      withInstallation: [{ milestone: 'ORDER', basis: 'PROJECT', percent: 50 }, { milestone: 'INSTALL', basis: 'PROJECT', percent: 50 }],
    } },
    publicTokenEnabled: true, publicToken: null,
  };
  const tx = {
    estimate: { findUnique: jest.fn(async () => estimate), findUniqueOrThrow: jest.fn(async () => estimate) },
    estimateAgreement: { findFirst: jest.fn(async () => null) },
    user: { findUnique: jest.fn(async ({ where }) => where.id === 5
      ? { id: 5, role: { name: 'dealer' }, isActive: true }
      : { parentDealerId: 5, parentDealer: null }) },
    globalParameter: { findUnique: jest.fn(async () => ({ value: dec(0) })) },
    piece: { findMany: jest.fn() },
    orderExtraCharge: { findFirst: jest.fn() }, orderDelivery: { findFirst: jest.fn() },
  };
  return { estimate: estimate as any, tx, read: () => readInstallmentNoticeEligibility(tx as any, 4) };
}

describe('payable installment snapshots', () => {
  it('reads only once an order exists and compares the pre-order state only on explicit request', async () => {
    const { estimate, tx, read } = fixture();
    estimate.order = null;
    estimate.payments = [];
    estimate.status.name = 'Active';
    expect(await read()).toBeNull();
    expect(tx.globalParameter.findUnique).not.toHaveBeenCalled();
    const before = await readInstallmentNoticeEligibility(tx as any, 4, [], { includePreOrder: true });
    expect(before?.installments.map(row => row.key)).toEqual(['installment:1']);
  });

  it('uses only due principal, respects advances and partials, excludes pending payments, reviews and revisions', async () => {
    const { estimate, tx, read } = fixture();
    expect((await read())?.installments).toEqual([]);
    estimate.order.status.name = 'Awaiting release';
    const second = { key: 'installment:2', amount: '450.00' };
    expect((await read())?.installments).toEqual([expect.objectContaining(second)]);
    estimate.payments.push({ type: 'INSTALLMENT', sequence: 2, baseAmount: dec(50), status: 'PENDING', stripeSessionId: 'fixture' });
    expect((await read())?.installments).toEqual([]);
    const beforePaid = await readInstallmentNoticeEligibility(tx as any, 4, [{ type: 'INSTALLMENT', sequence: 2 }]);
    expect(beforePaid?.installments).toEqual([expect.objectContaining(second)]);
    Object.assign(estimate.payments[1], { status: 'PAID', originalBaseAmount: dec(450), netPaidBaseAmount: dec(50) });
    expect((await read())?.installments[0].amount).toBe('400.00');
    estimate.payments[1].refundReviewPending = true;
    expect((await read())?.installments).toEqual([]);
    estimate.payments.pop();
    estimate.materialRevisions = [{ id: 2 }];
    expect((await read())?.installments).toEqual([]);
    estimate.materialRevisions = [];
    estimate.payments.push({ type: 'INSTALLMENT', sequence: 2, status: 'PAID', baseAmount: dec(450) });
    expect((await read())?.installments).toEqual([]);
  });

  it('notifies the installment behind Pay next when two rows are due at the same time', async () => {
    const { estimate, read } = fixture();
    estimate.order.status.name = 'Awaiting release';
    estimate.payments = [];
    expect((await read())?.installments.map(row => row.key)).toEqual(['installment:1']);
    estimate.payments.push({ type: 'INSTALLMENT', sequence: 1, status: 'PAID', baseAmount: dec(450) });
    expect((await read())?.installments.map(row => row.key)).toEqual(['installment:2']);
  });

  it('resolves the historical billing parent and its own price, and checks current access', async () => {
    const { estimate, tx, read } = fixture();
    estimate.order.status.name = 'Awaiting release';
    estimate.networkBillingPriceT = dec(400);
    estimate.dealerNetworkSnapshot = {
      version: 1, payerType: 'ACCOUNT_OWNER', billingIndex: 0, billingAccountId: 5, billingTaxRate: '0',
      nodes: [{ id: 5, mode: 'EXTERNAL' }, { id: 12, mode: 'EXTERNAL' }],
      payer: { email: 'irrelevant@fixture.test' },
    };
    Object.assign(estimate.payments[0], { baseAmount: dec(200), payerEmail: 'other@fixture.test' });
    expect(await read()).toMatchObject({ recipientId: 5, ownerId: 12, shareWithCustomer: false,
      actionUrl: '/orders/31#estimate-payment', installments: [{ key: 'installment:2', amount: '200.00' }] });
    tx.user.findUnique.mockImplementation(async ({ where }) => where.id === 5
      ? { id: 5, role: { name: 'dealer' }, isActive: true } : { parentDealerId: 99, parentDealer: null });
    expect(await read()).toBeNull();
    estimate.dealerNetworkSnapshot.billingAccountId = 99;
    expect(await read()).toBeNull();
  });

  it.each([
    { billingTaxRate: undefined }, { billingTaxRate: 'invalid' }, { billingTaxRate: 'NaN' }, { billingTaxRate: '1.01' },
    { payerType: 'CUSTOMER' }, { billingIndex: 1, billingAccountId: 12 }, { payer: null },
  ])('skips malformed billing data without breaking the operational update (%j)', async invalid => {
    const { estimate, read } = fixture();
    estimate.networkBillingPriceT = dec(400);
    estimate.dealerNetworkSnapshot = { version: 1, payerType: 'ACCOUNT_OWNER', billingIndex: 0, billingAccountId: 5,
      payer: { name: 'Parent', email: null, phone: null }, billingTaxRate: '0',
      nodes: [{ id: 5, mode: 'EXTERNAL' }, { id: 12, mode: 'EXTERNAL' }], ...invalid };
    expect(await read()).toBeNull();
  });

  it('addresses the internal dealer for customer payments and waits for the current agreement', async () => {
    const { estimate, read } = fixture();
    estimate.dealerModeSnapshot = 'INTERNAL';
    estimate.user.dealerMode = 'INTERNAL';
    estimate.order.status.name = 'Awaiting release';
    estimate.payments[0].baseAmount = dec(750);
    expect(await read()).toMatchObject({ recipientId: 12, shareWithCustomer: true,
      installments: [{ key: 'installment:2', amount: '750.00' }] });
    estimate.publicToken = 'fixture-token';
    const agreement = jest.mocked(getAgreementPaymentRequirement);
    agreement.mockResolvedValue({ required: true, satisfied: false, signingUrl: null });
    expect((await read())?.installments).toEqual([]);
    agreement.mockResolvedValue({ required: true, satisfied: true, signingUrl: null });
    expect((await read())?.installments).toHaveLength(1);
  });

  it('matches the legacy installation checkout and both additional order charge contexts', async () => {
    const { estimate, tx, read } = fixture();
    estimate.order.status.name = 'Preparing for pickup';
    estimate.paymentPlanSnapshot = null;
    estimate.installationJob = { id: 41, status: 'INSTALLATION_PAYMENT_PENDING', quotes: [{ status: 'APPROVED', total: dec(300), version: 3 }] };
    estimate.payments = [{ type: 'INSTALLATION_DEPOSIT', installationJobId: 41, status: 'PAID', baseAmount: dec(70), sequence: 1 }];
    estimate.order.deliveries = [{ id: 1, sequence: 5, status: 'PAYMENT_DUE', total: dec(30) }];
    estimate.order.extraCharges = [{ id: 2, sequence: 2, status: 'PAYMENT_DUE', total: dec(40) }];
    tx.orderDelivery.findFirst.mockResolvedValue(estimate.order.deliveries[0]);
    tx.orderExtraCharge.findFirst.mockResolvedValue(estimate.order.extraCharges[0]);
    const additional = '/orders/31#order-additional-payments';
    expect((await read())?.installments).toEqual([
      expect.objectContaining({ key: 'installation:3', amount: '230.00', actionUrl: additional }),
      expect.objectContaining({ key: 'delivery:5', amount: '30.00', actionUrl: additional }),
    ]);
    estimate.payments.push({ type: 'INSTALLATION', installationJobId: 41, status: 'PAID', baseAmount: dec(230), sequence: 3 });
    expect((await read())?.installments).toEqual([
      expect.objectContaining({ key: 'delivery:5', amount: '30.00', actionUrl: additional }),
      expect.objectContaining({ key: 'extra:2', amount: '40.00', actionUrl: additional }),
    ]);
  });
  describe('the first order step after unchanged remeasurement', () => {
    function project() {
      const f = fixture();
      const { estimate, tx } = f;
      estimate.order = null;
      estimate.status.name = 'Active';
      estimate.installationJob = { id: 3, status: 'MATERIAL_PAYMENT_PENDING', permit: null, appointments: [],
        quotes: [{ version: 1, status: 'APPROVED', total: dec(200), lines: [] }] };
      estimate.payments = [{ type: 'INSTALLATION_DEPOSIT', installationJobId: 3, sequence: 1, status: 'PAID', baseAmount: dec(75) }];
      Object.assign(estimate, { customerFirstName: 'M', customerLastName: 'R', customerEmail: 'fixture@example.test',
        customerPhone: '5555555555', customerStreet: '123 Main', customerCity: 'Miami', customerState: 'FL', customerPostalCode: '33101' });
      Object.assign(estimate.user, { firstName: 'M', lastName: 'R', email: 'direct@example.test',
        phone: '5555555555', street: '123 Main', city: 'Miami', state: 'FL', postalCode: '33101' });
      return { ...f, afterMeasurement: () => readInstallmentNoticeEligibility(tx as any, 4, [], { afterRemeasurement: true }) };
    }

    it.each([
      ['parent', '225.00', 5, false], ['internal customer', '775.00', 12, true], ['direct client', '475.00', 12, false],
    ] as const)('matches the %s checkout principal after applying the paid deposit once', async (kind, amount, recipientId, shareWithCustomer) => {
      const { estimate, tx, afterMeasurement, read } = project();
      if (kind === 'parent') {
        estimate.networkBillingPriceT = dec(400);
        estimate.dealerNetworkSnapshot = { version: 1, payerType: 'ACCOUNT_OWNER', payer: { name: 'Parent', email: null, phone: null }, billingIndex: 0, billingAccountId: 5,
          billingTaxRate: '0', nodes: [{ id: 5, mode: 'EXTERNAL' }, { id: 12, mode: 'EXTERNAL' }] };
      } else if (kind === 'internal customer') {
        estimate.dealerModeSnapshot = 'INTERNAL';
        estimate.user.dealerMode = 'INTERNAL';
      } else {
        estimate.dealerModeSnapshot = null;
        estimate.user.role.name = 'client';
      }
      expect(await read()).toBeNull();
      expect(await afterMeasurement()).toMatchObject({ recipientId, shareWithCustomer, actionUrl: '/estimates/4/edit#estimate-payment',
        installments: [{ key: 'installment:1', amount }] });
      const checkout = await getCheckoutPaymentContext(4, 'INSTALLMENT', 1, undefined, { id: recipientId }, tx as any, { preview: true });
      expect(checkout.baseAmount.toFixed(2)).toBe(amount);
    });

    it('can request submission of a zero first installment once the deposit covers the original amount', async () => {
      const { estimate, afterMeasurement, tx } = project();
      estimate.payments[0].baseAmount = dec(600);
      expect((await readInstallmentNoticeEligibility(tx as any, 4, [], { includePreOrder: true }))?.installments).toEqual([]);
      expect((await afterMeasurement())?.installments).toEqual([expect.objectContaining({
        key: 'installment:1', amount: '0.00', confirmationOnly: true,
      })]);
      const checkout = await getCheckoutPaymentContext(4, 'INSTALLMENT', 1, undefined, { id: 12 }, tx as any, { preview: true });
      expect(checkout.baseAmount.toFixed(2)).toBe('0.00');
      estimate.payments.push({ type: 'INSTALLMENT', sequence: 1, status: 'PENDING' });
      expect((await afterMeasurement())?.installments).toEqual([]);
      estimate.payments[1] = { type: 'INSTALLMENT', sequence: 1, status: 'PAID', baseAmount: dec(0) };
      expect((await afterMeasurement())?.installments).toEqual([]);
    });

    it('uses the legacy material amount and leaves installation deposit credit on its original scope', async () => {
      const { estimate, afterMeasurement } = project();
      estimate.paymentPlanSnapshot = null;
      expect((await afterMeasurement())?.installments).toEqual([expect.objectContaining({ key: 'material:1', amount: '900.00' })]);
      estimate.installationJob.status = 'PERMIT_PAYMENT_PENDING';
      estimate.installationJob.permit = { status: 'PAYMENT_PENDING', permitFeeSnapshot: dec(95), cityFee: null };
      expect((await afterMeasurement())?.installments).toEqual([]);
    });

    it('preserves just the remeasurement notice when the legacy editor displays the child tier instead of the parent charge', async () => {
      const { estimate, tx, afterMeasurement } = project();
      estimate.paymentPlanSnapshot = null;
      estimate.taxRate = dec(0);
      estimate.totalPayable = dec(1300);
      estimate.networkBillingPriceT = dec(1000);
      estimate.dealerNetworkSnapshot = { version: 1, payerType: 'ACCOUNT_OWNER', payer: { name: 'Parent', email: null, phone: null }, billingIndex: 0, billingAccountId: 5,
        billingTaxRate: '0', nodes: [{ id: 5, mode: 'EXTERNAL' }, { id: 12, mode: 'EXTERNAL' }] };
      tx.piece.findMany.mockResolvedValue([{ price: dec(1300), qty: 1 }]);
      const checkout = await getCheckoutPaymentContext(4, 'MATERIAL', 1, undefined, { id: 5 }, tx as any, { preview: true });
      expect(checkout.baseAmount.toFixed(2)).toBe('1000.00');
      expect(await afterMeasurement()).toMatchObject({ recipientId: 5, installments: [] });
      estimate.totalPayable = dec(1000);
      tx.piece.findMany.mockResolvedValue([{ price: dec(250), qty: 4 }]);
      expect((await afterMeasurement())?.installments).toEqual([expect.objectContaining({ key: 'material:1', amount: '1000.00' })]);
    });

    it('does not issue a confirmation for a blocked quote, missing client data, or unverified payer', async () => {
      const { estimate, afterMeasurement } = project();
      estimate.installationJob.quotes[0].status = 'DRAFT';
      expect((await afterMeasurement())?.installments).toEqual([]);
      estimate.installationJob.quotes[0].status = 'APPROVED';
      estimate.customerPhone = null;
      expect((await afterMeasurement())?.installments).toEqual([]);
      estimate.customerPhone = '5555555555';
      estimate.dealerNetworkSnapshot = { version: 1, nodes: [], billingAccountId: 999 };
      expect(await afterMeasurement()).toBeNull();
    });
  });
});
