import { BadRequestException, ConflictException } from '@nestjs/common';
import type { RecordManualPaymentDto } from './dto/record-manual-payment.dto';
import { cents } from './payment-accounting';

type Confirmation = Pick<RecordManualPaymentDto, 'confirmedAmountCents' | 'confirmedItems'>;
type Charge = {
  paymentSequence: number;
  baseAmount: { toString(): string };
  cityFeeAmount?: string;
};

export function manualPaymentChanged(confirmedAmountCents: number, currentAmountCents?: number) {
  return new ConflictException({
    code: 'MANUAL_PAYMENT_CHANGED',
    message: 'The payment amount or allocation changed. Review the updated payment and verify the funds again.',
    confirmedAmountCents,
    ...(currentAmountCents !== undefined && currentAmountCents !== confirmedAmountCents
      ? { currentAmountCents } : {}),
  });
}

// A manual payment can cover several installments. Compare the actual principal
// of each receipt, independent of display order and any card surcharge.
export function assertManualPaymentConfirmed(
  { confirmedAmountCents, confirmedItems }: Confirmation,
  charges: Charge[],
) {
  const validCents = (value: number) => Number.isSafeInteger(value) && value >= 0;
  if (!validCents(confirmedAmountCents) || !Array.isArray(confirmedItems) || !confirmedItems.length ||
      confirmedItems.some(item => !Number.isSafeInteger(item?.sequence) || item.sequence < 1 ||
        !validCents(item.amountCents) || (item.cityFeeCents !== undefined && !validCents(item.cityFeeCents))) ||
      new Set(confirmedItems.map(item => item.sequence)).size !== confirmedItems.length ||
      confirmedItems.reduce((total, item) => total + item.amountCents, 0) !== confirmedAmountCents) {
    throw new BadRequestException('Review and confirm the manual payment amount and items before recording it.');
  }

  const current = new Map(charges.map(charge => [charge.paymentSequence, charge]));
  const total = charges.reduce((amount, charge) => amount + cents(charge.baseAmount), 0);
  if (total !== confirmedAmountCents || current.size !== charges.length ||
      confirmedItems.length !== current.size || confirmedItems.some(item => {
        const charge = current.get(item.sequence);
        if (!charge || cents(charge.baseAmount) !== item.amountCents) return true;
        // Acceptance concerns the whole fee even when only a portion is due.
        const cityFee = charge.cityFeeAmount == null ? undefined : cents(charge.cityFeeAmount);
        return cityFee !== item.cityFeeCents;
      })) {
    throw manualPaymentChanged(confirmedAmountCents, total);
  }
}
