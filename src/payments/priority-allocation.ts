import { hasEstimatePaymentHistory } from '@/estimates/estimate-lifecycle-policy';
import { effectivePlanDefinition, installmentComponentAmounts, planRows, type PlanSnapshot, type ScheduleAmounts } from '@/payment-plans/payment-plan';
import { cents, distributeCents, paidPrincipal, refundedComponentSurcharge, type AccountedPayment } from './payment-accounting';
import { withInstallationProcessingShare, type InstallationProcessingShare } from './installation-processing-cost';
import type { ProcessingComponents } from './processing-cost-snapshot';

const priority = ['material', 'permit', 'city', 'installation', 'other'] as const;
type Component = typeof priority[number];
type Amounts = Record<Component, string>;
type Money = { toString(): string };
const zero = (): Amounts => ({ material: '0.00', installation: '0.00', permit: '0.00', city: '0.00', other: '0.00' });
const money = (n: number) => {
  if (n < 0 || !Number.isSafeInteger(n)) throw new Error('Invalid principal.');
  return `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')}`;
};
const pending = (amount: string): ProcessingComponents => ({ ...zero(), other: amount, allocationPending: true });

// Only principal consumes capacity. Neither the schedule percentages nor the
// card surcharge determine which portion of a receipt belongs to materials.
function take(pool: Amounts, amount: number): Amounts {
  const result = zero();
  for (const key of priority) {
    const available = cents(pool[key]);
    const used = Math.min(amount, available);
    result[key] = money(used);
    pool[key] = money(available - used);
    amount -= used;
  }
  if (amount) throw new Error('Insufficient principal capacity.');
  return result;
}

export function allocateProjectPrincipal(amount: string, remaining: Amounts): ProcessingComponents {
  try { return take({ ...remaining }, cents(amount)); }
  catch { return pending(amount); }
}

type Payment = AccountedPayment & {
  type: string; sequence: number; stripeSessionId?: string | null; processingCostSnapshot?: unknown;
};
type Policy = { allocationPolicy: 'MATERIAL_FIRST'; allocationJobId: number };
function matches(saved: unknown, jobId: number) {
  const value = saved as Partial<Policy> | null;
  return value?.allocationPolicy === 'MATERIAL_FIRST' && value.allocationJobId === jobId;
}

// Make the choice once, before the first collection. Unmarked receipts and
// already open checkouts continue on the original allocation throughout.
export function priorityPolicy(snapshot: PlanSnapshot | null, jobId: number | undefined, payments: Payment[], order: unknown): Policy | null {
  if (!jobId || !snapshot || snapshot.installationCanceled || snapshot.legacyPaymentCredits?.length) return null;
  const history = payments.filter(p => !['DELIVERY', 'EXTRA'].includes(p.type) &&
    (hasEstimatePaymentHistory([p]) || (p.status === 'PENDING' && p.stripeSessionId)));
  if ((!history.length && order) || history.some(p => !matches(p.processingCostSnapshot, jobId))) return null;
  return { allocationPolicy: 'MATERIAL_FIRST', allocationJobId: jobId };
}

// Ephemeral checkout inputs. Only the final split and policy are frozen.
export type PriorityBasis = {
  pool: Amounts;
  projectLimit?: Amounts;
  sequences: number[] | null;
  citySequences: number[];
  share?: InstallationProcessingShare | null;
};

export function installmentBasis(snapshot: PlanSnapshot, amounts: ScheduleAmounts, payments: Payment[], sequence: number): PriorityBasis {
  const original = snapshot.locked?.amounts ?? amounts;
  const current = snapshot.adjustments?.at(-1)?.amounts ?? original;
  const citySequences = snapshot.adjustments?.filter(row => row.kind === 'CITY_FEE').map(row => row.sequence) ?? [];
  // Later City Fee adjustments are independent obligations.
  const totals = { ...current, city: original.city };
  const deposit = payments.filter(p => p.type === 'INSTALLATION_DEPOSIT')
    .reduce((n, p) => n + cents(paidPrincipal(p)) + cents(p.refundCreditAmount), 0);
  const project = { ...zero(), ...totals, installation: money(Math.max(0, cents(totals.installation) - deposit)) };
  const steps = effectivePlanDefinition(snapshot, original, true).withInstallation;
  if (steps.every(step => step.basis === 'PROJECT')) {
    return { pool: project, sequences: null, citySequences };
  }
  if (steps.some(step => step.basis === 'PROJECT')) throw new Error('Inconsistent plan bases.');

  // The schedule and receipt use the same rounded installation portions.
  // Only unused installation credit passes to a later installation milestone.
  const rows = snapshot.locked?.rows ?? planRows(snapshot, original, true);
  const adjustments = snapshot.adjustments?.filter(row => row.kind !== 'CITY_FEE') ?? [];
  const installation = installmentComponentAmounts(snapshot, amounts, 'installation');
  let prepaid = deposit;
  for (const row of rows) {
    const due = cents(installation.get(row.milestone));
    const used = Math.min(due, prepaid);
    prepaid -= used;
    const sequences = [row.sequence, ...adjustments.filter(item => item.milestone === row.milestone).map(item => item.sequence)];
    if (!sequences.includes(sequence)) continue;
    const pool = { ...zero(), installation: money(due - used) };
    for (const key of ['material', 'permit', 'city'] as const)
      pool[key] = money(cents(installmentComponentAmounts(snapshot, amounts, key).get(row.milestone)));
    return { pool, sequences, citySequences, ...(adjustments.length && { projectLimit: project }) };
  }
  throw new Error('Missing installment.');
}

type Receipt = {
  processingCostSnapshot: unknown; baseAmount: Money; surchargeAmount: Money;
  payment: { type: string; sequence: number };
  stripeChargeId?: string | null;
  allocations: { refundId: string; amount: Money; baseAmount: Money; refund: { status: string } }[];
};
type Cost = { stripeChargeId: string; status: string; allocationSnapshot: unknown };
type Selection = {
  paymentSequence: number;
  baseAmount: Money;
  accountCreditApplied?: Money;
  processingComponents?: ProcessingComponents;
};

// Reuse the immutable receipt even when the Payment now describes a later
// partial attempt. Replay refunds in the same order as processor reconciliation.
function netComponents(item: Receipt, jobId: number, costs: Cost[]): Amounts {
  const saved = item.processingCostSnapshot as {
    version: number; components: Amounts; principalComponents?: Amounts; allocationPending?: boolean;
  };
  if (!matches(saved, jobId) || saved.version !== 1 || saved.allocationPending) throw new Error('Unknown receipt.');
  const keys = ['material', 'installation', 'permit', 'city', 'other'] as const;
  const principal = saved.principalComponents ?? saved.components;
  const gross = keys.map(key => cents(saved.components[key]));
  const base = keys.map(key => cents(principal[key]));
  const surcharge = gross.map((value, i) => value - base[i]);
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  if (sum(base) !== cents(item.baseAmount) || sum(surcharge) !== cents(item.surchargeAmount) || surcharge.some(n => n < 0))
    throw new Error('Invalid receipt principal.');
  const refunds = item.allocations.filter(row => row.refund.status === 'succeeded');
  if (!refunds.length) return principal;
  const cost = costs.find(row => row.stripeChargeId === item.stripeChargeId);
  const order = (cost?.allocationSnapshot as { refunds?: { refundId: string; materialOnly?: boolean }[] })?.refunds;
  if (item.stripeChargeId && (!order || cost?.status === 'REVIEW' ||
      refunds.some(r => !order.some(row => row.refundId === r.refundId)))) throw new Error('Unreconciled refund.');
  let returnedFee = 0;
  for (const step of order ?? refunds.map(row => ({ refundId: row.refundId, materialOnly: true }))) {
    const row = refunds.find(value => value.refundId === step.refundId);
    if (!row) continue;
    const returned = distributeCents(cents(row.amount), gross.map((n, i) => step.materialOnly && i !== 0 ? 0 : n));
    returned.forEach((n, i) => { gross[i] -= n; });
    returnedFee += cents(row.amount) - cents(row.baseAmount);
  }
  const fees = refundedComponentSurcharge(returnedFee, surcharge);
  const result = zero();
  keys.forEach((key, i) => { result[key] = money(gross[i] - surcharge[i] + fees[i]); });
  return result;
}

function includes(basis: PriorityBasis, payment: { type: string; sequence: number }) {
  return payment.type === 'INSTALLMENT' && !basis.citySequences.includes(payment.sequence) &&
    (!basis.sequences || basis.sequences.includes(payment.sequence));
}

function available(basis: PriorityBasis, jobId: number, payments: Payment[], receipts: Receipt[], costs: Cost[]): Amounts {
  const pool = { ...basis.pool };
  const matching = payments.filter(p => includes(basis, p));
  const collected = matching.reduce((total, p) => total + cents(paidPrincipal(p)), 0);
  let accounted = 0;
  const deduct = (parts: Amounts) => {
    for (const key of priority) {
      const value = cents(parts[key]);
      pool[key] = money(Math.max(0, cents(pool[key]) - value));
      accounted += value;
    }
  };
  // A transfer removes only material principal from the original project.
  pool.material = money(cents(pool.material) + matching.reduce((n, p) => n + cents(p.creditTransferred), 0));
  for (const item of receipts) {
    if (includes(basis, item.payment)) deduct(netComponents(item, jobId, costs));
  }
  if (accounted !== collected) throw new Error('Incomplete receipt history.');
  for (const payment of matching) take(pool, cents(payment.creditApplied) + cents(payment.refundCreditAmount));
  return pool;
}

// Called under the estimate lock after partial amounts, credit and checkout
// replacement are settled. One shared pool per project (or dedicated stage).
export function allocateSelectedPrincipal(contexts: Selection[], payments: Payment[], receipts: Receipt[], costs: Cost[]) {
  const pools = new Map<string, Amounts | null>();
  let limit: Amounts | undefined;
  const group = (basis: PriorityBasis) => basis.sequences?.join(',') ?? 'project';
  // Credit is reserved across the entire selection before the card charge.
  // Payment IDs may have been created in a different order by an earlier attempt.
  for (const context of contexts) {
    const input = context.processingComponents;
    const basis = input?.priorityBasis;
    if (!basis || !input.allocationJobId) continue;
    const key = group(basis);
    try {
      // After a price reduction another milestone may already have covered
      // the material originally carried forward in place of the deposit.
      if (basis.projectLimit && !limit) {
        limit = available({ ...basis, pool: basis.projectLimit, sequences: null }, input.allocationJobId, payments, receipts, costs);
      }
      if (!pools.has(key)) pools.set(key, available(basis, input.allocationJobId, payments, receipts, costs));
    } catch { pools.set(key, null); }
  }
  function consume(key: string, amount: number) {
    const pool = pools.get(key);
    if (!pool) throw new Error('Unreconciled allocation.');
    if (limit) for (const name of priority) pool[name] = money(Math.min(cents(pool[name]), cents(limit[name])));
    const allocated = take(pool, amount);
    if (limit) for (const name of priority) limit[name] = money(cents(limit[name]) - cents(allocated[name]));
    return allocated;
  }
  for (const context of contexts) {
    const basis = context.processingComponents?.priorityBasis;
    if (!basis || !context.accountCreditApplied) continue;
    const key = group(basis);
    try { consume(key, cents(context.accountCreditApplied)); }
    catch { pools.set(key, null); }
  }
  for (const context of contexts) {
    const input = context.processingComponents;
    const basis = input?.priorityBasis;
    if (!basis || !input.allocationJobId) continue;
    const policy = { allocationPolicy: input.allocationPolicy, allocationJobId: input.allocationJobId };
    const key = group(basis);
    try {
      const allocated = consume(key, cents(context.baseAmount));
      context.processingComponents = withInstallationProcessingShare({ ...allocated, ...policy }, basis.share);
    } catch {
      pools.set(key, null);
      context.processingComponents = { ...pending(context.baseAmount.toString()), ...policy };
    }
  }
}
