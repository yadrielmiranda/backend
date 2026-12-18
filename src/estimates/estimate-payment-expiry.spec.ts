import {
  assertNewPaymentAllowed, firstPaymentExpired, firstPaymentExpiresAt, hasConfirmedProjectPayment, hasPendingCheckout,
} from './estimate-payment-expiry';

const deadline = new Date('2026-01-12T15:15:00Z');
const active = {
  status: { name: 'Active' }, expiresAt: deadline, payments: [],
  installationJob: { id: 7, status: 'MATERIAL_PAYMENT_PENDING' },
};
const deposit = { type: 'INSTALLATION_DEPOSIT', status: 'PAID', installationJobId: 7, baseAmount: '250' };

describe('Separate permit payments after the estimate deadline', () => {
  const permit = { type: 'PERMIT', installationJobId: 7, status: 'PAID', baseAmount: '1500.00' };
  const job = { ...active.installationJob, permit: { permitFeeSnapshot: '1500.00' } };
  const project = { ...active, installationJob: job, payments: [permit] };
  const partialRefund = {
    ...permit, originalBaseAmount: '1500', netPaidBaseAmount: '1200', refundedAmount: '300',
  };

  it.each([permit, { ...partialRefund, refundCreditAmount: '300' }])(
    'recognizes a covered fee with a positive net contribution %j', payment => {
      const estimate = { ...project, payments: [payment] };
      expect(hasConfirmedProjectPayment(estimate)).toBe(true);
      expect(firstPaymentExpired(estimate, +deadline)).toBe(false);
    },
  );

  it.each([
    { installationJob: null },
    { installationJob: { ...job, id: 8 } },
    { installationJob: { ...job, status: 'CANCELED' } },
    { installationJob: { ...job, canceledAt: deadline } },
    { installationJob: { ...job, permit: null } },
    { paymentPlanSnapshot: { version: 1, definition: {} } },
    { payments: [{ ...permit, status: 'PENDING', stripeSessionId: 'cs_test' }] },
    { payments: [{ ...permit, baseAmount: '0' }] },
    { payments: [{ ...permit, originalBaseAmount: '1500', netPaidBaseAmount: '100' }] },
    { payments: [{ ...permit, refundReviewPending: true }] },
  ])('does not qualify for a signature with %j', changes => {
    expect(hasConfirmedProjectPayment({ ...project, ...changes })).toBe(false);
  });

  it.each([
    partialRefund,
    { ...partialRefund, refundReviewPending: true, refundCreditAmount: '300' },
    { ...partialRefund, status: 'REFUNDED', netPaidBaseAmount: '0', refundedAmount: '1500' },
    { ...partialRefund, netPaidBaseAmount: '0', refundedAmount: '1500', refundCreditAmount: '1500' },
  ])('preserves refund handling without treating it as permission to sign %j', payment => {
    const estimate = { ...project, payments: [payment] };
    expect(hasConfirmedProjectPayment(estimate)).toBe(false);
    expect(firstPaymentExpired(estimate, +deadline)).toBe(false);
  });
});

describe('First payment deadline', () => {
  it('uses the exact instant even between hourly status updates', () => {
    expect(firstPaymentExpired(active, +deadline - 1)).toBe(false);
    expect(firstPaymentExpired(active, +deadline)).toBe(true);
    expect(firstPaymentExpired(active, +deadline + 1)).toBe(true);
    expect(firstPaymentExpired({ ...active, expiresAt: null }, +deadline)).toBe(false);
    expect(firstPaymentExpired({ ...active, expiresAt: null, status: { name: 'Expired' } })).toBe(true);
  });

  it.each([
    { order: { id: 8 } },
    { status: { name: 'Pending order review' } },
    { promotionLockedAt: deadline },
    { manualDiscount: { lockedAt: deadline.toISOString() } },
    { payments: [{ type: 'INSTALLMENT', status: 'PENDING', netPaidBaseAmount: '0.01' }] },
    { payments: [{ ...deposit, type: 'PERMIT' }] },
    { payments: [deposit] },
  ])('retains agreed terms and previously funded projects %j', changes => {
    expect(firstPaymentExpiresAt({ ...active, ...changes })).toBeNull();
  });

  it.each([
    { payments: [{ type: 'INSTALLMENT', status: 'PAID', baseAmount: '0' }] },
    { payments: [{ type: 'INSTALLMENT', status: 'CANCELED' }] },
    { payments: [{ ...deposit, type: 'EXTRA' }] },
    { payments: [{ ...deposit, installationJobId: 8 }] },
    { payments: [{ ...deposit, originalBaseAmount: '250', netPaidBaseAmount: '100' }] },
    { payments: [deposit], installationJob: { id: 7, status: 'CANCELED' } },
    { payments: [deposit], paymentPlanSnapshot: { version: 1, definition: {}, installationCanceled: true } },
  ])('keeps the deadline without an applicable contribution %j', changes => {
    expect(firstPaymentExpiresAt({ ...active, ...changes })).toBe(deadline);
  });

  it('distinguishes a pending checkout from permission to start a new one', () => {
    const estimate = { ...active, expiresAt: new Date(0),
      payments: [{ type: 'INSTALLMENT', status: 'PENDING', stripeSessionId: 'cs_1' }] };
    expect(hasPendingCheckout(estimate)).toBe(true);
    expect(() => assertNewPaymentAllowed(estimate)).toThrow('This estimate has expired');
  });
});
