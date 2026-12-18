import Decimal from 'decimal.js';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { billingEstimate, type NetworkSnapshot } from '@/dealer-network/dealer-network';
import type { EstimateDiscountSummary } from '../discounts/estimate-discount';
import type { EstimateInstallationReportSummary } from './estimate-installation-summary';
import { estimatePieceSummary } from './estimate-piece-summary';

type PromotionPiece = {
  qty?: unknown;
  regularPrice?: unknown;
  regularCustomerPrice?: unknown;
  promotionSnapshot?: unknown;
};

/** Use saved unit prices even when a promotion is no longer available. */
export function piecePromotionTotals(piece: PromotionPiece) {
  const line = (price: unknown) => {
    if (!piece.promotionSnapshot || piece.qty == null || price == null) return null;
    return new Decimal(String(price)).mul(String(piece.qty)).toFixed(2, Decimal.ROUND_HALF_UP);
  };
  return {
    regularSubtotal: line(piece.regularPrice),
    regularCustomerSubtotal: line(piece.regularCustomerPrice),
  };
}

type ListEstimate = {
  priceT: unknown;
  taxAmount: unknown;
  installationSummary: EstimateInstallationReportSummary | null;
  manualDiscountSummary: EstimateDiscountSummary | null;
  netProfit?: unknown;
  netProfitD?: unknown;
  materialProfits?: { expectedProfit: string } | null;
  dealerNetwork?: { materialProfit?: string | null } | null;
  dealerEarnings?: { amount: string | null } | null;
};

const amount = (value: unknown) => new Decimal(String(value ?? 0));

export type ListBilling = { snapshot: NetworkSnapshot; subtotal: unknown };

/** Use the saved billing tier only for its authorized audience. Customer sales keep the cost columns. */
function listAmounts(estimate: ListEstimate, showProfit: boolean, billing?: ListBilling) {
  const { installationSummary: job, manualDiscountSummary: discount, dealerNetwork, dealerEarnings } = estimate;
  const ownerDiscount = discount?.payer === 'ACCOUNT_OWNER' ? discount : null;
  // A discount summary already contains the final subtotal and allocated tax, even for service-only discounts.
  const billed = !ownerDiscount && billing?.subtotal != null && billing.snapshot.billingTaxRate != null
    ? billingEstimate({ dealerNetworkSnapshot: billing.snapshot, networkBillingPriceT: billing.subtotal,
        priceT: estimate.priceT, taxAmount: estimate.taxAmount })
    : null;
  const services = job?.installationTotal == null ? null :
    amount(ownerDiscount?.installation.total ?? job.installationTotal)
      .plus(job.permitIncluded ? ownerDiscount?.permit.total ?? job.permitFee ?? 0 : 0)
      .plus(job.permitIncluded && job.cityFee != null ? ownerDiscount?.city.total ?? job.cityFee : 0)
      .toFixed(2);

  return {
    material: amount(ownerDiscount?.material.subtotal ?? billed?.priceT ?? estimate.priceT).toFixed(2),
    tax: amount(ownerDiscount?.material.tax ?? billed?.taxAmount ?? estimate.taxAmount).toFixed(2),
    services,
    ...(showProfit && estimate.netProfit != null && {
      netProfit: dealerNetwork && estimate.materialProfits
        ? estimate.materialProfits.expectedProfit
        : amount(estimate.netProfit).minus(ownerDiscount?.material.netDiscount ?? 0).toFixed(2),
    }),
    ...(showProfit && estimate.netProfitD != null && {
      netProfitD: dealerNetwork && dealerEarnings
        ? dealerEarnings.amount
        : dealerNetwork?.materialProfit ?? amount(estimate.netProfitD)
          .plus(amount(discount?.material.netDiscount).mul(discount?.payer === 'CUSTOMER' ? -1 : 1))
          .toFixed(2),
    }),
  };
}

function row(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function listEstimate(value: unknown): value is ListEstimate & Record<string, unknown> {
  return row(value) && 'idUser' in value && 'priceT' in value && 'taxAmount' in value &&
    'manualDiscountSummary' in value && 'installationSummary' in value;
}

// Run on the HTTP projection only, after hiding billing discounts and selecting
// the viewer's network earnings. Never walk snapshots or nested history.
export function addEstimateDisplayAmounts(output: unknown, viewer?: AuthUser, listBilling: readonly ListBilling[] = []) {
  const role = viewer?.role?.name;
  if (!role || role === 'technician') return;

  if (Array.isArray(output)) {
    for (const [index, item] of output.entries()) {
      if (!row(item)) continue;
      if ('materialPaymentLocked' in item && listEstimate(item)) {
        item.listAmounts = listAmounts(item, true, listBilling[index]);
      } else if ('idEst' in item && 'paymentAnchor' in item && listEstimate(item.estimate)) {
        item.estimate.listAmounts = listAmounts(item.estimate, false, listBilling[index]);
      }
    }
    return;
  }
  if (!row(output)) return;
  const addPromotion = (piece: unknown) => {
    if (!row(piece) || !piece.promotionSnapshot || !('idProd' in piece && 'qty' in piece &&
        'price' in piece && 'subtotal' in piece)) return;
    const { regularSubtotal, regularCustomerSubtotal } = piecePromotionTotals(piece);
    piece.regularSubtotal = regularSubtotal;
    if (role !== 'client') piece.regularCustomerSubtotal = regularCustomerSubtotal;
  };
  if ('idUser' in output && 'priceT' in output && Array.isArray(output.pieces)) {
    output.pieceSummary = estimatePieceSummary(output.pieces);
    if (['admin', 'operator', 'dealer'].includes(role) && (output.dealerModeSnapshot || output.dealerNetwork)
        && output.customerTaxRate != null) {
      output.customerTaxPercent = new Decimal(String(output.customerTaxRate)).times(100).toString();
    }
    output.pieces.forEach(addPromotion);
  } else {
    // The piece calculator and both revision previews return a single piece.
    addPromotion(output);
  }
}
