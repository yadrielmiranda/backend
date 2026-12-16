import { EstimatesController } from './estimates.controller';
import { EstimatesService } from './estimates.service';
import { presentApiResponse } from '@/common/response-privacy.interceptor';

const dealer: any = { id: 7, parentDealerId: null, role: { name: 'dealer' } };
const revision = '80f18099-fbe4-4f1c-8f61-55d23f163d53';
const quote = {
  revision: 1, routeProvider: 'synthetic', distanceMeters: 16093, maxDeliveryMiles: '100',
  origin: { street: '1 Warehouse St', city: 'Miami', state: 'FL', postalCode: '33101' },
  destination: { street: '2 Customer St', city: 'Miami', state: 'FL', postalCode: '33102' },
  pricing: { roadMiles: '10', basePrice: '200', includedMiles: '20', additionalMilePrice: '5',
    additionalMiles: '0', additionalMileageCharge: '0', total: '200' },
};
const selection = (choice = 'PICKUP', extra = {}) => ({ choice, revision, quote: choice === 'DELIVERY' ? quote : null, ...extra });
const payment = (extra = {}) => ({ id: 21, type: 'MATERIAL', status: 'PENDING', baseAmount: '100',
  netPaidBaseAmount: '0', refundedAmount: '0', refundCreditAmount: '0', refundReviewPending: false,
  paidAt: null, stripeSessionId: null, _count: { receipts: 0 }, ...extra });
const installation = (status = 'REQUESTED') => ({ id: 31, status, quotes: [], permit: null, _count: { quotes: 0 } });
function row(extra = {}): any {
  return {
    id: 1, number: '190001', name: 'Synthetic estimate', idUser: 7, status: { id: 1, name: 'Active' },
    order: null, payments: [], materialRevisions: [], installationJob: null, fulfillment: null,
    dealerModeSnapshot: 'INTERNAL', dealerNetworkSnapshot: null,
    dealerEarningsPlanSnapshot: { version: 2, planId: 15, revision: 1, name: 'Saved plan', basis: 'EXPECTED_PROFIT', percent: '25' },
    ownerMarkupSnapshot: '.15', units: 1, rateT: '100', priceT: '115', netProfit: '15',
    customerPriceT: '150', netProfitD: '35', totalPayable: '123.05', customerTotalPayable: '160.50',
    taxRate: '.07', customerTaxRate: '.07',
    user: { id: 7, username: 'synthetic-dealer', parentDealerId: null, dealerMode: 'INTERNAL', role: { name: 'dealer' } },
    ...extra,
  };
}
function fixture(rows = [row()]) {
  const prisma: any = {
    estimate: { findMany: jest.fn(async () => rows), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    user: { findMany: jest.fn(async ({ where }) => where.parentDealerId === 1 ? [{ id: 7 }] : []) },
    $transaction: jest.fn(),
  };
  const service = new EstimatesService(prisma, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, {} as any, {} as any, {} as any);
  const controller = new EstimatesController(service, {} as any, {} as any, {} as any);
  return { prisma, service, list: (actor = dealer) => controller.findAll({ user: actor } as any) };
}

describe('Estimate list payment-link fulfillment readiness', () => {
  it.each([
    ['no confirmed choice', null, false],
    ['confirmed pickup', selection(), true],
    ['confirmed delivery', selection('DELIVERY'), true],
    ['delivery without quote', selection('DELIVERY', { quote: null }), false],
    ['delivery with incomplete quote', selection('DELIVERY', { quote: { pricing: { total: '200' } } }), false],
    ['delivery without revision', selection('DELIVERY', { revision: null }), false],
    ['pickup without revision', selection('PICKUP', { revision: null }), false],
    ['pickup with malformed revision', selection('PICKUP', { revision: 'not-a-revision' }), false],
    ['orphaned installation choice', selection('INSTALLATION'), false],
    ['unknown choice', selection('UNKNOWN'), false],
  ])('%s is projected without exposing the underlying selection', async (_label, fulfillment, expected) => {
    const f = fixture([row({ fulfillment })]);
    const [result] = await f.list();
    expect(result.paymentLinkFulfillmentReady).toBe(expected);
    expect(result).not.toHaveProperty('fulfillment');
    expect(result).not.toHaveProperty('quote');
    expect(result).not.toHaveProperty('revision');
    expect(result).not.toHaveProperty('destination');
    expect(f.prisma.estimate.findMany).toHaveBeenCalledTimes(1);
    expect(f.prisma.estimate.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['paid', { status: 'PAID' }],
    ['refunded', { status: 'REFUNDED' }],
    ['paid date', { paidAt: new Date('2026-01-01T00:00:00Z') }],
    ['receipt after reopening', { _count: { receipts: 1 } }],
    ['partial principal', { netPaidBaseAmount: '1' }],
    ['refunded amount', { refundedAmount: '1' }],
    ['refund credit', { refundCreditAmount: '1' }],
    ['refund review', { refundReviewPending: true }],
  ])('preserves payment-link availability for existing %s history', async (_label, history) => {
    const f = fixture([row({ payments: [payment(history)], fulfillment: selection('DELIVERY', { quote: null }) })]);
    const [result] = await f.list();
    expect(result.paymentLinkFulfillmentReady).toBe(true);
    expect(result.payments[0]).not.toHaveProperty('_count');
    expect(result.payments[0]).not.toHaveProperty('receipts');
  });

  it.each([
    ['open legacy checkout', { stripeSessionId: 'synthetic-session' }, null, true],
    ['unpaid without checkout', {}, null, false],
    ['closed checkout', { status: 'CANCELED', stripeSessionId: 'synthetic-session' }, null, false],
    ['open checkout with incomplete selected delivery', { stripeSessionId: 'synthetic-session' }, selection('DELIVERY', { quote: null }), false],
  ])('handles %s without changing checkout state', async (_label, changes, fulfillment, expected) => {
    const f = fixture([row({ payments: [payment(changes)], fulfillment })]);
    const [result] = await f.list();
    expect(result.paymentLinkFulfillmentReady).toBe(expected);
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
    expect(f.prisma.estimate.update).not.toHaveBeenCalled();
  });

  it.each([
    ['active installation', installation(), null, true],
    ['canceled installation', installation('CANCELED'), selection('INSTALLATION'), false],
    ['pickup after canceled installation', installation('CANCELED'), selection(), true],
    ['incomplete installation', installation(''), selection('INSTALLATION'), false],
  ])('handles %s using existing fulfillment rules', async (_label, installationJob, fulfillment, expected) => {
    const [result] = await fixture([row({ installationJob, fulfillment })]).list();
    expect(result.paymentLinkFulfillmentReady).toBe(expected);
  });

  it.each(['admin', 'operator', 'client', 'technician', 'warehouse'])('does not fetch or publish readiness for %s', async role => {
    const f = fixture();
    const [result] = await f.list({ ...dealer, role: { name: role } });
    expect(result).not.toHaveProperty('paymentLinkFulfillmentReady');
    const query = f.prisma.estimate.findMany.mock.calls[0][0];
    expect(query.include.payments).toEqual({ include: { _count: { select: { receipts: true } } } });
    expect(query.include).not.toHaveProperty('fulfillment');
  });

  it('keeps the lock visible to a non-paying dealer without exposing payment details', async () => {
    const f = fixture([row({
      dealerModeSnapshot: 'EXTERNAL',
      dealerNetworkSnapshot: {
        version: 1, rootMode: 'EXTERNAL', payerType: 'ACCOUNT_OWNER', billingIndex: 0, billingAccountId: 1, billingTaxRate: '.07',
        nodes: [{ id: 1, mode: 'EXTERNAL', level: 'DEALER' }, { id: 7, mode: 'EXTERNAL', level: 'SUBDEALER' }],
      },
      payments: [payment({ type: 'INSTALLMENT', status: 'CANCELED', netPaidBaseAmount: '100' })],
    })]);
    const [result] = presentApiResponse(await f.list(), dealer);
    expect(result.materialPaymentLocked).toBe(true);
    expect(result.dealerNetwork.canPay).toBe(false);
    expect(result.payments[0]).not.toHaveProperty('netPaidBaseAmount');
    expect(result.payments[0]).not.toHaveProperty('_count');
    expect(result.paymentSchedule).toBeNull();
  });

  it.each([
    ['external estimate', { dealerModeSnapshot: 'EXTERNAL' }],
    ['old client estimate after becoming a dealer', { dealerModeSnapshot: null }],
    ['canceled estimate', { status: { name: 'Canceled' } }],
    ['pending order review', { status: { name: 'Pending order review' } }],
    ['existing order', { order: { id: 42 } }],
  ])('does not publish the field for %s', async (_label, changes) => {
    const [result] = await fixture([row(changes)]).list();
    expect(result).not.toHaveProperty('paymentLinkFulfillmentReady');
  });

  it('preserves hierarchy filtering but does not grant a parent readiness for a descendant', async () => {
    const f = fixture([row({ fulfillment: selection() })]);
    const [result] = await f.list({ ...dealer, id: 1 });
    expect(f.prisma.estimate.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { idUser: { in: [1, 7] } } }));
    expect(result).not.toHaveProperty('paymentLinkFulfillmentReady');
  });

  it('does not introduce the projection into generic list callers', async () => {
    const stored = row({ payments: [payment({ status: 'EXPIRED', _count: { receipts: 1 } })] });
    const f = fixture([stored]);
    const [result] = await f.service.estimates({});
    expect(result).not.toHaveProperty('paymentLinkFulfillmentReady');
    expect(f.prisma.estimate.findMany.mock.calls[0][0].include).not.toHaveProperty('fulfillment');
    expect(result.materialPaymentLocked).toBe(true);
    const { _count, ...storedPayment } = stored.payments[0];
    expect(result.payments).toEqual([storedPayment]);
    expect(stored.payments[0]._count.receipts).toBe(1);
  });

  it('keeps the list available for corrupt choices and preserves all existing response fields', async () => {
    const rows = [row({ fulfillment: selection('DELIVERY', { quote: { bad: true } }) }),
      row({ id: 2, fulfillment: selection(), payments: [payment()] })];
    const before = JSON.stringify(rows);
    const f = fixture(rows);
    const baseline = await f.service.estimates({});
    const actual = await f.list();
    expect(actual.map(item => item.paymentLinkFulfillmentReady)).toEqual([false, true]);
    expect(actual.map(({ paymentLinkFulfillmentReady, ...item }) => item)).toEqual(baseline);
    expect(presentApiResponse(actual, dealer)[1].paymentLinkFulfillmentReady).toBe(true);
    expect(JSON.stringify(actual)).not.toContain('2 Customer St');
    expect(JSON.stringify(rows)).toBe(before);
    expect(f.prisma.estimate.update).not.toHaveBeenCalled();
    expect(f.prisma.estimate.updateMany).not.toHaveBeenCalled();
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
    expect(f.prisma.estimate.findMany.mock.calls[1][0].include.fulfillment).toEqual({
      select: { choice: true, revision: true, quote: true },
    });
    expect(f.prisma.estimate.findMany.mock.calls[1][0].include.payments).toEqual({
      include: { _count: { select: { receipts: true } } },
    });
  });
});
