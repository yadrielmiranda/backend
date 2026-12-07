import { CompanyProfitRoundingCapture, CompanyProfitRoundingState, Prisma } from '@prisma/client';
import {
  resizeRecordedRounding, roundingBook, RoundingBook, RoundingLot, UnknownRoundingPrefixError, verifiedHistoricalBook,
} from './company-profit-rounding-math';

type Tx = Prisma.TransactionClient;
type Split = { material: number; impact: number; authentic: number; yadriel: number };
type Opening = { material: number; authentic: number };
type Terms = { materialImpactBps: number; authenticYadrielBps: number; yadrielUserId: number; anthonyUserId: number };

// The sentinel and the verified historical opening are published by the same migration transaction.
export async function materialRoundingAvailable(tx: Tx) {
  try {
    return !!await tx.companyProfitRoundingState.findUnique({ where: { scope: 'MATERIAL' }, select: { scope: true } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2021' &&
        String(error.meta?.table).includes('company_profit_rounding_state')) return false;
    throw error;
  }
}

// An old binary may have completed a capture after the migration's snapshot. Adopt
// such a split on first reconciliation, even when the webhook itself changes nothing.
export async function legacyRoundingChanges(tx: Tx, estimateId: number) {
  const rows = await tx.$queryRaw<{ stripeChargeId: string }[]>`SELECT c.stripeChargeId FROM company_profit_captures c
    LEFT JOIN company_profit_rounding_captures r ON r.stripeChargeId = c.stripeChargeId
    WHERE c.estimateId = ${estimateId} AND r.outerLots IS NULL AND
    (c.material * 100 <> COALESCE(r.oldMaterial, 0) OR (c.impactPlus - c.installation) * 100 <> COALESCE(r.oldImpact, 0)
      OR (c.yadriel + c.anthony) * 100 <> COALESCE(r.oldAuthentic, 0) OR c.yadriel * 100 <> COALESCE(r.oldYadriel, 0))`;
  return new Set(rows.map(row => row.stripeChargeId));
}

async function lockLevel(tx: Tx, scope: string) {
  if (scope !== 'MATERIAL') {
    await tx.$executeRaw`INSERT INTO company_profit_rounding_state (scope) VALUES (${scope})
      ON DUPLICATE KEY UPDATE scope = company_profit_rounding_state.scope`;
  }
  const [row] = await tx.$queryRaw<CompanyProfitRoundingState[]>`SELECT * FROM company_profit_rounding_state
    WHERE scope = ${scope} FOR UPDATE`;
  if (!row) throw new Error('Missing material rounding state');
  return row;
}

type Basis = { before: number; amount: number; first: number; high: number; low: number };
function resizeLevel(input: {
  saved: Prisma.JsonValue; previous: Pick<Basis, 'amount' | 'first'>; opening: Basis; currentBefore: number; target: number;
  bps: number; state?: CompanyProfitRoundingState; tieFirst: boolean; prefixKnown: boolean;
}) {
  const { saved, previous, opening, currentBefore, target, bps, state, tieFirst } = input;
  const seeded = opening.amount === previous.amount && opening.first === previous.first;
  const known = seeded && input.prefixKnown;
  // An already removed historical tail may have an observable size but no provable owner.
  // Restoring it, including as part of a larger gain, requires review.
  if (!input.prefixKnown && target !== previous.amount && (
    (opening.high > Math.max(0, opening.amount) && target > Math.max(0, opening.amount)) ||
    (opening.low < Math.min(0, opening.amount) && target < Math.min(0, opening.amount))
  )) throw new UnknownRoundingPrefixError();
  let book: RoundingBook;
  let uncertainHandoff = false;
  if (saved !== null) {
    book = saved as RoundingBook;
  } else if (known) {
    // A cost or refund may have withdrawn cents before migration. Its audited peak
    // still identifies who must get them back if the same capture recovers.
    book = verifiedHistoricalBook(previous.amount, previous.first, opening.before, bps, opening.high, opening.low);
  } else {
    const lots: RoundingLot[] = previous.amount || previous.first
      ? [{ kind: 'recorded', amount: previous.amount, first: previous.first }]
      : [];
    uncertainHandoff = !seeded && lots.some(lot => lot.kind === 'recorded');
    book = roundingBook(lots);
  }
  // An old worker could still recognize or adjust a charge between the migration and
  // hand-off. Import only its difference from the migration snapshot, exactly once.
  const adjustment = saved === null && state
    ? BigInt(previous.first - (previous.amount - previous.first)) - BigInt(opening.first - (opening.amount - opening.first)) : 0n;
  const reliable = !!state?.historyReliable && !uncertainHandoff;
  const options = { bps, before: currentBefore, tieFirst, newBias: state?.newBias ?? 0n,
    historicalBias: (state?.historicalBias ?? 0n) + adjustment, useHistoricalBias: reliable };
  if (resizeRecordedRounding(book, previous.amount, previous.amount, options).first !== previous.first)
    throw new Error('The current capture does not match its recorded rounding lots.');
  const resized = resizeRecordedRounding(book, previous.amount, target, options);
  return { book: resized.book, first: resized.first, state, reliable, newDelta: resized.newBiasDelta,
    historicalDelta: adjustment + BigInt(resized.historicalBiasDelta) };
}

async function advanceLevel(tx: Tx, change: ReturnType<typeof resizeLevel>) {
  const { state, reliable, newDelta, historicalDelta } = change;
  if (!state || (!newDelta && !historicalDelta && reliable === !!state.historyReliable)) return;
  await tx.$executeRaw`UPDATE company_profit_rounding_state SET newBias = newBias + ${newDelta},
    historicalBias = historicalBias + ${historicalDelta}, historyReliable = ${reliable}
    WHERE scope = ${state.scope}`;
}

/** Adjusts material or adopts a pre-upgrade posting. Locking reads serialize decisions
 * across estimates, even if the caller already opened a REPEATABLE READ snapshot. */
export async function resizeMaterialSplit(tx: Tx, capture: { stripeChargeId: string; revision: number }, terms: Terms, previous: Split,
  before: Opening, target: number) {
  if (previous.material !== previous.impact + previous.authentic) throw new UnknownRoundingPrefixError();
  const charge = capture.stripeChargeId;
  const [current] = await tx.$queryRaw<{ revision: number }[]>`SELECT revision FROM company_profit_captures
    WHERE stripeChargeId = ${charge} FOR UPDATE`;
  if (current?.revision !== capture.revision) throw new Error('Concurrent revision of material earnings; retry reconciliation.');
  const outerState = terms.materialImpactBps === 5000 ? await lockLevel(tx, 'MATERIAL') : undefined;
  const innerState = terms.authenticYadrielBps === 5000 ?
    await lockLevel(tx, `AUTHENTIC:${terms.yadrielUserId}:${terms.anthonyUserId}`) : undefined;
  await tx.$executeRaw`INSERT INTO company_profit_rounding_captures (stripeChargeId) VALUES (${charge})
    ON DUPLICATE KEY UPDATE stripeChargeId = company_profit_rounding_captures.stripeChargeId`;
  const [row] = await tx.$queryRaw<CompanyProfitRoundingCapture[]>`SELECT * FROM company_profit_rounding_captures
    WHERE stripeChargeId = ${charge} FOR UPDATE`;
  const outer = resizeLevel({ saved: row.outerLots, bps: terms.materialImpactBps, tieFirst: true, state: outerState,
    prefixKnown: !!row.outerPrefixKnown,
    previous: { amount: previous.material, first: previous.impact },
    opening: { before: Number(row.materialBefore), amount: Number(row.oldMaterial), first: Number(row.oldImpact),
      high: Number(row.oldMaterialHigh), low: Number(row.oldMaterialLow) },
    currentBefore: before.material, target });
  const authentic = target - outer.first;
  const inner = resizeLevel({ saved: row.innerLots, bps: terms.authenticYadrielBps, tieFirst: false, state: innerState,
    prefixKnown: !!row.innerPrefixKnown,
    previous: { amount: previous.authentic, first: previous.yadriel },
    opening: { before: Number(row.authenticBefore), amount: Number(row.oldAuthentic), first: Number(row.oldYadriel),
      high: Number(row.oldAuthenticHigh), low: Number(row.oldAuthenticLow) },
    currentBefore: before.authentic, target: authentic });
  await advanceLevel(tx, outer);
  await advanceLevel(tx, inner);
  await tx.companyProfitRoundingCapture.update({ where: { stripeChargeId: charge }, data: {
    outerLots: outer.book, innerLots: inner.book,
  } });
  return { impact: outer.first, yadriel: inner.first, anthony: authentic - inner.first };
}
