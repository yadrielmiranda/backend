import Decimal from 'decimal.js';
import { billingEstimate, type NetworkSnapshot } from '@/dealer-network/dealer-network';
import { savedPieceTotal } from '@/dealer-network/material-pricing';
import type { EstimateDiscountSummary } from '@/estimates/discounts/estimate-discount';
import { decimalAmount } from '@/payments/payment-accounting';

type Amount = Parameters<typeof decimalAmount>[0];
type VisibleOrder = {
  saleSubtotal: Amount;
  dealerModeSnapshot?: string | null;
  estimate: {
    dealerNetwork?: unknown;
    taxRate?: Amount;
    taxAmount?: Amount;
    discountAmount?: Amount;
    customerTaxRate?: Amount;
    customerTaxAmount?: Amount;
    customerDiscountAmount?: Amount;
    manualDiscountSummary?: EstimateDiscountSummary | null;
  };
};

// Only the billing audience may use the network's saved purchase terms.
// Other viewers already have the owner's subtotal and filtered discounts.
export function orderMaterialAmounts(
  order: VisibleOrder,
  network: NetworkSnapshot | null,
  pieces?: Parameters<typeof savedPieceTotal>[0],
) {
  const { estimate } = order;
  const customer = network ? network.payerType === 'CUSTOMER'
    : !estimate.dealerNetwork && order.dealerModeSnapshot === 'INTERNAL';
  // The order subtotal already includes both promotions and any additional discount.
  const subtotal = decimalAmount(order.saleSubtotal);
  const manual = estimate.manualDiscountSummary?.material;
  const beforeDiscount = subtotal.plus(decimalAmount(manual?.netDiscount));
  let promotion = decimalAmount(customer ? estimate.customerDiscountAmount : estimate.discountAmount);
  if (network && !customer && network.billingIndex !== network.nodes.length - 1) {
    const regular = savedPieceTotal(pieces, network.billingIndex, 'regularPrices');
    const price = savedPieceTotal(pieces, network.billingIndex, 'prices');
    // A missing historical price is not a reason to show a different dealer's promotion.
    promotion = regular && price ? Decimal.max(0, regular.minus(price)) : new Decimal(0);
  }

  const billed = network ? billingEstimate({
    ...estimate,
    dealerNetworkSnapshot: network, networkBillingPriceT: subtotal,
  }) : null;
  const rate = decimalAmount(billed?.taxRate ?? (customer ? estimate.customerTaxRate : estimate.taxRate));
  // Locked and legacy project discounts can include an explicit cent allocation.
  const tax = decimalAmount(manual?.tax ?? billed?.taxAmount ??
    (customer ? estimate.customerTaxAmount : estimate.taxAmount));
  return {
    customer,
    beforePromotion: beforeDiscount.plus(promotion).toFixed(2),
    promotionDiscount: promotion.toFixed(2),
    beforeDiscount: beforeDiscount.toFixed(2),
    manualNetDiscount: decimalAmount(manual?.netDiscount).toFixed(2),
    subtotal: subtotal.toFixed(2),
    taxPercent: rate.mul(100).toFixed(2),
    taxAmount: tax.toFixed(2),
    total: subtotal.plus(tax).toFixed(2),
  };
}
