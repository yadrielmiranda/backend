import { pieceMarkWithSuffix } from '@/pieces/piece.constants';

type CustomerPiece = {
  name: string;
  qty: number;
  specs: string[];
  unitPrice?: string;
};

export type CustomerPieceChange = {
  action: 'ADD' | 'REMOVE' | 'UPDATE' | 'REPLACE';
  before: CustomerPiece | null;
  after: CustomerPiece | null;
};

const dimensions = {
  heightLeft: 'Left height', heightRight: 'Right height', legHeight: 'Leg height',
  sashHeight: 'Sash height', windowHeight: 'Window height', doorWidth: 'Door width',
  doorHeight: 'Door height', leftSideliteWidth: 'Left sidelite', rightSideliteWidth: 'Right sidelite',
};
const counts = { leftPanels: 'Left panels', rightPanels: 'Right panels', panelCount: 'Panels' };
const extraFields = [...Object.keys(dimensions), ...Object.keys(counts)];

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const name = (option: any) => text(option?.name) || text(option?.label);
const selection = (label: string) => label ? { name: label } : undefined;
const optionalNumber = (value: unknown) => value == null ? undefined : numeric(value);
function numeric(value: unknown): number {
  if (value == null || typeof value === 'boolean' || !String(value).trim() || !Number.isFinite(Number(value)))
    throw new Error('Invalid number in customer piece snapshot.');
  return Number(value);
}

// Keep only fields displayed in the customer comparison. Never retain entire
// catalog records, dealer prices, promotions, artwork, notes or pricing inputs.
export function compactCustomerPieces(pieces: any[]) {
  return pieces.map(p => {
    const qty = numeric(p.qty);
    if (!Number.isSafeInteger(qty) || qty < 1) throw new Error('Invalid customer piece quantity.');
    const grid = p.pieceMuntin;
    const energy = p.energySnapshot;
    return {
      id: optionalNumber(p.id),
      mark: text(p.mark), qty,
      customerPrice: p.customerPrice == null || p.customerPrice === '' ? undefined : numeric(p.customerPrice).toFixed(2),
      prod: selection(name(p.prod)), bran: selection(name(p.bran)), syst: selection(name(p.syst)),
      conf: text(p.conf?.conf) ? { conf: text(p.conf.conf) } : undefined,
      width: optionalNumber(p.width), height: optionalNumber(p.height),
      dpPosPsf: optionalNumber(p.dpPosPsf), dpNegPsf: optionalNumber(p.dpNegPsf),
      ...Object.fromEntries(extraFields.filter(key => p[key] != null).map(key => [key, numeric(p[key])])),
      horizontalHeights: p.horizontalHeights?.length ? p.horizontalHeights.map(numeric) : undefined,
      fColor: text(p.fColor?.color) ? { color: text(p.fColor.color) } : undefined,
      cryst: text(p.cryst?.glass) ? { glass: text(p.cryst.glass) } : undefined,
      tin: text(p.tin?.color) ? { color: text(p.tin.color) } : undefined,
      coat: selection(name(p.coat)), privacyOption: selection(name(p.privacyOption)),
      activeOption: selection(name(p.activeOption)), preparationOption: selection(name(p.preparationOption)),
      sillOption: selection(name(p.sillOption)), reinforcementOption: selection(name(p.reinforcementOption)),
      screen: p.screen === true || undefined, highBottom: p.highBottom === true || undefined,
      doorDesignSnapshot: text(p.doorDesignSnapshot?.code) ? { code: text(p.doorDesignSnapshot.code) } : undefined,
      designSnapshot: p.designSnapshot ? {
        design: selection(name(p.designSnapshot.design)), color: selection(name(p.designSnapshot.color)),
      } : undefined,
      pieceMuntin: grid ? {
        pattern: selection(name(grid.pattern)), type: selection(name(grid.type)),
        panels: (grid.panels ?? []).map((panel: any) => ({
          panelIndex: numeric(panel.panelIndex), panelLabel: text(panel.panelLabel) || text(panel.panelCode),
          horizontalLites: numeric(panel.horizontalLites), verticalLites: numeric(panel.verticalLites),
        })).sort((a, b) => a.panelIndex - b.panelIndex),
      } : undefined,
      energySnapshot: energy?.status === 'AVAILABLE' && energy.uFactor != null && energy.shgc != null && energy.vlt != null
        ? { status: 'AVAILABLE', uFactor: numeric(energy.uFactor), shgc: numeric(energy.shgc), vlt: numeric(energy.vlt) }
        : undefined,
    };
  });
}

function groups(pieces: any[], detailed: boolean) {
  return compactCustomerPieces(pieces).map((p, index) => {
    const product = p.prod?.name || 'Product';
    const system = [p.bran?.name, p.syst?.name].filter(Boolean).join(' · ');
    const specs: string[] = [];
    const add = (label: string, value?: string) => {
      if (value) specs.push(`${label}: ${value}`);
    };
    if (system) specs.push(system);
    add('Config', p.conf?.conf);
    if (p.width != null && p.height != null) add('Size', `${p.width} × ${p.height} in`);
    else if (p.width != null) add('Width', `${p.width} in`);
    else if (p.height != null) add('Height', `${p.height} in`);
    for (const [key, label] of Object.entries(dimensions)) if (p[key] != null) add(label, `${p[key]} in`);
    for (const [key, label] of Object.entries(counts)) if (p[key] != null) add(label, String(p[key]));
    if (p.horizontalHeights) add('Horizontal heights', `${p.horizontalHeights.join(', ')} in`);
    // The selected garage finish also supplies the frame color in the public report.
    add('Frame color', p.designSnapshot?.color?.name || p.fColor?.color);
    add('Design', p.designSnapshot?.design?.name);
    add('Design color', p.designSnapshot?.color?.name);
    add('Door design', p.doorDesignSnapshot?.code);
    add('Glass', p.cryst?.glass);
    add('Glass color', p.tin?.color);
    add('Coating', p.coat?.name);
    add('Privacy', p.privacyOption?.name);
    add('Active', p.activeOption?.name);
    add('Preparation', p.preparationOption?.name);
    add('Sill', p.sillOption?.name);
    add('Reinforcement', p.reinforcementOption?.name);
    if (p.screen) add('Screen', 'Yes');
    if (p.highBottom) add('High bottom', 'Yes');
    if (p.pieceMuntin) {
      const { pattern, type, panels } = p.pieceMuntin;
      add('Grid', [pattern?.name, type?.name, ...panels.map(panel =>
        `${panel.panelLabel || 'Panel ' + panel.panelIndex} ${panel.horizontalLites}×${panel.verticalLites}`,
      )].filter(Boolean).join(' · ') || 'Yes');
    }
    if (p.dpPosPsf || p.dpNegPsf) add('PSF', `${p.dpPosPsf ?? '—'} / ${p.dpNegPsf ?? '—'}`);
    const energy = p.energySnapshot;
    if (energy) add('NFRC', `U-factor ${energy.uFactor} · SHGC ${energy.shgc} · VLT ${energy.vlt}`);
    const piece = {
      name: `${p.mark || '#' + (index + 1)} · ${product}`, specs,
      ...(detailed && p.customerPrice != null ? { unitPrice: p.customerPrice } : {}),
    };
    return {
      id: p.id, mark: p.mark, index, remaining: p.qty, qty: p.qty, piece,
      model: JSON.stringify([product, system]),
      // Agreement content excludes marks. A simulated revision can also have
      // different row IDs from the same pieces after it has been applied.
      signature: JSON.stringify([product, specs, piece.unitPrice]),
    };
  });
}

type Group = ReturnType<typeof groups>[number];

export function customerPieceChanges(before: any[], after: any[], detailed: boolean): CustomerPieceChange[] {
  const previous = groups(before, detailed);
  const current = groups(after, detailed);
  const changes: CustomerPieceChange[] = [];
  function pair(old: Group, next: Group) {
    const qty = Math.min(old.remaining, next.remaining);
    old.remaining -= qty;
    next.remaining -= qty;
    if (qty && old.signature !== next.signature) {
      changes.push({
        action: old.model === next.model ? 'UPDATE' : 'REPLACE',
        before: { ...old.piece, qty }, after: { ...next.piece, qty },
      });
    }
  }

  // Consume units in groups, never expand a quantity into individual records.
  // A stable ID or unique mark identifies the same opening, even if two
  // openings swapped measurements. Repeated blank marks cannot prove identity.
  const byId = new Map(previous.filter(g => g.id != null).map(g => [g.id, g]));
  const uniqueMarks = (items: Group[]) => {
    const map = new Map<string, Group | null>();
    for (const item of items) if (item.mark) map.set(item.mark, map.has(item.mark) ? null : item);
    return map;
  };
  const oldMarks = uniqueMarks(previous);
  const newMarks = uniqueMarks(current);
  for (const next of current) {
    const old = byId.get(next.id);
    if (old) pair(old, next);
  }
  for (const next of current) {
    const old = oldMarks.get(next.mark);
    if (old && newMarks.get(next.mark)) pair(old, next);
  }

  // Installation retains the original ID and uses "-<source unit>" for
  // split groups. Match these before consuming identical specs from other
  // openings, since two openings may have exchanged measurements.
  const retained = new Set(current.map(g => g.id));
  for (const next of current) {
    if (!next.remaining || !newMarks.get(next.mark) || oldMarks.has(next.mark)) continue;
    const suffix = /-([1-9]\d*)$/.exec(next.mark);
    if (!suffix) continue;
    const unit = Number(suffix[1]);
    const sources = previous.filter(old => old.remaining && old.id != null && retained.has(old.id) &&
      unit <= old.qty && pieceMarkWithSuffix(old.mark || `#${old.index + 1}`, suffix[0]) === next.mark);
    if (sources.length === 1) pair(sources[0], next);
  }

  // With no reliable link, cancel unchanged units and show the rest as
  // additions/removals. Never infer a replacement just from the array index.
  const identical = new Map<string, Group[]>();
  for (const old of previous) {
    if (!old.remaining) continue;
    const matches = identical.get(old.signature) ?? [];
    matches.push(old);
    identical.set(old.signature, matches);
  }
  for (const next of current) {
    const matches = identical.get(next.signature);
    while (next.remaining && matches?.length) {
      const old = matches[matches.length - 1];
      pair(old, next);
      if (!old.remaining) matches.pop();
    }
  }

  for (const old of previous) {
    if (old.remaining) changes.push({ action: 'REMOVE', before: { ...old.piece, qty: old.remaining }, after: null });
  }
  for (const next of current) {
    if (next.remaining) changes.push({ action: 'ADD', before: null, after: { ...next.piece, qty: next.remaining } });
  }
  return changes;
}
