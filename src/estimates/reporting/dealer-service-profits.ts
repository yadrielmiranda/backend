import Decimal from 'decimal.js';
import type { EstimateCustomerChargeSummary } from '../estimate-customer-charges.summary';

type Earnings = { amount?: unknown } | null;
type EarningsView = {
  dealerModeSnapshot?: string | null;
  dealerNetwork?: { level?: string; viewerIsOwner?: boolean; canAssist?: boolean } | null;
  customerChargesSummary?: EstimateCustomerChargeSummary | null;
  dealerEarnings?: Earnings;
  subdealerEarnings?: Earnings;
};

// Only the owner earns the service increases. The material plan supplied to
// this function has already been selected for the current viewer.
export function dealerServiceProfits(view: EarningsView, summary = view.customerChargesSummary): {
  dealer?: number | null; dealerTotal?: number | null;
  subdealer?: number | null; subdealerTotal?: number | null;
} {
  const network = view.dealerNetwork;
  if (view.dealerModeSnapshot !== 'INTERNAL' || network?.canAssist === false) return {};
  const known = summary && !summary.customerTotalIncomplete && !summary.systemTotalIncomplete &&
    !summary.lines.some(line => line.needsReview) && summary.customerTotal != null && summary.systemTotal != null;
  const profit = known ? new Decimal(summary.customerTotal).minus(summary.systemTotal).toDecimalPlaces(2) : null;
  const total = (plan: Earnings) => profit && plan?.amount != null
    ? profit.plus(String(plan.amount)).toDecimalPlaces(2).toNumber() : null;
  if (!network || network.viewerIsOwner) {
    return { dealer: profit?.toNumber() ?? null, dealerTotal: total(view.dealerEarnings) };
  }
  if (network.level === 'SUBDEALER' && view.subdealerEarnings) {
    return { subdealer: profit?.toNumber() ?? null, subdealerTotal: total(view.subdealerEarnings) };
  }
  return {};
}
