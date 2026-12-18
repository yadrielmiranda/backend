import type { OrderDelivery } from '@prisma/client';
import Decimal from 'decimal.js';

type SavedDelivery = Pick<OrderDelivery, 'subtotal' | 'basePriceSnapshot' | 'tollAmount'>;

// The agreed subtotal retains cents lost when storing the rounded per-mile rate.
// Tax is separate. Never reprice a saved delivery with today's warehouse rates.
export function withDeliveryAmounts<T extends SavedDelivery>(delivery: T) {
  const { subtotal, basePriceSnapshot, tollAmount } = delivery;
  const additionalMileageCharge = subtotal == null || basePriceSnapshot == null || tollAmount == null
    ? null
    : new Decimal(String(subtotal)).minus(String(basePriceSnapshot)).minus(String(tollAmount)).toFixed(2);
  return { ...delivery, additionalMileageCharge };
}

export function addOrderDeliveryAmounts(order: { deliveries?: SavedDelivery[] }) {
  if (Array.isArray(order.deliveries)) order.deliveries = order.deliveries.map(withDeliveryAmounts);
}
