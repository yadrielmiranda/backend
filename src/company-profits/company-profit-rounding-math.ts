// Each lot describes the ownership of every prefix of one recognized increment.
// Refunds remove the last recognized cents from the capture, without making a new draw.
type BalancedLot = { kind: 'balanced'; amount: number; firstExtra: boolean };
type WeightedLot = { kind: 'weighted'; amount: number; before: number; bps: number; historical: boolean };
type RecordedLot = { kind: 'recorded'; amount: number; first: number };
export type RoundingLot = BalancedLot | WeightedLot | RecordedLot;
// Both signs retain the largest previously attributed prefix, including while inactive.
export type RoundingBook = { positive: RoundingLot[]; negative: RoundingLot[]; zeroFirst?: number };
type Bias = number | bigint;
type Options = {
  bps: number; before: number; newBias: Bias; historicalBias: Bias; tieFirst: boolean; useHistoricalBias?: boolean;
};

export class UnknownRoundingPrefixError extends Error {
  constructor() { super('The recorded split has insufficient evidence for this partial reversal.'); }
}

function integer(value: number) {
  if (!Number.isSafeInteger(value)) throw new RangeError('Expected safe integer cents.');
  return value;
}

function validRate(bps: number) {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10000) throw new RangeError('Invalid share in basis points.');
}

function weighted(amount: number, bps: number) {
  const product = BigInt(Math.abs(integer(amount))) * BigInt(bps);
  return Math.sign(amount) * Number((product + 5000n) / 10000n);
}

function firstShare(lot: RoundingLot) {
  switch (lot.kind) {
    case 'balanced': {
      const magnitude = Math.abs(integer(lot.amount));
      return Math.sign(lot.amount) * (Math.floor(magnitude / 2) + (lot.firstExtra ? magnitude % 2 : 0));
    }
    case 'weighted':
      return weighted(integer(lot.before + lot.amount), lot.bps) - weighted(lot.before, lot.bps);
    case 'recorded':
      return integer(lot.first);
    default:
      throw new TypeError('Invalid persisted rounding lot.');
  }
}

export function historicalRoundingLot(amount: number, first: number, before: number, bps: number): RoundingLot[] {
  integer(amount);
  integer(first);
  integer(before);
  validRate(bps);
  if (!amount && !first) return [];
  const lot: WeightedLot = { kind: 'weighted', amount, before, bps, historical: true };
  return firstShare(lot) === first ? [lot] : [{ kind: 'recorded', amount, first }];
}

function totals(lots: readonly RoundingLot[], equal: boolean) {
  let amount = 0, first = 0, newBias = 0, historicalBias = 0;
  for (const lot of lots) {
    const allocated = firstShare(lot);
    amount = integer(amount + lot.amount);
    first = integer(first + allocated);
    if (equal) {
      const bias = allocated - (lot.amount - allocated);
      if (lot.kind === 'recorded' || (lot.kind === 'weighted' && lot.historical)) historicalBias += bias;
      else newBias += bias;
    }
  }
  return { amount, first, newBias, historicalBias };
}

function keepPrefix(lots: readonly RoundingLot[], amount: number): RoundingLot[] {
  const retained: RoundingLot[] = [];
  let remaining = amount;
  for (const lot of lots) {
    if (!remaining) break;
    if (Math.abs(lot.amount) <= Math.abs(remaining)) {
      retained.push(lot);
      remaining -= lot.amount;
    } else {
      if (lot.kind === 'recorded') throw new UnknownRoundingPrefixError();
      retained.push({ ...lot, amount: remaining });
      break;
    }
  }
  return retained;
}

export function resizeRoundingLots(lots: readonly RoundingLot[], target: number, options: Options) {
  const { bps, before, tieFirst } = options;
  integer(target);
  integer(before);
  validRate(bps);
  const equal = bps === 5000;
  const previous = totals(lots, equal);
  if (previous.amount === target) {
    return { lots: [...lots], first: previous.first, newBiasDelta: 0, historicalBiasDelta: 0 };
  }
  if (lots.some(lot => lot.kind === 'recorded' && !lot.amount && lot.first)) throw new UnknownRoundingPrefixError();

  const keep = Math.sign(target) === Math.sign(previous.amount)
    ? Math.sign(target) * Math.min(Math.abs(target), Math.abs(previous.amount)) : 0;
  const retained = keepPrefix(lots, keep);
  const current = totals(retained, equal);
  const additional = target - keep;
  if (additional) {
    let next: RoundingLot;
    if (equal) {
      // Prioritize the net rounding difference on new allocations. Use the verified
      // historical difference only at ties, so a large legacy bias cannot skew new awards.
      const newBias = BigInt(options.newBias) + BigInt(current.newBias - previous.newBias);
      const historicalBias = options.useHistoricalBias === false ? 0n
        : BigInt(options.historicalBias) + BigInt(current.historicalBias - previous.historicalBias);
      const bias = newBias || historicalBias;
      const firstExtra = bias === 0n ? tieFirst : (additional > 0 ? bias < 0n : bias > 0n);
      next = { kind: 'balanced', amount: additional, firstExtra };
    } else {
      next = { kind: 'weighted', amount: additional, before: integer(before + keep), bps, historical: false };
    }
    retained.push(next);
  }
  const result = totals(retained, equal);
  return { lots: retained, first: result.first, newBiasDelta: result.newBias - previous.newBias,
    historicalBiasDelta: result.historicalBias - previous.historicalBias };
}

export function roundingBook(lots: readonly RoundingLot[]): RoundingBook {
  const book: RoundingBook = { positive: [], negative: [] };
  for (const lot of lots) {
    if (lot.amount > 0) book.positive.push(lot);
    else if (lot.amount < 0) book.negative.push(lot);
    else if (firstShare(lot)) book.zeroFirst = integer((book.zeroFirst ?? 0) + firstShare(lot));
  }
  return book;
}

export function verifiedHistoricalBook(amount: number, first: number, before: number, bps: number, high: number, low: number) {
  if (historicalRoundingLot(amount, first, before, bps).some(lot => lot.kind === 'recorded'))
    throw new UnknownRoundingPrefixError();
  return roundingBook([high, low].filter(peak => peak !== 0)
    .map(peak => ({ kind: 'weighted', amount: peak, before, bps, historical: true })));
}

/** Returns to a previous amount reinstate exactly the same owners. Only recognition
 * beyond this capture's prior maximum in the target direction may make a new choice. */
export function resizeRecordedRounding(book: RoundingBook, previousAmount: number, target: number, options: Options) {
  integer(previousAmount);
  integer(target);
  validRate(options.bps);
  const equal = options.bps === 5000;
  if (book.zeroFirst) {
    if (previousAmount || target) throw new UnknownRoundingPrefixError();
    const lots: RoundingLot[] = [{ kind: 'recorded', amount: 0, first: book.zeroFirst }];
    return { book, lots, first: book.zeroFirst, newBiasDelta: 0, historicalBiasDelta: 0 };
  }
  const previousLots = keepPrefix(previousAmount < 0 ? book.negative : book.positive, previousAmount);
  const previous = totals(previousLots, equal);
  if (previous.amount !== previousAmount) throw new Error('The recorded rounding history does not cover the current capture.');
  if (target === previousAmount) return { book, lots: previousLots, first: previous.first, newBiasDelta: 0, historicalBiasDelta: 0 };

  const side = target < 0 ? 'negative' : 'positive';
  const recorded = totals(book[side], equal);
  let nextBook = book, lots: RoundingLot[];
  if (Math.abs(target) <= Math.abs(recorded.amount)) {
    lots = keepPrefix(book[side], target);
  } else {
    // Restore all previously owned cents in this direction (and release the old sign)
    // before deciding who trails on the newly recognized tail.
    const extended = resizeRoundingLots(book[side], target, {
      ...options,
      newBias: BigInt(options.newBias) + BigInt(recorded.newBias - previous.newBias),
      historicalBias: BigInt(options.historicalBias) + BigInt(recorded.historicalBias - previous.historicalBias),
    });
    lots = extended.lots;
    nextBook = { ...book, [side]: lots };
  }
  const current = totals(lots, equal);
  return { book: nextBook, lots, first: current.first, newBiasDelta: current.newBias - previous.newBias,
    historicalBiasDelta: current.historicalBias - previous.historicalBias };
}
