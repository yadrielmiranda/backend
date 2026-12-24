import { CompanyProfitCapture, CompanyProfitOrder, CompanyProfitPlan, Prisma, StripeProcessingCost } from '@prisma/client';
import Decimal from 'decimal.js';
import { isDeepStrictEqual } from 'node:util';
import { networkSnapshot } from '@/dealer-network/dealer-network';
import { buildMaterialEarningsReport, directMaterialProfits, referralReportOrderInclude } from '@/referrals/referral-report';
import { referralMaterialSettlement, referralRewardEstimateInclude } from '@/referrals/referral-rewards';
import { cents } from '@/payments/payment-accounting';
import { buildInstallationProcessingShare } from '@/payments/installation-processing-cost';
import { calculateEstimateDiscount } from '@/estimates/discounts/estimate-discount';
import { retainedDepositCharges } from '@/payments/processing-costs';
import { internalCustomerChargeAdditionsForEstimate } from '@/estimates/estimate-customer-charges.summary';
import { inspectLoadedProfitReceiptGroup, inspectProfitReceiptGroup } from './company-profit-receipt-identity';
import { legacyRoundingChanges, materialRoundingAvailable, resizeMaterialSplit } from './company-profit-material-rounding';
import { UnknownRoundingPrefixError } from './company-profit-rounding-math';

const estimateInclude = {
  ...referralRewardEstimateInclude,
  order: { include: referralReportOrderInclude },
} satisfies Prisma.EstimateInclude;
type Estimate = Prisma.EstimateGetPayload<{ include: typeof estimateInclude }>;
const receiptInclude = {
  payment: { select: { idEst: true, type: true } },
  allocations: { include: { refund: { select: { status: true } } } },
} satisfies Prisma.PaymentReceiptInclude;
type Receipt = Prisma.PaymentReceiptGetPayload<{ include: typeof receiptInclude }>;
type Capture = { stripeChargeId: string; effectiveAt: Date };
type OrderShares = Pick<CompanyProfitOrder, 'materialImpactBps' | 'authenticYadrielBps' | 'yadrielUserId' | 'anthonyUserId' | 'dealerUserId' | 'subdealerUserId'>;
// The original ledger predated editable rates. Its fixed rule is the migration default.
export const originalRates = { materialImpactBps: 5000, authenticYadrielBps: 5000, installationImpactBps: 10000 } as const;
const omitEditorRates = { materialImpactBps: true, authenticYadrielBps: true, installationImpactBps: true } as const;
type MaterialAmounts = { material: number; dealer: number; subdealer: number };
type Balances = MaterialAmounts & { installation: number; impactPlus: number; yadriel: number; anthony: number };
const balanceKeys = ['material', 'dealer', 'subdealer', 'installation', 'impactPlus', 'yadriel', 'anthony'] as const;
const componentKeys = ['material', 'installation', 'permit', 'city', 'other'] as const;
const empty = (): Balances => ({ material: 0, dealer: 0, subdealer: 0, installation: 0, impactPlus: 0, yadriel: 0, anthony: 0 });
const money = (value: number) => new Decimal(value).div(100).toFixed(2);
const signed = (value: unknown) => {
  const amount = new Decimal(String(value)).mul(100);
  if (!amount.isInteger() || !Number.isSafeInteger(amount.toNumber())) throw new Error('Invalid financial amount.');
  return amount.toNumber();
};
const asRecord = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
function ratio(amount: number, numerator: number, denominator: number) {
  const product = BigInt(Math.abs(amount)) * BigInt(numerator);
  const divisor = BigInt(denominator);
  const rounded = product / divisor + (2n * (product % divisor) >= divisor ? 1n : 0n);
  return Number(rounded) * Math.sign(amount);
}

function dealerAccounts(estimate: Estimate) {
  try {
    const network = networkSnapshot(estimate);
    if (network) return {
      dealerUserId: network.nodes.find(node => node.level === 'DEALER' && node.mode === 'INTERNAL')?.id ?? null,
      subdealerUserId: network.nodes.find(node => node.level === 'SUBDEALER' && node.mode === 'INTERNAL')?.id ?? null,
    };
    return { dealerUserId: (estimate.order?.dealerModeSnapshot ?? estimate.dealerModeSnapshot) === 'INTERNAL' ? estimate.idUser : null,
      subdealerUserId: null };
  } catch {
    // The financial report also rejects this snapshot and places the material under review.
    return { dealerUserId: null, subdealerUserId: null };
  }
}

// Use the existing Company amount and saved dealer plan at each fee basis. The difference between
// successive bases charges the fee to the capture that incurred it, exactly once, including
// the dealer's share when the saved plan uses real profit. Never apply today's dealer terms.
function materialReport(estimate: Estimate, materialFee: number) {
  const basis = { ...estimate, materialProcessingCost: money(materialFee), materialProcessingCostPending: false };
  const report = buildMaterialEarningsReport(basis);
  const profits = report.materialProfits ?? directMaterialProfits(basis, estimate.order);
  const dealerRate = report.dealerEarnings?.basis === 'REAL_PROFIT' ? Number(report.dealerEarnings.percent) : 0;
  const subdealerRate = report.subdealerEarnings?.basis === 'AVAILABLE_PROFIT' ? Number(report.subdealerEarnings.percent) : 0;
  const roundedDealer = dealerRate > 0 && dealerRate < 100;
  const roundedSubdealer = dealerRate > 0 && subdealerRate > 0 && subdealerRate < 100;
  const referral = asRecord(estimate.order.referralReward?.terms);
  // Each partial percentage rounds its own cumulative cents; the referral also has a zero
  // floor. A missing earlier fee can change the marginal result only for exposed parties.
  const realReferral = referral.mode === 'DEALER_PLAN' && referral.earningsPlan?.basis === 'REAL_PROFIT' &&
    Number(referral.earningsPlan.percent) > 0;
  return {
    material: profits.authenticRealProfit == null ? null : signed(profits.authenticRealProfit),
    expected: profits.authenticExpectedProfit,
    dealer: report.dealerEarnings ? (report.dealerEarnings.amount == null ? null : signed(report.dealerEarnings.amount)) : 0,
    subdealer: report.subdealerEarnings ? (report.subdealerEarnings.amount == null ? null : signed(report.subdealerEarnings.amount)) : 0,
    openingFeeMatters: {
      material: roundedDealer || realReferral,
      dealer: subdealerRate < 100 && (roundedDealer || roundedSubdealer),
      subdealer: subdealerRate > 0 && (roundedDealer || roundedSubdealer),
    },
  };
}

// The payment schedule holds a refund for an administrator's commercial decision. For the
// received-profit report, a request moves no money, a successful refund reduces cash, and
// only an approved credit changes the sale. Remove the schedule hold in this read-only
// projection solely when the underlying receipts reproduce every recorded cash/credit total.
async function confirmedCashEstimate(tx: Prisma.TransactionClient, estimate: Estimate): Promise<Estimate> {
  if (!estimate.order?.referralReward) return estimate;
  const held = estimate.payments.filter(payment => payment.refundReviewPending);
  if (!held.length) return estimate;
  const receipts = await tx.paymentReceipt.findMany({
    where: { paymentId: { in: held.map(payment => payment.id) } },
    select: { paymentId: true, baseAmount: true, currency: true, allocations: { select: {
      amount: true, baseAmount: true, creditAmount: true, refund: { select: { status: true, reviewedAt: true } },
    } } },
  });
  const verified = new Set<number>();
  for (const payment of held) {
    const items = receipts.filter(receipt => receipt.paymentId === payment.id);
    if (!items.length || !payment.netPaidBaseAmount || items.some(receipt => receipt.currency !== payment.currency)) continue;
    let received = new Prisma.Decimal(0), refunded = new Prisma.Decimal(0), credit = new Prisma.Decimal(0);
    let open = new Prisma.Decimal(0), hasOpen = false, valid = true;
    for (const receipt of items) {
      received = received.plus(receipt.baseAmount);
      for (const allocation of receipt.allocations) {
        const { status, reviewedAt } = allocation.refund;
        if (!['pending', 'requires_action', 'succeeded', 'failed', 'canceled'].includes(status) ||
          allocation.baseAmount.lt(0) || allocation.baseAmount.gt(allocation.amount)) valid = false;
        if (status === 'succeeded') {
          received = received.minus(allocation.baseAmount);
          refunded = refunded.plus(allocation.amount);
        }
        if (reviewedAt) credit = credit.plus(allocation.creditAmount);
        else if (['pending', 'requires_action', 'succeeded'].includes(status)) {
          open = open.plus(allocation.baseAmount);
          hasOpen = true;
        }
      }
    }
    if (valid && hasOpen && received.eq(payment.netPaidBaseAmount) && refunded.eq(payment.refundedAmount) &&
      credit.eq(payment.refundCreditAmount) && open.eq(payment.refundReviewBaseAmount)) verified.add(payment.id);
  }
  return { ...estimate, payments: estimate.payments.map(payment => verified.has(payment.id)
    ? { ...payment, refundReviewPending: false, refundReviewBaseAmount: new Prisma.Decimal(0) } : payment) };
}

// A payment can span several charges, including receipts outside the profit plan.
// Verify the whole payment, but deduct each transfer only from its source receipt.
// Spending or freezing credit changes availability, never the original transfer.
async function materialTransfersByReceipt(tx: Prisma.TransactionClient, estimate: Estimate) {
  const byReceipt = new Map<number, number>();
  const remaining = new Map(estimate.payments.map(payment => [payment.id, signed(payment.creditTransferred ?? 0)]));
  if (![...remaining.values()].some(value => value !== 0)) return byReceipt;
  const lots = await tx.creditLot.findMany({
    where: { estimateId: estimate.id },
    select: { receiptId: true, amount: true, returned: true, receipt: { select: { paymentId: true } } },
  });
  for (const lot of lots) {
    // Successful returns are already included in the processor's refund allocation.
    const amount = signed(lot.amount), returned = signed(lot.returned);
    const net = amount - returned;
    const pending = remaining.get(lot.receipt.paymentId);
    if (pending == null || returned < 0 || net < 0 || net > pending) return null;
    remaining.set(lot.receipt.paymentId, pending - net);
    byReceipt.set(lot.receiptId, (byReceipt.get(lot.receiptId) ?? 0) + net);
  }
  return [...remaining.values()].some(value => value !== 0) ? null : byReceipt;
}

type CaptureFacts = {
  principal: number; fee: number; materialAffected: boolean; installation: number; installationDealer: number;
  reasons: string[]; evidence: Record<string, Prisma.InputJsonValue>;
};
function captureFacts(receipts: Receipt[], cost: StripeProcessingCost | undefined, estimateId: number, transfers: Map<number, number> | null,
  deposit?: 'DEPOSIT' | 'MIXED'): CaptureFacts {
  const facts: CaptureFacts = { principal: 0, fee: 0, materialAffected: false, installation: 0, installationDealer: 0, reasons: [],
    evidence: { receiptIds: receipts.map(row => row.id), refundIds: [] } };
  const pending = (reason: string) => { facts.reasons.push(reason); return facts; };
  try {
    const refundTotals = new Map<string, number>();
    const requested = new Map<string, number>();
    const refundStates = new Map<string, string>();
    for (const receipt of receipts) {
      for (const allocation of receipt.allocations) {
        const status = allocation.refund.status;
        refundStates.set(allocation.refundId, status);
        requested.set(allocation.refundId, (requested.get(allocation.refundId) ?? 0) + cents(allocation.amount));
        if (status === 'succeeded') refundTotals.set(allocation.refundId,
          (refundTotals.get(allocation.refundId) ?? 0) + cents(allocation.amount));
      }
    }
    facts.evidence.refundIds = [...refundTotals.keys()].sort();
    facts.evidence.refunds = [...refundStates].sort(([a], [b]) => a.localeCompare(b))
      .map(([id, status]) => ({ id, status, requestedAmount: money(requested.get(id)), amount: money(refundTotals.get(id) ?? 0) }));
    if ([...refundStates.values()].some(status => ['pending', 'requires_action'].includes(status))) facts.reasons.push('REFUND_PENDING');
    if (!receipts.length || receipts.some(row => row.payment.idEst !== estimateId || row.currency.toLowerCase() !== 'usd'))
      return pending('RECEIPT_REVIEW');
    if (deposit === 'MIXED') return pending('RECEIPT_REVIEW');
    if (deposit === 'DEPOSIT') {
      facts.evidence.retainedInstallationDeposit = true;
      facts.evidence.materialPrincipal = '0.00';
      facts.evidence.materialProcessingCost = '0.00';
    }
    if (receipts.some(row => asRecord(row.processingCostSnapshot).version !== 1 ||
      asRecord(row.processingCostSnapshot).allocationPending)) return pending('RECEIPT_REVIEW');
    if (!cost || cost.status === 'PENDING') return pending('PROCESSING_PENDING');
    if (cost.status !== 'CONFIRMED' || cost.currency.toLowerCase() !== 'usd' || cost.estimateId !== estimateId)
      return pending('PROCESSING_REVIEW');
    const saved = asRecord(cost.allocationSnapshot);
    const validComponents = (value: unknown) => {
      const obj = asRecord(value);
      return Object.keys(obj).length === componentKeys.length &&
        componentKeys.every(key => typeof obj[key] === 'string');
    };
    if (saved.version !== 1 || !Array.isArray(saved.receipts) || !Array.isArray(saved.refunds) ||
      !validComponents(saved.components) ||
      saved.receipts.length !== receipts.length || saved.refunds.length !== refundTotals.size ||
      new Set(saved.refunds.map(row => row.refundId)).size !== saved.refunds.length ||
      saved.refunds.some(row => !validComponents(row.components) || cents(row.amount) !== refundTotals.get(row.refundId) ||
        componentKeys.reduce((sum, key) => sum + cents(row.components[key]), 0) !== cents(row.amount))) return pending('RECEIPT_REVIEW');
    const amounts = componentKeys.map(() => 0);
    let transferred = 0;
    for (const [index, receipt] of receipts.entries()) {
      const frozen = asRecord(receipt.processingCostSnapshot);
      const row = saved.receipts[index];
      if (!row || row.receiptId !== receipt.id || frozen.version !== 1 || frozen.allocationPending ||
        !validComponents(frozen.components) || !isDeepStrictEqual(row.components, frozen.components) ||
        row.materialSurcharge !== frozen.materialSurcharge || row.total !== frozen.total ||
        cents(row.surchargeAmount) !== cents(receipt.surchargeAmount) ||
        componentKeys.reduce((sum, key) => sum + cents(row.components[key]), 0) !== cents(receipt.amount) ||
        cents(row.total) !== cents(receipt.amount) || cents(receipt.baseAmount) + cents(receipt.surchargeAmount) !== cents(receipt.amount))
        return pending('RECEIPT_REVIEW');
      const credit = transfers?.get(receipt.id) ?? 0;
      if (credit) {
        const refunded = receipt.allocations.reduce((sum, a) => a.refund.status === 'succeeded' ? sum + cents(a.baseAmount) : sum, 0);
        const material = Math.min(cents(receipt.baseAmount), cents(row.components.material) - cents(row.materialSurcharge));
        if (credit + refunded > material) return pending('RECEIPT_REVIEW');
        transferred += credit;
      }
      componentKeys.forEach((key, i) => { amounts[i] += cents(row.components[key]); });
    }
    if (amounts.reduce((sum, value) => sum + value, 0) !== cents(cost.capturedAmount) ||
      componentKeys.some((key, i) => amounts[i] !== cents(saved.components[key]))) return pending('RECEIPT_REVIEW');
    // Keep refund and verification history, without treating a retained remeasurement
    // deposit as earnings from either the materials or the canceled installation.
    if (deposit === 'DEPOSIT') return facts;
    if (receipts.every(row => row.payment.type === 'INSTALLATION_DEPOSIT' &&
      asRecord(row.processingCostSnapshot).allocationPolicy === 'MATERIAL_FIRST')) {
      facts.evidence.installationDeposit = true;
      const share = asRecord(asRecord(receipts[0].processingCostSnapshot).installationShare);
      facts.evidence.depositQuoteVersion = asRecord(share.basis).quoteVersion ?? 0;
    }
    const refundedMaterial = saved.refunds.reduce((total: number, row: any) => total + cents(row.components.material), 0);
    // The revised sale already sets the profit pool. Align collected principal
    // before allocating it, keeping the actual processing fee on the charge.
    const principal = amounts[0] - refundedMaterial - cents(cost.materialSurcharge) - transferred;
    if (principal < 0 || (amounts[0] > 0 && cost.materialFee == null)) return pending('PROCESSING_REVIEW');
    facts.materialAffected = amounts[0] > 0;
    facts.principal = principal;
    facts.fee = signed(cost.materialFee ?? 0) - cents(cost.materialSurcharge);
    facts.evidence.components = saved.components;
    facts.evidence.refundedMaterialWithSurcharge = money(refundedMaterial);
    if (transferred) facts.evidence.materialCreditTransferred = money(transferred);
    facts.evidence.retainedMaterialSurcharge = cost.materialSurcharge.toFixed(2);
    facts.evidence.materialPrincipal = money(principal);
    facts.evidence.materialProcessingCost = money(facts.fee);
    if (amounts[1] > 0) {
      const installation = asRecord(saved.installationProcessing);
      if (installation.status !== 'CONFIRMED' || installation.company?.netCollected == null)
        return pending('INSTALLATION_REVIEW');
      const companyNet = signed(installation.company.netCollected);
      facts.installationDealer = signed(installation.dealer?.netCollected);
      facts.installation = companyNet;
      facts.evidence.installationCompany = installation.company;
      facts.evidence.installationProvider = installation.provider;
      facts.evidence.installationDealer = installation.dealer;
    }
    return facts;
  } catch {
    return pending('RECEIPT_REVIEW');
  }
}

// Original cumulative rule for non-balanced plans and pre-migration reconciliations.
function splitMaterial(material: number, terms: OrderShares) {
  const impactPlus = ratio(material, terms.materialImpactBps, 10000);
  const authentic = material - impactPlus;
  const yadriel = ratio(authentic, terms.authenticYadrielBps, 10000);
  return { impactPlus, yadriel, anthony: authentic - yadriel };
}

type Progress = { principal: number; fee: number; unknownFee: boolean; company: number };
// A revised quote may have removed a margin that existed at deposit time.
// Use the same limits as the subsequent checkout, keeping the receipt intact.
function depositFitsQuote(estimate: Estimate, facts: CaptureFacts) {
  const quote = estimate.installationJob?.quotes[0];
  if (!quote || quote.version === facts.evidence.depositQuoteVersion) return true;
  try {
    const additions = internalCustomerChargeAdditionsForEstimate(estimate);
    const limits = buildInstallationProcessingShare({
      quote, discountedTotal: calculateEstimateDiscount(estimate)?.installation.total,
      dealerAdditions: new Decimal(additions.installation).add(additions.custom),
    });
    return !!limits && !limits.allocationPending &&
      cents(asRecord(facts.evidence.installationProvider).collected) <= cents(limits.provider) &&
      cents(asRecord(facts.evidence.installationCompany).collected) <= cents(limits.company) &&
      cents(asRecord(facts.evidence.installationDealer).collected) <= cents(limits.dealer);
  } catch { return false; }
}

function amountsForCapture(estimate: Estimate, terms: OrderShares, facts: CaptureFacts, progress: Progress, eligiblePrincipal: number | null) {
  const balances = empty();
  // A preliminary installation quote is not an approved sale. The deposit
  // remains visible in collections while the order is awaiting approval.
  if (facts.evidence.installationDeposit && !estimate.order) {
    facts.reasons.push('ORDER_PENDING');
    return balances;
  }
  if (facts.evidence.installationDeposit && !depositFitsQuote(estimate, facts)) {
    facts.reasons.push('INSTALLATION_REVIEW');
    return balances;
  }
  balances.installation = facts.installation;
  balances.impactPlus = facts.installation;
  // Dealer installation additions belong only to the internal selling account in the frozen chain.
  const owner = terms.dealerUserId === estimate.idUser ? 'dealer' : terms.subdealerUserId === estimate.idUser ? 'subdealer' : null;
  if (owner) {
    balances[owner] = facts.installationDealer;
    try {
      const additions = internalCustomerChargeAdditionsForEstimate(estimate);
      const components = asRecord(facts.evidence.components);
      if ((cents(components.permit) && cents(additions.permit)) || (cents(components.city) && cents(additions.city)) ||
        (cents(components.other) && cents(additions.custom))) facts.reasons.push('DEALER_SERVICES_REVIEW');
    } catch { facts.reasons.push('DEALER_SERVICES_REVIEW'); }
  }
  if (!facts.materialAffected) return balances;
  if (!estimate.order) { facts.reasons.push('ORDER_PENDING'); return balances; }
  try {
    const settlement = referralMaterialSettlement(estimate);
    // Refund credit already reduces the referral-adjusted Company pool when a referral exists.
    const gross = cents(settlement.gross) - (estimate.order.referralReward ? cents(settlement.refundCredit) : 0);
    const zeroFee = materialReport(estimate, 0);
    const previous = materialReport(estimate, progress.fee);
    const current = materialReport(estimate, progress.fee + facts.fee);
    facts.evidence.materialGross = money(gross);
    facts.evidence.companyMaterialBeforeFees = zeroFee.material == null ? null : money(zeroFee.material);
    facts.evidence.expectedCompanyMaterial = zeroFee.expected;
    facts.evidence.factoryCost = estimate.order.rateReal?.toString() ?? null;
    if (eligiblePrincipal == null || gross < eligiblePrincipal || (gross <= 0 && eligiblePrincipal > 0) ||
      estimate.materialRevisions.length || (estimate.order.referralReward && settlement.review)) {
      facts.reasons.push('MATERIAL_REVIEW');
      return balances;
    }
    const totalPrincipal = progress.principal + facts.principal;
    for (const key of ['material', 'dealer', 'subdealer'] as const) {
      if ((key === 'dealer' && !terms.dealerUserId) || (key === 'subdealer' && !terms.subdealerUserId)) continue;
      if (zeroFee[key] == null || previous[key] == null || current[key] == null) {
        const reason = estimate.order.rateReal == null ? 'REAL_COST_PENDING' : 'MATERIAL_REVIEW';
        if (!facts.reasons.includes(reason)) facts.reasons.push(reason);
        continue;
      }
      if (progress.unknownFee && facts.fee !== 0 && zeroFee.openingFeeMatters[key]) {
        if (!facts.reasons.includes('PROCESSING_PENDING')) facts.reasons.push('PROCESSING_PENDING');
        facts.evidence.priorMaterialProcessingPending = true;
        continue;
      }
      // Profit excludes tax; the matching gross principal denominator includes tax in precisely
      // the same way as the frozen material receipt. Permit, city, provider and surcharge are excluded.
      const apportioned = gross ? ratio(zeroFee[key], totalPrincipal, gross) - ratio(zeroFee[key], progress.principal, gross) : 0;
      balances[key] += apportioned + current[key] - previous[key];
    }
    progress.principal = totalPrincipal;
    progress.company += balances.material;
  } catch {
    facts.reasons.push('MATERIAL_REVIEW');
  }
  return balances;
}

function advanceFeeBasis(progress: Progress, cost: StripeProcessingCost | undefined, receipts?: Receipt[]) {
  if (asRecord(cost?.allocationSnapshot).materialAffected === false) return;
  if (cost?.status === 'CONFIRMED' && cost.materialFee != null) {
    progress.fee += signed(cost.materialFee) - cents(cost.materialSurcharge);
    return;
  }
  const serviceOnly = !cost && receipts?.length && receipts.every(receipt => {
    const saved = asRecord(receipt.processingCostSnapshot);
    return saved.version === 1 && !saved.allocationPending && saved.components?.material === '0.00';
  });
  if (!serviceOnly) progress.unknownFee = true;
}

async function recordTarget(tx: Prisma.TransactionClient, capture: CompanyProfitCapture, target: Balances, facts: CaptureFacts) {
  const status = facts.reasons.length ? 'PROVISIONAL' : 'SETTLED';
  const reason = facts.reasons.join(',') || null;
  const evidence = { ...facts.evidence, status, reason };
  const changed = balanceKeys.some(key => target[key] !== signed(capture[key]));
  if (!changed && capture.revision && isDeepStrictEqual(capture.evidence, evidence)) return;
  const amounts = Object.fromEntries(balanceKeys.map(key => [key, money(target[key])])) as Record<keyof Balances, string>;
  const delta = Object.fromEntries(balanceKeys.map(key => [key, money(target[key] - signed(capture[key]))])) as Record<keyof Balances, string>;
  const revision = capture.revision + 1;
  const previous = asRecord(capture.evidence);
  const refundStatusChanged = !isDeepStrictEqual(previous.refunds ?? [], facts.evidence.refunds ?? []);
  const confirmedRefundChanged = !isDeepStrictEqual(previous.refundIds ?? [], facts.evidence.refundIds ?? []);
  const kind = confirmedRefundChanged && changed ? 'REFUND' : status === 'PROVISIONAL' || (refundStatusChanged && !changed)
    ? 'REVIEW' : revision === 1 ? 'RECOGNITION' : 'ADJUSTMENT';
  await tx.companyProfitEntry.create({ data: { stripeChargeId: capture.stripeChargeId, revision, kind, ...delta, evidence } });
  await tx.companyProfitCapture.update({ where: { stripeChargeId: capture.stripeChargeId }, data: {
    revision, status, reason, ...amounts, evidence,
  } });
}

// A rollout can temporarily run newer code against either of the two older ledger schemas.
// Already assigned earnings and refunds still reconcile; no new charge is eligible before
// the automatic-enrollment migration has committed its UTC boundary.
async function orderShares(tx: Prisma.TransactionClient, estimateId: number): Promise<OrderShares | null> {
  try {
    return await tx.companyProfitOrder.findUnique({ where: { estimateId } });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
    if (error.code === 'P2021' && String(error.meta?.table).includes('company_profit_orders')) return null;
    if (error.code !== 'P2022' || !/materialImpactBps|authenticYadrielBps|installationImpactBps/.test(String(error.meta?.column))) throw error;
    const legacy = await tx.companyProfitOrder.findUnique({ where: { estimateId }, omit: omitEditorRates });
    return legacy ? { ...legacy, ...originalRates } : null;
  }
}

export async function readCompanyProfitEnrollment(tx: Prisma.TransactionClient) {
  try {
    return await tx.companyProfitEnrollment.findUnique({ where: { id: 1 } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2021' &&
      String(error.meta?.table).includes('company_profit_enrollment')) return null;
    throw error;
  }
}

async function rememberCapture(tx: Prisma.TransactionClient, estimateId: number, capture: Capture) {
  const where = { stripeChargeId: capture.stripeChargeId };
  const existing = await tx.companyProfitCapture.findUnique({ where, select: { estimateId: true, effectiveAt: true } }) ??
    await tx.companyProfitPendingCapture.findUnique({ where });
  if (existing) return existing.estimateId === estimateId && +existing.effectiveAt === +capture.effectiveAt;
  await tx.companyProfitPendingCapture.create({ data: { ...capture, estimateId } });
  return true;
}

async function freezePlan(tx: Prisma.TransactionClient, estimate: Estimate, at: Date) {
  // A checkout can already hold an older REPEATABLE READ snapshot. A current locking read
  // serializes the choice of terms against a publisher even while that publisher is committing.
  await tx.$queryRaw`SELECT id FROM company_profit_plan_lock WHERE id = 1 LOCK IN SHARE MODE`;
  const [interval] = await tx.$queryRaw<CompanyProfitPlan[]>`SELECT * FROM company_profit_plans
    WHERE effectiveAt <= ${at} AND validatedAt IS NOT NULL AND
    ((enabled = TRUE AND retiredAt IS NULL) OR retiredAt > ${at})
    ORDER BY effectiveAt DESC, version DESC LIMIT 1 LOCK IN SHARE MODE`;
  // A previously scheduled version can leave a gap after the fixed cutoff. Only an explicit
  // first confirmation under the new policy may supply the beneficiary accounts for it.
  const plan = interval ?? (await tx.$queryRaw<CompanyProfitPlan[]>`SELECT p.* FROM company_profit_plans p
    JOIN company_profit_enrollment e ON e.firstConfirmedPlanId = p.id WHERE e.id = 1 LOCK IN SHARE MODE`)[0];
  if (!plan || !plan.validatedAt || plan.ruleVersion !== 1 || plan.installationImpactBps !== 10000 ||
      ![plan.materialImpactBps, plan.authenticYadrielBps].every(bps => Number.isInteger(bps) && bps >= 0 && bps <= 10000) ||
      !plan.yadrielUserId || !plan.anthonyUserId || plan.yadrielUserId === plan.anthonyUserId) return null;
  return tx.companyProfitOrder.create({ data: {
    estimateId: estimate.id, planId: plan.id, planVersion: plan.version, effectiveAt: plan.effectiveAt, ruleVersion: plan.ruleVersion,
    materialImpactBps: plan.materialImpactBps, authenticYadrielBps: plan.authenticYadrielBps,
    installationImpactBps: plan.installationImpactBps, yadrielUserId: plan.yadrielUserId,
    anthonyUserId: plan.anthonyUserId, ...dealerAccounts(estimate),
  } });
}

/** The caller supplies a verified Stripe capture time. A refresh can promote durable pending
 * captures or adjust the existing ledger, without discovering historical payments by order date. */
export async function reconcileCompanyProfit(tx: Prisma.TransactionClient, estimateId: number, capture?: Capture): Promise<void> {
  if (!tx.companyProfitOrder?.findUnique) return;
  if (capture && (!capture.stripeChargeId || !Number.isFinite(capture.effectiveAt?.getTime()))) return;
  await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
  const enrollment = await readCompanyProfitEnrollment(tx);
  let terms = await orderShares(tx, estimateId);
  if (capture && enrollment) {
    const identity = await inspectProfitReceiptGroup(tx, { estimateId, stripeChargeId: capture.stripeChargeId },
      enrollment.cutoffAt, capture.effectiveAt);
    if (capture.effectiveAt >= enrollment.cutoffAt && identity.state !== 'review' &&
        !await rememberCapture(tx, estimateId, capture)) return;
  }
  const waiting = enrollment ? await tx.companyProfitPendingCapture.findMany({
    where: { estimateId, effectiveAt: { gte: enrollment.cutoffAt } }, orderBy: [{ effectiveAt: 'asc' }, { stripeChargeId: 'asc' }],
  }) : [];
  if (!terms && !waiting.length) return;
  const ordered = { where: { estimateId }, orderBy: [{ effectiveAt: 'asc' }, { stripeChargeId: 'asc' }] } satisfies Prisma.CompanyProfitCaptureFindManyArgs;
  let captures = await tx.companyProfitCapture.findMany(ordered);
  const groups = [...captures, ...waiting];
  const receiptQuery = { where: { stripeChargeId: { in: groups.map(row => row.stripeChargeId) } }, orderBy: { id: 'asc' } } as const;
  const receipts = enrollment ? await tx.paymentReceipt.findMany({ ...receiptQuery,
    include: { ...receiptInclude, companyProfitReview: { select: { receiptId: true } } } }) :
    (await tx.paymentReceipt.findMany({ ...receiptQuery, include: receiptInclude })).map(r => ({ ...r, companyProfitReview: null }));
  const byCharge = new Map<string, typeof receipts>();
  for (const receipt of receipts) {
    const group = byCharge.get(receipt.stripeChargeId) ?? [];
    group.push(receipt);
    byCharge.set(receipt.stripeChargeId, group);
  }
  const needsIdentityReview = new Set<string>();
  if (enrollment) for (const row of groups) {
    if (row.effectiveAt < enrollment.cutoffAt) continue;
    const identity = await inspectLoadedProfitReceiptGroup(tx, row, enrollment.cutoffAt, byCharge.get(row.stripeChargeId) ?? [], row.effectiveAt);
    if (identity.state === 'review') needsIdentityReview.add(row.stripeChargeId);
  }
  const pending = waiting.filter(row => !needsIdentityReview.has(row.stripeChargeId));
  if (!terms && !pending.length) return;
  const estimate = await tx.estimate.findUniqueOrThrow({ where: { id: estimateId }, include: estimateInclude });
  if (!terms) terms = await freezePlan(tx, estimate, pending[0].effectiveAt);
  if (!terms) return;
  if (pending.length) {
    // During hand-off an older handler may have booked a capture that is still in the queue.
    // Only remove it when the existing ledger agrees on the charge's time and owner.
    const existing = await tx.companyProfitCapture.findMany({
      where: { stripeChargeId: { in: pending.map(row => row.stripeChargeId) } },
      select: { stripeChargeId: true, estimateId: true, effectiveAt: true },
    });
    const booked = new Map(existing.map(row => [row.stripeChargeId, row]));
    const missing = pending.filter(row => !booked.has(row.stripeChargeId));
    if (missing.length) await tx.companyProfitCapture.createMany({ data: missing });
    const promoted = pending.filter(row => {
      const prior = booked.get(row.stripeChargeId);
      return !prior || (prior.estimateId === estimateId && +prior.effectiveAt === +row.effectiveAt);
    });
    await tx.companyProfitPendingCapture.deleteMany({ where: { estimateId, stripeChargeId: { in: promoted.map(row => row.stripeChargeId) } } });
    if (missing.length) captures = await tx.companyProfitCapture.findMany(ordered);
  }
  const costs = await tx.stripeProcessingCost.findMany({ where: { estimateId } });
  const enrolled = new Set(captures.map(row => row.stripeChargeId));
  const costByCharge = new Map(costs.map(cost => [cost.stripeChargeId, cost]));
  const deposits = await retainedDepositCharges(tx, estimate, [...new Set([...enrolled, ...costByCharge.keys()])]);
  const transfers = await materialTransfersByReceipt(tx, estimate);
  const facts = captures.map(row => {
    if (!needsIdentityReview.has(row.stripeChargeId))
      return captureFacts(byCharge.get(row.stripeChargeId) ?? [], costByCharge.get(row.stripeChargeId),
        estimateId, transfers, deposits.get(row.stripeChargeId));
    // Do not reverse or increase previously recognized earnings on contradictory identity.
    // Preserve the last audited basis for the unaffected installments on this same order.
    const evidence = asRecord(row.evidence);
    return { principal: signed(evidence.materialPrincipal ?? 0), fee: signed(evidence.materialProcessingCost ?? 0),
      materialAffected: false, installation: 0, installationDealer: 0, reasons: ['RECEIPT_IDENTITY_REVIEW'], evidence };
  });
  // Unenrolled costs supply the opening fee basis for cent rounding only. Their receipts
  // never earn principal or entries, even when their order later receives a qualifying payment.
  const progress: Progress = { principal: 0, fee: 0, unknownFee: false, company: 0 };
  for (const cost of costs) if (!enrolled.has(cost.stripeChargeId) && !deposits.has(cost.stripeChargeId)) advanceFeeBasis(progress, cost);
  const eligiblePrincipal = transfers ? facts.reduce((sum, row) => sum + row.principal, 0) : null;
  const confirmedEstimate = await confirmedCashEstimate(tx, estimate);
  // Manual settlements lock this same row exclusively while checking the available balance.
  // Shared locks keep independent captures concurrent and order a refund against a payout.
  await tx.$queryRaw`SELECT id FROM company_profit_plans ORDER BY id LIMIT 1 LOCK IN SHARE MODE`;
  const balanced = (terms.materialImpactBps === 5000 || terms.authenticYadrielBps === 5000) && await materialRoundingAvailable(tx);
  const handoff = balanced ? await legacyRoundingChanges(tx, estimateId) : null;
  let authenticBefore = 0;
  for (const [i, row] of captures.entries()) {
    const previous = { material: signed(row.material), impact: signed(row.impactPlus) - signed(row.installation),
      authentic: signed(row.yadriel) + signed(row.anthony), yadriel: signed(row.yadriel) };
    if (needsIdentityReview.has(row.stripeChargeId)) {
      const retained = empty();
      for (const key of balanceKeys) retained[key] = signed(row[key]);
      await recordTarget(tx, row, retained, facts[i]);
      progress.principal += facts[i].principal;
      progress.company += retained.material;
      authenticBefore += previous.authentic;
      progress.fee += facts[i].fee;
      if (facts[i].evidence.materialProcessingCost == null) progress.unknownFee = true;
      continue;
    }
    const before = { material: progress.company, authentic: authenticBefore };
    const target = amountsForCapture(confirmedEstimate, terms, facts[i], progress, eligiblePrincipal);
    if (balanced) {
      let split = { impact: previous.impact, yadriel: previous.yadriel, anthony: previous.authentic - previous.yadriel };
      if (target.material !== previous.material || handoff?.has(row.stripeChargeId)) {
        try {
          split = await resizeMaterialSplit(tx, row, terms, previous, before, target.material);
        } catch (error) {
          if (!(error instanceof UnknownRoundingPrefixError)) throw error;
          // The old journal supports the total but not this particular partial reversal.
          // Keep the recorded material until it can be resolved; other components still reconcile.
          facts[i].reasons.push('MATERIAL_ROUNDING_REVIEW');
          target.material = previous.material;
          progress.company = before.material + target.material;
        }
      }
      target.impactPlus = target.installation + split.impact;
      target.yadriel = split.yadriel;
      target.anthony = split.anthony;
    } else {
      const opening = splitMaterial(before.material, terms);
      const closing = splitMaterial(progress.company, terms);
      target.impactPlus += closing.impactPlus - opening.impactPlus;
      target.yadriel = closing.yadriel - opening.yadriel;
      target.anthony = closing.anthony - opening.anthony;
    }
    authenticBefore += target.yadriel + target.anthony;
    await recordTarget(tx, row, target, facts[i]);
    if (!deposits.has(row.stripeChargeId)) advanceFeeBasis(progress, costByCharge.get(row.stripeChargeId), byCharge.get(row.stripeChargeId));
  }
}
