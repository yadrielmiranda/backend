import { compactCustomerPieces, customerPieceChanges } from './customer-piece-changes';

const door = {
  id: 9, mark: 'F2', qty: 1, prod: { name: 'French Door' },
  bran: { name: 'Eco Windows' }, syst: { name: 'Serie 600' }, conf: { conf: 'XX' },
  width: '64.000', height: '95.500', fColor: { color: 'White' }, customerPrice: '2000.00',
};
const mullion = {
  prod: { name: 'Mullion' }, syst: { name: 'Clipped Aluminum Tube' },
  conf: { conf: '1x4 Standard' }, height: null, qty: 3, width: 65, customerPrice: '110',
};

describe('Public agreement piece changes', () => {
  it('compares the deposit reference with a full public agreement, including all four linear units', () => {
    const reference = JSON.parse(JSON.stringify(compactCustomerPieces([door])));
    const revised = [
      { ...door, width: 63.5, height: 95.25 },
      { ...mullion, id: 10 },
      { ...mullion, id: 11, qty: 1, width: 35, customerPrice: '70' },
    ];
    const changes = customerPieceChanges(reference, revised, true);
    expect(changes).toEqual(customerPieceChanges([door], revised, true));
    expect(changes).toMatchObject([
      { action: 'UPDATE', before: { specs: expect.arrayContaining(['Size: 64 × 95.5 in']) },
        after: { name: 'F2 · French Door', specs: expect.arrayContaining(['Size: 63.5 × 95.25 in']) } },
      { action: 'ADD', before: null, after: { name: '#2 · Mullion', qty: 3, unitPrice: '110.00', specs: expect.arrayContaining(['Width: 65 in']) } },
      { action: 'ADD', before: null, after: { name: '#3 · Mullion', qty: 1, unitPrice: '70.00', specs: expect.arrayContaining(['Width: 35 in']) } },
    ]);
  });

  it('restricts both the compact reference and changed pieces to customer data', () => {
    const sensitive = {
      ...door, price: '999.12', regularCustomerPrice: '999.12', rate: '999.12', netProfitD: '999.12',
      dealerMarkup: '999.12', highBottomPercent: '999.12', promotionSnapshot: { discount: '999.12' },
      prod: { ...door.prod, vendorPrice: '999.12' }, reason: 'private notes',
      doorDesignSnapshot: { code: 'D13', markup: '999.12' },
      energySnapshot: { status: 'AVAILABLE', uFactor: '0.4', shgc: '0.3', vlt: '0.6', source: 'private' },
    };
    const reference = compactCustomerPieces([sensitive]);
    expect(JSON.stringify(reference)).not.toMatch(/999\.12|private|markup|discount/i);
    const change = customerPieceChanges(reference, [{ ...sensitive, width: 65 }], true);
    expect(JSON.stringify(change)).not.toMatch(/999\.12|private|markup|discount/i);
    expect(change[0].after).toEqual({
      name: 'F2 · French Door', qty: 1, unitPrice: '2000.00',
      specs: expect.arrayContaining(['Door design: D13', 'NFRC: U-factor 0.4 · SHGC 0.3 · VLT 0.6']),
    });
    expect(customerPieceChanges(reference, [{ ...sensitive, price: 50, highBottomPercent: 2 }], true)).toEqual([]);
  });

  it('omits prices and suppresses price-only updates in total mode', () => {
    const changed = { ...door, customerPrice: '2100.50' };
    expect(customerPieceChanges([door], [changed], false)).toEqual([]);
    expect(customerPieceChanges([door], [changed], true)).toMatchObject([
      { action: 'UPDATE', before: { unitPrice: '2000.00' }, after: { unitPrice: '2100.50' } },
    ]);
    const totalOnly = customerPieceChanges([door, mullion], [{ ...changed, width: 65 }], false);
    expect(totalOnly).toHaveLength(2);
    expect(JSON.stringify(totalOnly)).not.toMatch(/unitPrice|2000|2100|110/);
  });

  it('never infers a price from the dealer price, subtotal or a missing value', () => {
    const unknown = { ...door, customerPrice: null, price: '90', customerSubtotal: '900' };
    const changes = customerPieceChanges([], [unknown, { ...mullion, customerPrice: 0 }], true);
    expect(changes[0].after).not.toHaveProperty('unitPrice');
    expect(changes[1].after.unitPrice).toBe('0.00');
  });

  it('compares grouped quantities without allocating a row per physical unit', () => {
    const large = { ...door, qty: 100000 };
    const fewer = { ...large, qty: 99998 };
    expect(customerPieceChanges([large], [fewer], true))
      .toMatchObject([{ action: 'REMOVE', before: { qty: 2 }, after: null }]);
    expect(customerPieceChanges([fewer], [large], true))
      .toMatchObject([{ action: 'ADD', before: null, after: { qty: 2 } }]);
  });

  it.each(['F2', '', '12345678901234567890'])('pairs split remeasured units for mark "%s" without duplicating unchanged units', mark => {
    const original = { ...door, qty: 4, mark };
    const revised = [
      { ...door, mark, qty: 1 },
      { ...door, id: 10, qty: 2, mark: (mark || '#1').slice(0, 18) + '-2', width: 63.875 },
      { ...door, id: 11, mark: (mark || '#1').slice(0, 18) + '-4', syst: { name: 'Serie 700' } },
    ];
    expect(customerPieceChanges([original], revised, true)).toMatchObject([
      { action: 'UPDATE', before: { qty: 2 }, after: { qty: 2, specs: expect.arrayContaining(['Size: 63.875 × 95.5 in']) } },
      { action: 'REPLACE', before: { qty: 1 }, after: { qty: 1, specs: expect.arrayContaining(['Eco Windows · Serie 700']) } },
    ]);
  });

  it('ignores row order, new proposal IDs, mark-only edits, regrouping and decimal formatting', () => {
    expect(customerPieceChanges([door, mullion], [
      { ...mullion, id: 19, qty: 1 }, { ...door, id: 20, mark: 'Door', width: 64, height: 95.5 },
      { ...mullion, id: 21, qty: 2, width: '65.000', customerPrice: 110 },
    ], true)).toEqual([]);
  });

  it('compares a garage door by its selected finish and ignores the ordinary frame underneath', () => {
    const garage = {
      ...door, prod: { name: 'Garage Door' },
      designSnapshot: { design: { name: 'Horizontal', imageUrl: 'private' }, color: { name: 'Oak' } },
    };
    const reference = JSON.parse(JSON.stringify(compactCustomerPieces([garage])));
    expect(customerPieceChanges(reference, [{ ...garage, fColor: { color: 'Brown' } }], true)).toEqual([]);
    const revised = { ...garage, designSnapshot: { ...garage.designSnapshot, color: { name: 'Walnut' } } };
    const [change] = customerPieceChanges(reference, [revised], false);
    expect(change.before.specs).toContain('Frame color: Oak');
    expect(change.after.specs).toContain('Frame color: Walnut');
    expect(JSON.stringify(change)).not.toMatch(/White|private/);
  });

  it('shows changed units on their correct openings even if they exchange sizes', () => {
    const second = { ...door, id: 10, mark: 'F3', width: 60, qty: 2 };
    const changes = customerPieceChanges([{ ...door, qty: 2 }, second], [
      door, { ...second, qty: 1 },
      { ...door, id: 11, mark: 'F2-2', width: 60 },
      { ...second, id: 12, mark: 'F3-1', qty: 1, width: 64 },
    ], true);
    expect(changes).toMatchObject([
      { action: 'UPDATE', before: { name: 'F2 · French Door', qty: 1 }, after: { name: 'F2-2 · French Door', qty: 1 } },
      { action: 'UPDATE', before: { name: 'F3 · French Door', qty: 1 }, after: { name: 'F3-1 · French Door', qty: 1 } },
    ]);
  });

  it('matches a unique mark despite a changed ID but never pairs ambiguous additions and removals', () => {
    const changed = { ...door, id: 30, width: 48 };
    expect(customerPieceChanges([door], [changed], true)).toMatchObject([{ action: 'UPDATE' }]);
    expect(customerPieceChanges([door], [{ ...changed, mark: 'New' }], true))
      .toMatchObject([{ action: 'REMOVE' }, { action: 'ADD' }]);
    expect(customerPieceChanges([door, { ...door, id: 12 }], [changed], true))
      .toMatchObject([{ action: 'REMOVE' }, { action: 'REMOVE' }, { action: 'ADD' }]);
  });

  it('detects changed glass, panel dimensions and muntin type even when the price stays the same', () => {
    const grid = { pattern: { name: 'Colonial' }, type: { name: 'Flat' },
      panels: [{ panelIndex: 1, panelLabel: 'Left', horizontalLites: 2, verticalLites: 3 }] };
    const previous = { ...door, pieceMuntin: grid, tin: { color: 'Clear' } };
    const changed = { ...previous, pieceMuntin: { ...grid, type: { name: 'Sculptured' } } };
    expect(customerPieceChanges([previous], [changed], false)).toMatchObject([{
      action: 'UPDATE', before: { specs: expect.arrayContaining(['Grid: Colonial · Flat · Left 2×3']) },
      after: { specs: expect.arrayContaining(['Grid: Colonial · Sculptured · Left 2×3']) },
    }]);
    const details = { ...changed, tin: { color: 'Grey' }, leftSideliteWidth: 13.75,
      horizontalHeights: [5, 12.5], panelCount: 2, screen: true };
    const compact = JSON.parse(JSON.stringify(compactCustomerPieces([details])));
    expect(customerPieceChanges(compact, [details], true)).toEqual([]);
    expect(customerPieceChanges([changed], compact, false)[0].after.specs)
      .toEqual(expect.arrayContaining(['Glass color: Grey', 'Left sidelite: 13.75 in',
        'Horizontal heights: 5, 12.5 in', 'Panels: 2', 'Screen: Yes']));
  });

  it('rejects invalid historical quantities or dimensions instead of inventing values', () => {
    expect(() => compactCustomerPieces([{ ...door, qty: 0 }])).toThrow();
    expect(() => compactCustomerPieces([{ ...door, width: 'unknown' }])).toThrow();
  });
});
