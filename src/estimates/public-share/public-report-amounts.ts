import Decimal from 'decimal.js';
import { piecePromotionTotals } from '../reporting/estimate-display-amounts';
import { reportAmounts } from '../reporting/estimate-report-amounts';
import { estimatePieceSummary } from '../reporting/estimate-piece-summary';

// Apply to the already redacted HTTP response only. The stored agreement, its
// signing data and the change comparison continue to use the original snapshot.
export function withPublicReportAmounts<T extends Record<string, any>>(report: T) {
  const pieceSummary = estimatePieceSummary(report.pieces);
  if (report.publicPricingMode === 'total') return { ...report, pieceSummary };
  const amounts = reportAmounts(report, {
    manual: report.manualDiscountSummary?.payer === 'CUSTOMER' ? report.manualDiscountSummary : null,
    hidePromotions: report.customerPromotionsVisible === false,
  });
  return {
    ...report,
    pieceSummary,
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
