import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CreateOrderExtraChargeLineDto } from './dto/order-extra-charge.dto';
import { OrdersService } from './orders.service';

function extraChargeFixture(rate: string | null = '0.07', isTaxExempt = false) {
  const tx = {
    order: { findUnique: jest.fn().mockResolvedValue({
      status: { name: 'Delivered' },
      user: { dealerMode: 'EXTERNAL', parentDealerId: null, networkTaxRate: rate, isTaxExempt },
      estimate: { paymentPlanSnapshot: {}, installationJob: { status: 'COMPLETED', quotes: [{ status: 'APPROVED' }], payments: [] } },
    }) },
    globalParameter: { findUnique: jest.fn().mockResolvedValue({ value: new Prisma.Decimal('.08') }) },
    orderExtraCharge: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }) => ({ ...data, id: 12, lines: data.lines.create })),
    },
  };
  const db = { $transaction: (work) => work(tx), order: { findUniqueOrThrow: jest.fn().mockResolvedValue({ userId: 2, number: '123' }) } };
  const notify = jest.fn(), log = jest.fn();
  const service = new OrdersService(db as never, { createAndSend: notify } as never, { log } as never, {} as never);
  const submit = (lines: CreateOrderExtraChargeLineDto[]) =>
    service.createExtraCharge(1, { lines }, { id: 1, role: { name: 'admin' } });
  return { submit, create: tx.orderExtraCharge.create, notify, log };
}

const line = (quantity: number, unitPrice: number, taxable = false) => ({ description: 'Material', quantity, unitPrice, taxable });

describe('OrdersService', () => {
  it.each([
    ['0.07', false, '7.00'], ['0.07', true, '0.00'], [null, false, '8.00'],
  ] as const)('taxes eligible extra charges using the root dealer rate %s and exemption %s', async (rate, isTaxExempt, tax) => {
    const { submit } = extraChargeFixture(rate, isTaxExempt);
    const charge = await submit([
      { description: 'Material', quantity: 1, unitPrice: 100, taxable: true },
      { description: 'Labor', quantity: 1, unitPrice: 50, taxable: false },
    ]);
    expect(charge.taxAmount.toFixed(2)).toBe(tax);
    expect(charge.lines.map(item => item.taxAmount.toFixed(2))).toEqual([tax, '0.00']);
  });

  it.each([
    { reason: 'more than four quantity decimals', lines: [line(1.23456, 1000)] },
    { reason: 'more than two price decimals', lines: [line(3, 10.005)] },
    { reason: 'a subtotal below half a cent', lines: [line(0.4999, 0.01)] },
    { reason: 'a zero-cent line in a positive group', lines: [line(1, 10), line(0.0001, 49.99, true)] },
    { reason: 'quantity overflow', lines: [line(100_000_000, 0.01)] },
    { reason: 'unit price overflow', lines: [line(0.0001, 10_000_000_000)] },
    { reason: 'line subtotal overflow', lines: [line(2, 5_000_000_000)] },
    { reason: 'a subtotal rounding from $9,999,999,999.995 to $10,000,000,000', lines: [line(1.5332, 6_522_306_287.50)] },
    { reason: 'a one-cent line total overflow after tax', lines: [line(1, 9_345_794_392.52, true)] },
    { reason: 'combined subtotal overflow', lines: [line(1, 9_999_999_999.99), line(1, 0.01)] },
    { reason: 'combined total overflow after tax', lines: [line(1, 5_000_000_000, true), line(1, 4_500_000_000, true)] },
  ])('rejects $reason without saving or notifying', async ({ lines }) => {
    const f = extraChargeFixture();
    await expect(f.submit(lines)).rejects.toBeInstanceOf(BadRequestException);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.log).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  });

  it('rounds each half-cent subtotal up and sums taxes rounded per taxable line', async () => {
    const f = extraChargeFixture();
    const charge = await f.submit([line(0.5, 0.01), line(0.0001, 50), line(1, 0.08, true), line(1, 0.08, true)]);
    expect(charge.lines.map(item => item.subtotal.toFixed(2))).toEqual(['0.01', '0.01', '0.08', '0.08']);
    expect(charge.lines.map(item => item.taxAmount.toFixed(2))).toEqual(['0.00', '0.00', '0.01', '0.01']);
    expect(charge.subtotal.toFixed(2)).toBe('0.18');
    expect(charge.taxAmount.toFixed(2)).toBe('0.02');
    expect(charge.total.toFixed(2)).toBe('0.20');
    expect(charge.status).toBe('PENDING_CUSTOMER_APPROVAL');
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.notify).toHaveBeenCalledTimes(1);
  });

  it('taxes the rounded subtotal and rounds a half-cent of tax up', async () => {
    const { submit } = extraChargeFixture();
    const charge = await submit([line(0.0749, 1, true), line(1, 0.50, true)]);
    expect(charge.lines.map(item => item.subtotal.toFixed(2))).toEqual(['0.07', '0.50']);
    expect(charge.lines.map(item => item.taxAmount.toFixed(2))).toEqual(['0.00', '0.04']);
    expect(charge.lines.map(item => item.total.toFixed(2))).toEqual(['0.07', '0.54']);
    expect(charge.total.toFixed(2)).toBe('0.61');
  });

  it('accepts the largest storable quantity and a group total at the exact monetary limit', async () => {
    const f = extraChargeFixture();
    const charge = await f.submit([line(99_999_999.9999, 0.01), line(1, 9_998_999_999.99)]);
    expect(charge.lines[0].quantity.toFixed(4)).toBe('99999999.9999');
    expect(charge.lines[0].subtotal.toFixed(2)).toBe('1000000.00');
    expect(charge.total.toFixed(2)).toBe('9999999999.99');
  });

  it('accepts the maximum unit price when tax-exempt without rounding the price', async () => {
    const f = extraChargeFixture('0.07', true);
    const charge = await f.submit([line(1, 9_999_999_999.99, true)]);
    expect(charge.lines[0].unitPrice.toFixed(2)).toBe('9999999999.99');
    expect(charge.total.toFixed(2)).toBe('9999999999.99');
  });

  it('accepts a taxable line exactly at the limit after tax rounding', async () => {
    const { submit } = extraChargeFixture();
    const charge = await submit([line(1, 9_345_794_392.51, true)]);
    expect(charge.lines[0].taxAmount.toFixed(2)).toBe('654205607.48');
    expect(charge.total.toFixed(2)).toBe('9999999999.99');
  });
});
