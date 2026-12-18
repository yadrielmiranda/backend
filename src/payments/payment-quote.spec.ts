import { ConflictException } from '@nestjs/common';
import { PaymentType, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { assertPaymentQuote, buildPaymentQuote, paymentCheckoutGroups } from './payment-quote';

function context(sequence: number, base: string, fee: string, type: PaymentType = 'INSTALLMENT') {
  return {
    type, paymentSequence: sequence, baseAmount: new Decimal(base), surchargePercent: new Decimal(3),
    surchargeAmount: new Decimal(fee), totalAmount: new Decimal(base).plus(fee),
    estimate: { dealerMarkup: 42 }, processingComponents: { material: '123.45' },
  };
}

function saved(item: ReturnType<typeof context>, session = 'cs_test') {
  return {
    type: item.type, sequence: item.paymentSequence, status: 'PENDING' as const,
    stripeSessionId: session, baseAmount: new Prisma.Decimal(item.baseAmount.toString()),
    surchargePercent: new Prisma.Decimal(item.surchargePercent.toString()),
    surchargeAmount: new Prisma.Decimal(item.surchargeAmount.toString()),
    amount: new Prisma.Decimal(item.totalAmount.toString()),
  };
}

describe('Payment quote', () => {
  const first = context(1, '100.50', '3.02');
  const second = context(2, '100.50', '3.01');
  const selected = [first, second];
  const pending = [saved(first), saved(second)];

  it('sums the exact checkout allocations and projects only customer-facing data', () => {
    expect(buildPaymentQuote(selected)).toEqual({
      baseAmount: '201.00', surchargePercent: '3.0000', surchargeAmount: '6.03', totalAmount: '207.03',
      confirmation: expect.stringMatching(/^[0-9a-f]{64}$/), checkoutStarted: false,
      items: [
        { type: 'INSTALLMENT', sequence: 1, baseAmount: '100.50', remaining: '0.00' },
        { type: 'INSTALLMENT', sequence: 2, baseAmount: '100.50', remaining: '0.00' },
      ],
    });
  });

  it('shows the full City Fees even for a partial payment and a zero covered row', () => {
    const city = { ...context(101, '1.00', '0.03'), installmentBalance: new Decimal('2.25'),
      requiresCityFeeAcceptance: true, cityFeeAmount: '10.00' };
    const zero = { ...context(102, '0', '0'), requiresCityFeeAcceptance: true, cityFeeAmount: '0' };
    const quote = buildPaymentQuote([city, zero, { ...city, paymentSequence: 103, cityFeeAmount: '20.01' }]);
    expect(quote.cityFeeAmount).toBe('30.01');
    expect(quote.items[0]).toMatchObject({ remaining: '1.25', cityFeeAmount: '10.00' });
    expect(quote.items[1]).toMatchObject({ baseAmount: '0.00', cityFeeAmount: '0.00' });
    expect(buildPaymentQuote([zero]).cityFeeAmount).toBe('0.00');
  });

  it('projects partial manual principal without card fees or saved checkout amounts', () => {
    const item = { ...first, installmentBalance: new Decimal('160') };
    expect(buildPaymentQuote([item], [saved(first)], true)).toMatchObject({
      baseAmount: '100.50', surchargeAmount: '0.00', surchargePercent: '0.0000', totalAmount: '100.50',
      checkoutStarted: false, items: [{ remaining: '59.50' }],
    });
  });

  it('resumes the saved allocation after a rate change, independent of group and selection order', () => {
    const fresh = buildPaymentQuote(selected);
    const repriced = selected.map(item => ({ ...item, surchargePercent: new Decimal(0),
      surchargeAmount: new Decimal(0), totalAmount: item.baseAmount }));
    const resumed = buildPaymentQuote(repriced, [pending[1], pending[0]]);
    expect(resumed).toEqual({ ...fresh, checkoutStarted: true });
    expect(buildPaymentQuote([second, first], selected.map(item => saved(item, 'cs_other'))).confirmation)
      .toEqual(fresh.confirmation);
    expect(buildPaymentQuote(repriced).confirmation).not.toEqual(fresh.confirmation);
  });

  it('never resumes a different group, even when the aggregate base matches', () => {
    const invalid = [
      [saved(first)], [saved(first), saved(second, 'cs_other')], [saved(first), saved(first)],
      [saved(first), saved(second), saved(context(3, '0', '0'))],
      [saved(first), { ...saved(second), type: PaymentType.MATERIAL }],
      [saved(first), { ...saved(second), status: 'PAID' as const }],
      [saved(context(1, '101.00', '3.03')), saved(context(2, '100.00', '3.00'))],
    ];
    for (const rows of invalid) expect(buildPaymentQuote(selected, rows)).toEqual(buildPaymentQuote(selected));
  });

  it('only applies the single-charge private resume rule for the same non-installment item', () => {
    const delivery = context(3, '95', '2.85', 'DELIVERY');
    const prior = [saved(context(3, '100', '3', 'DELIVERY'))];
    expect(buildPaymentQuote([delivery], prior)).toMatchObject({ checkoutStarted: false, totalAmount: '97.85' });
    expect(buildPaymentQuote([delivery], prior, false, true)).toMatchObject({
      checkoutStarted: true, baseAmount: '100.00', totalAmount: '103.00', items: [{ baseAmount: '100.00' }],
    });
    expect(buildPaymentQuote([{ ...delivery, paymentSequence: 2 }], prior, false, true).checkoutStarted).toBe(false);
    expect(buildPaymentQuote([first], [saved(context(1, '100', '3'))], false, true).checkoutStarted).toBe(false);
  });

  it('groups saved rows without leaking Stripe identifiers or including closed payments', () => {
    const extra = saved(context(1, '50', '1.50', 'EXTRA'), 'cs_extra');
    expect(paymentCheckoutGroups([
      ...pending, extra, { ...extra, status: 'PAID', stripeSessionId: 'cs_paid' },
      { ...extra, stripeSessionId: null },
    ])).toEqual([
      { items: [{ type: 'INSTALLMENT', sequence: 1 }, { type: 'INSTALLMENT', sequence: 2 }],
        baseAmount: '201.00', surchargePercent: '3.0000', surchargeAmount: '6.03', totalAmount: '207.03' },
      { items: [{ type: 'EXTRA', sequence: 1 }],
        baseAmount: '50.00', surchargePercent: '3.0000', surchargeAmount: '1.50', totalAmount: '51.50' },
    ]);
  });

  it('keeps zero-fee legacy contexts with no saved breakdown', () => {
    expect(buildPaymentQuote([{ type: 'PERMIT', paymentSequence: 1, baseAmount: new Decimal('250') }]))
      .toMatchObject({ surchargePercent: '0.0000', surchargeAmount: '0.00', totalAmount: '250.00' });
  });

  it('accepts unchanged or absent confirmations, but rejects changes even if totals match', () => {
    const quote = buildPaymentQuote(selected);
    expect(() => assertPaymentQuote(undefined, quote)).not.toThrow();
    expect(() => assertPaymentQuote(quote.confirmation, buildPaymentQuote(selected, pending))).not.toThrow();
    for (const update of [
      [context(1, '100.50', '3.01'), context(2, '100.50', '3.02')],
      [{ ...first, installmentBalance: new Decimal(101) }, second],
      [{ ...first, requiresCityFeeAcceptance: true, cityFeeAmount: '5.00' }, second],
      [{ ...first, type: PaymentType.DELIVERY }, second],
    ]) {
      const changed = buildPaymentQuote(update);
      expect(changed.totalAmount).toEqual(quote.totalAmount);
      expect(() => assertPaymentQuote(quote.confirmation, changed)).toThrow(ConflictException);
    }
    expect(() => assertPaymentQuote('', quote)).toThrow(expect.objectContaining({
      response: expect.objectContaining({ code: 'PAYMENT_QUOTE_CHANGED' }),
    }));
  });
});
