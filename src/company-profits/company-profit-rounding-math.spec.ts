import {
  historicalRoundingLot, resizeRecordedRounding, resizeRoundingLots, roundingBook, RoundingLot, UnknownRoundingPrefixError,
} from './company-profit-rounding-math';

const defaults = { bps: 5000, before: 0, newBias: 0, historicalBias: 0, tieFirst: false };
const fresh = (amount: number, options = {}) => resizeRoundingLots([], amount, { ...defaults, ...options });

describe('material share rounding lots', () => {
  it('uses the independent default tiebreaks and forwards exactly the Authentic subtotal', () => {
    let outerBias = 0, innerBias = 0, impact = 0, yadriel = 0, anthony = 0;
    for (let i = 0; i < 100; i++) {
      const outer = fresh(3, { newBias: outerBias, tieFirst: true });
      const inner = fresh(3 - outer.first, { newBias: innerBias });
      impact += outer.first;
      yadriel += inner.first;
      anthony += 3 - outer.first - inner.first;
      outerBias += outer.newBiasDelta;
      innerBias += inner.newBiasDelta;
      expect(Math.abs(outerBias)).toBeLessThanOrEqual(1);
      expect(Math.abs(innerBias)).toBeLessThanOrEqual(1);
      if (!i) expect([impact, yadriel, anthony]).toEqual([2, 0, 1]);
    }
    expect([impact, yadriel, anthony]).toEqual([150, 75, 75]);
  });

  it('uses measured history at a new-stream tie but does not repeat a large legacy skew', () => {
    let bias = 0;
    const awards: number[] = [];
    for (let i = 0; i < 6; i++) {
      const award = fresh(1, { newBias: bias, historicalBias: 93n, tieFirst: true });
      awards.push(award.first);
      bias += award.newBiasDelta;
    }
    expect(awards).toEqual([0, 1, 0, 1, 0, 1]);
    expect(fresh(1, { historicalBias: -1n }).first).toBe(1);
    expect(fresh(2, { newBias: -1 }).newBiasDelta).toBe(0);
  });

  it('restores the exact suffix for installments, even after other orders shift the state', () => {
    const first = fresh(1); // the first cent belongs to Anthony
    const later = resizeRoundingLots(first.lots, 4, { ...defaults, newBias: -1 });
    expect(later.first).toBe(2);
    const before = JSON.stringify(later.lots);
    const same = resizeRoundingLots(later.lots, 4, { ...defaults, newBias: 121 });
    expect(same).toEqual({ lots: later.lots, first: 2, newBiasDelta: 0, historicalBiasDelta: 0 });
    const partial = resizeRoundingLots(later.lots, 2, { ...defaults, newBias: 121 });
    expect(partial.first).toBe(1);
    const original = resizeRoundingLots(partial.lots, 1, defaults);
    expect(original.lots).toEqual(first.lots);
    expect(original.first).toBe(0);
    const full = resizeRoundingLots(original.lots, 0, defaults);
    expect(full).toEqual({ lots: [], first: 0, newBiasDelta: 1, historicalBiasDelta: 0 });
    expect(resizeRoundingLots(full.lots, 0, defaults).newBiasDelta).toBe(0);
    expect(JSON.stringify(later.lots)).toBe(before);
  });

  it('chooses the sign of a new loss after completely reversing the prior gain', () => {
    const positive = fresh(1, { tieFirst: true });
    const negative = resizeRoundingLots(positive.lots, -1, { ...defaults, newBias: 1 });
    expect(negative.first).toBe(0);
    expect(negative.newBiasDelta).toBe(0); // +1 First vs Second before and after
    expect(fresh(-3, { newBias: 1 }).first).toBe(-2);
    expect(fresh(-3, { newBias: -1 }).first).toBe(-1);
    const recovered = resizeRoundingLots(negative.lots, 0, { ...defaults, newBias: 1 });
    expect(recovered.newBiasDelta).toBe(-1);
  });

  it('keeps the original cumulative half-away-from-zero formula in historical prefixes', () => {
    const historical = historicalRoundingLot(2, 2, -1, 5000);
    const half = resizeRoundingLots(historical, 1, { ...defaults, before: 100, historicalBias: 2 });
    expect(half.first).toBe(1);
    expect(half.newBiasDelta).toBe(0);
    expect(half.historicalBiasDelta).toBe(-1);
    expect(resizeRoundingLots(half.lots, 0, defaults).historicalBiasDelta).toBe(-1);
    expect(historicalRoundingLot(0, 0, 0, 5000)).toEqual([]);
  });

  it('retains exact recorded history and requests review for an unprovable partial prefix', () => {
    const history = historicalRoundingLot(5, 2, 0, 5000);
    expect(resizeRoundingLots(history, 5, defaults).first).toBe(2);
    const extended = resizeRoundingLots(history, 8, defaults);
    expect(resizeRoundingLots(extended.lots, 5, defaults).first).toBe(2);
    expect(() => resizeRoundingLots(history, 4, defaults)).toThrow(UnknownRoundingPrefixError);
    expect(resizeRoundingLots(history, 0, defaults)).toEqual({
      lots: [], first: 0, newBiasDelta: 0, historicalBiasDelta: 1,
    });
  });

  it('keeps historical adjustments auditable while ignoring an unverified historical tie break', () => {
    const history = historicalRoundingLot(1, 1, 0, 5000);
    const loss = resizeRoundingLots(history, -1, {
      ...defaults, historicalBias: 0, useHistoricalBias: false, tieFirst: true,
    });
    expect(loss.historicalBiasDelta).toBe(-1);
    expect(loss.first).toBe(-1);
  });

  it('preserves the cumulative unequal formula on recognition and freezes it on reversal', () => {
    const options = { ...defaults, before: 1, bps: 2500 };
    const one = resizeRoundingLots([], 1, options);
    expect(one.first).toBe(1); // round(2/4) - round(1/4)
    const three = resizeRoundingLots(one.lots, 3, options);
    expect(three.first).toBe(1);
    const reversed = resizeRoundingLots(three.lots, 1, { ...options, before: 2 });
    expect(reversed.first).toBe(1);
    expect(reversed.newBiasDelta).toBe(0);
    expect(reversed.historicalBiasDelta).toBe(0);
    expect(fresh(3, { bps: 0 }).first).toBe(0);
    expect(fresh(3, { bps: 10000 }).first).toBe(3);
  });

  it('only a genuine adjustment updates the difference after selective reversals', () => {
    const captures: RoundingLot[][] = [];
    let bias = 0;
    for (let i = 0; i < 8; i++) {
      const recognized = fresh(1, { newBias: bias });
      bias += recognized.newBiasDelta;
      captures.push(recognized.lots);
    }
    for (let i = 0; i < 8; i += 2) {
      const reversed = resizeRoundingLots(captures[i], 0, { ...defaults, newBias: bias });
      bias += reversed.newBiasDelta;
      expect(resizeRoundingLots(reversed.lots, 0, defaults).newBiasDelta).toBe(0);
    }
    expect(bias).toBe(4); // exact refunds can remove all of one side's prior odd cents
    for (let i = 0; i < 4; i++) {
      const next = fresh(1, { newBias: bias });
      expect(next.first).toBe(0);
      bias += next.newBiasDelta;
    }
    expect(bias).toBe(0);
  });

  it('restores the same beneficiary after 3→2→3 even when other orders now favor the other side', () => {
    const initial = resizeRecordedRounding(roundingBook([]), 0, 3, defaults);
    expect(initial.first).toBe(1);
    const smaller = resizeRecordedRounding(initial.book, 3, 2, { ...defaults, newBias: -1 });
    expect(smaller.first).toBe(1);
    const other = fresh(1);
    expect(other.newBiasDelta).toBe(-1);
    const restored = resizeRecordedRounding(smaller.book, 2, 3, { ...defaults, newBias: -1 });
    expect(restored.first).toBe(initial.first);
    expect(restored.newBiasDelta).toBe(-1);
    expect(restored.book).toEqual(initial.book);
    const replay = resizeRecordedRounding(restored.book, 3, 3, { ...defaults, newBias: -2 });
    expect(replay.newBiasDelta).toBe(0);
  });

  it('restores each sign from its own book, then allocates only a previously unseen tail', () => {
    const positive = resizeRecordedRounding(roundingBook([]), 0, 3, defaults);
    const negative = resizeRecordedRounding(positive.book, 3, -3, { ...defaults, newBias: -1, tieFirst: true });
    expect(negative.first).toBe(-2);
    const again = resizeRecordedRounding(negative.book, -3, 3, { ...defaults, tieFirst: true });
    expect(again.first).toBe(1);
    const reduced = resizeRecordedRounding(again.book, 3, -1, defaults);
    expect(reduced.first).toBe(-1);
    // Undo the current negative prefix and reinstate the positive side. New bias is then
    // zero, so the fourth positive cent follows this operation's neutral tie.
    const longer = resizeRecordedRounding(reduced.book, -1, 4, { ...defaults, tieFirst: true });
    expect(longer.first).toBe(2);
    expect(longer.book.positive).toHaveLength(2);
    expect(longer.book.negative).toEqual(negative.book.negative);
  });

  it('keeps historical and new deltas separate when restoring a charge from zero', () => {
    const book = roundingBook(historicalRoundingLot(3, 2, 0, 5000));
    const extended = resizeRecordedRounding(book, 3, 4, { ...defaults, historicalBias: 1 });
    expect(extended.newBiasDelta).toBe(-1);
    const reversed = resizeRecordedRounding(extended.book, 4, 0, defaults);
    expect([reversed.historicalBiasDelta, reversed.newBiasDelta]).toEqual([-1, 1]);
    const restored = resizeRecordedRounding(reversed.book, 0, 4, { ...defaults, newBias: -15 });
    expect([restored.historicalBiasDelta, restored.newBiasDelta]).toEqual([1, -1]);
    expect(restored.first).toBe(extended.first);
    const unknown = roundingBook(historicalRoundingLot(3, 1, 0, 5000));
    const full = resizeRecordedRounding(unknown, 3, 0, defaults);
    expect(() => resizeRecordedRounding(full.book, 0, 2, defaults)).toThrow(UnknownRoundingPrefixError);
    expect(resizeRecordedRounding(full.book, 0, 3, defaults).first).toBe(1);
  });
});
