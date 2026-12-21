import Decimal from 'decimal.js';
import type { EstimateDiscountSummary } from '../discounts/estimate-discount';
import { piecePromotionTotals } from '../reporting/estimate-display-amounts';
import { reportAmounts } from '../reporting/estimate-report-amounts';
import { estimatePieceSummary } from '../reporting/estimate-piece-summary';

// When the dealer sets customer charges, service bases and discount rules
// (including percentages) can reveal the prices before the dealer's markup.
function customerChargeDiscount(discount: EstimateDiscountSummary, customerProjectTotal: number) {
  return {
    scope: discount.scope,
    payer: discount.payer,
    lockedAt: discount.lockedAt,
    discount: discount.discount,
    projectTotal: customerProjectTotal.toFixed(2),
    material: discount.material,
    installation: { discount: discount.installation?.discount },
    permit: { discount: discount.permit?.discount },
    city: { discount: discount.city?.discount },
  };
}

// Filter both live links and saved contracts at the HTTP boundary. Signing
// and change comparisons must continue to use the untouched snapshot.
export function withPublicReportAmounts<T extends Record<string, any>>(report: T) {
  const pieceSummary = estimatePieceSummary(report.pieces);
  if (report.publicPricingMode === 'total') return { ...report, pieceSummary, manualDiscountSummary: undefined };
  const hidePromotions = report.customerPromotionsVisible === false;
  const manual = !hidePromotions && report.manualDiscountSummary?.payer === 'CUSTOMER'
    ? report.manualDiscountSummary : null;
  const amounts = reportAmounts(report, { manual, hidePromotions });
  return {
    ...report,
    pieceSummary,
    manualDiscountSummary: manual && report.customerChargesSummary
      ? customerChargeDiscount(manual, amounts.customerProjectTotal)
      : manual ?? undefined,
    reportAmounts: {
      customer: amounts.customer,
      customerProjectTotal: amounts.customerProjectTotal,
      customerServiceCharges: amounts.customerServiceCharges,
      serviceDiscount: amounts.serviceDiscount,
      otherServiceDiscount: amounts.otherServiceDiscount,
      ...(!report.customerChargesSummary && report.installationSummary && {
        installationBase: amounts.installationBase,
        installationAfterDiscount: amounts.installationAfterDiscount,
      }),
    },
    pieces: report.pieces.map(piece => ({
      ...piece,
      // Only old reports may lack saved line totals. Use their own unit price.
      customerSubtotal: piece.customerSubtotal ??
        new Decimal(String(piece.customerPrice ?? 0)).times(piece.qty ?? 0).toFixed(2),
      ...(report.customerPromotionsVisible !== false && piece.regularCustomerPrice != null && {
        regularCustomerSubtotal: piecePromotionTotals({
          qty: piece.qty, regularCustomerPrice: piece.regularCustomerPrice, promotionSnapshot: true,
        }).regularCustomerSubtotal,
      }),
    })),
  };
}
