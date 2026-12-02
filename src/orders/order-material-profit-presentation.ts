import type { NetworkProfitBreakdown } from '@/common/network-profit-breakdown';
import type { buildMaterialEarningsReport } from '@/referrals/referral-report';
import { referralMaterialSettlement } from '@/referrals/referral-rewards';

type ProvisionalReason = 'MATERIAL_BALANCE' | 'PROCESSING_COST' | 'MATERIAL_REVIEW';
type Report = ReturnType<typeof buildMaterialEarningsReport>;

function provisionalReason(estimate: Parameters<typeof referralMaterialSettlement>[0]): ProvisionalReason | undefined {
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

/** Order display only. Does not change amounts, plan terms, or payout eligibility. */
export function orderMaterialProfitPresentation(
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
      company: { ...breakdown.company, expectedMaterialProvisionalReason: realPool ? reason : undefined },
    } : null,
  };
}
