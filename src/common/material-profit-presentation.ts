import type { Prisma } from '@prisma/client';
import { buildNetworkProfitBreakdown, type MaterialProvisionalReason, type NetworkProfitAmount, type NetworkProfitBreakdown } from './network-profit-breakdown';
import { SavedDealerEarningsPlanError, validateSavedEarningsPlan } from './dealer-earnings';
import { networkSnapshot } from '@/dealer-network/dealer-network';
import { hasEstimatePaymentHistory } from '@/estimates/estimate-lifecycle-policy';
import { withCurrentPaymentPlan } from '@/payment-plans/payment-schedule';
import { buildMaterialEarningsReport, type ReferralCostsSummary, type ReferralMaterialProfitsSummary } from '@/referrals/referral-report';
import { referralMaterialSettlement } from '@/referrals/referral-rewards';

type Report = ReturnType<typeof buildMaterialEarningsReport>;

type DealerCompanyProfitSource = {
  idUser?: number;
  dealerModeSnapshot?: string | null;
  dealerNetworkSnapshot?: unknown;
  dealerEarningsPlanSnapshot?: unknown;
  order?: { rateReal?: unknown; dealerModeSnapshot?: string | null } | null;
  materialProcessingCostPending?: boolean;
  referralCosts?: ReferralCostsSummary;
  materialProfits?: (ReferralMaterialProfitsSummary & { materialProvisionalReason?: MaterialProvisionalReason }) | null;
  networkProfitBreakdown?: NetworkProfitBreakdown | null;
};

/** Only a current root dealer may see the company's share of their own real-profit plan. */
export function dealerCompanyMaterialProfit(
  estimate: DealerCompanyProfitSource,
  viewerId?: number,
  viewerParentDealerId?: number | null,
): { material: NetworkProfitAmount; materialProvisionalReason: MaterialProvisionalReason | null } | undefined {
  if (viewerId == null || viewerParentDealerId !== null) return;
  const snapshot = networkSnapshot(estimate);
  if (snapshot) {
    const root = snapshot.nodes[0];
    if (root.id !== viewerId || root.level !== 'DEALER' || root.mode !== 'INTERNAL' || snapshot.rootMode !== 'INTERNAL') return;
  } else if (estimate.idUser !== viewerId || (estimate.order?.dealerModeSnapshot ?? estimate.dealerModeSnapshot) !== 'INTERNAL') {
    return;
  }
  try {
    const plan = validateSavedEarningsPlan(snapshot ? snapshot.earningsPlan : estimate.dealerEarningsPlanSnapshot);
    if (plan.basis !== 'REAL_PROFIT' || Number(plan.percent) <= 0) return;
  } catch (error) {
    if (error instanceof SavedDealerEarningsPlanError) return;
    throw error;
  }

  const company = snapshot ? estimate.networkProfitBreakdown?.company : undefined;
  if (company) {
    const { amount, status } = company.materialReal;
    return { material: { amount, status }, materialProvisionalReason: company.materialProvisionalReason ?? null };
  }
  const report = estimate.materialProfits ? estimate : buildMaterialEarningsReport(estimate);
  const profits = report.materialProfits;
  if (!profits) return;
  const amount = profits.authenticRealProfit;
  const referralStatus = 'referralCosts' in report ? report.referralCosts?.status : undefined;
  const status = amount != null ? 'CALCULATED' : referralStatus === 'PENDING_REVIEW' ? 'PENDING_REVIEW'
    : profits.processingCostStatus === 'PENDING' || referralStatus === 'PENDING_COST' ? 'PENDING_COST'
    : 'PENDING_REAL_COST';
  const reason = estimate.materialProfits?.materialProvisionalReason ?? (status === 'PENDING_COST' ? 'PROCESSING_COST' : null);
  return { material: { amount, status }, materialProvisionalReason: reason };
}

function provisionalReason(estimate: Parameters<typeof referralMaterialSettlement>[0]): MaterialProvisionalReason | undefined {
  try {
    const settlement = referralMaterialSettlement(estimate);
    if (settlement.review) return 'MATERIAL_REVIEW';
    if (settlement.balance.gt(0)) return 'MATERIAL_BALANCE';
    return estimate.materialProcessingCostPending ? 'PROCESSING_COST' : undefined;
  } catch {
    // Do not claim a final profit when historical material allocation cannot be read.
    return 'MATERIAL_REVIEW';
  }
}

/** Annotates amounts for display without changing plan terms or payout eligibility. */
export function materialProfitPresentation(
  report: Report,
  breakdown: NetworkProfitBreakdown | null,
  estimate: Parameters<typeof referralMaterialSettlement>[0],
) {
  const reason = report.materialProfits ? provisionalReason(estimate) : undefined;
  const dealer = report.dealerEarnings;
  const subdealer = report.subdealerEarnings;
  const nonzeroShare = (percent: string) => Number(percent) > 0;
  const realPool = Boolean(dealer?.basis === 'REAL_PROFIT' && nonzeroShare(dealer.percent));
  const dealerReason = realPool && !(subdealer?.basis === 'AVAILABLE_PROFIT' && Number(subdealer.percent) === 100) ? reason : undefined;
  const subdealerReason = realPool && subdealer?.basis === 'AVAILABLE_PROFIT' && nonzeroShare(subdealer.percent) ? reason : undefined;
  const companyReason = estimate.order?.rateReal != null || realPool ? reason : undefined;
  return {
    ...report,
    dealerEarnings: dealer ? { ...dealer, materialProvisionalReason: dealerReason } : null,
    subdealerEarnings: subdealer ? { ...subdealer, materialProvisionalReason: subdealerReason } : subdealer === null ? null : undefined,
    materialProfits: report.materialProfits ? {
      ...report.materialProfits, materialProvisionalReason: reason,
      expectedMaterialProvisionalReason: realPool ? reason : undefined,
    } : null,
    networkProfitBreakdown: breakdown ? {
      ...breakdown,
      members: breakdown.members.map(member => ({
        ...member,
        materialProvisionalReason: member.mode !== 'INTERNAL' ? undefined
          : member.level === 'DEALER' ? dealerReason : member.level === 'SUBDEALER' ? subdealerReason : undefined,
      })),
      company: {
        ...breakdown.company,
        materialProvisionalReason: companyReason ?? null,
        expectedMaterialProvisionalReason: realPool ? reason : undefined,
      },
    } : null,
  };
}

export async function buildDetailProfitReport(
  db: Prisma.TransactionClient,
  estimate: Parameters<typeof withCurrentPaymentPlan>[1] & { order?: object | null },
) {
  const report = buildMaterialEarningsReport(estimate);
  const breakdown = buildNetworkProfitBreakdown(estimate);
  if (!report.materialProfits || (!estimate.order && !hasEstimatePaymentHistory(estimate.payments ?? []))) {
    return { ...report, networkProfitBreakdown: breakdown };
  }
  return materialProfitPresentation(report, breakdown, await withCurrentPaymentPlan(db, estimate));
}
