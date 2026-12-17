import Decimal from 'decimal.js';
import { agreementScopes, sha256 } from './agreement-content';
import { compactCustomerPieces, customerPieceChanges, type CustomerPieceChange } from './customer-piece-changes';

type Amount = { amount: string | null; pending?: boolean };
type Line = { description: string; amount: string | null };
export type CustomerChanges = {
  basis: 'SIGNED' | 'DEPOSIT';
  details: boolean;
  previousQty: number;
  newQty: number;
  previousTotal: string;
  newTotal: string;
  difference: string;
  previousIncomplete: boolean;
  newIncomplete: boolean;
  pieces: CustomerPieceChange[];
  charges: { description: string; before: Amount | null; after: Amount | null }[];
};

// Contact details can be replaced on an editable estimate. Do not transfer the
// previous customer's quote to a new recipient or store their contact details.
function recipient(snapshot: any) {
  const fields = [snapshot.customerFirstName, snapshot.customerLastName, snapshot.customerEmail]
    .map(value => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' '));
  fields.push(String(snapshot.customerPhone ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''));
  if (!fields.every(Boolean)) return null;
  return sha256(JSON.stringify([snapshot.id, ...fields]));
}

const validPrice = (amount: unknown) => amount != null && !!String(amount).trim() &&
  Number.isFinite(Number(amount)) && Number(amount) >= 0;

function completeScope(snapshot: any, detailed: boolean) {
  const custom = snapshot.customerChargesSummary;
  if (custom) {
    if (!Array.isArray(custom.lines)) return false;
    if (!detailed) return true;
    const published = custom.lines.filter(line => line.usedInCustomerQuote !== false);
    if (!validPrice(custom.customerTotal) ||
        published.some(line => line.customerAmount !== null && !validPrice(line.customerAmount))) return false;
    return published.reduce((sum: Decimal, line) => sum.plus(line.customerAmount ?? 0), new Decimal(0))
      .eq(custom.customerTotal);
  }
  const installation = snapshot.installationSummary;
  if (!installation) return installation === null;
  if (typeof installation.permitIncluded !== 'boolean' || !Array.isArray(installation.additionalServices) ||
      (installation.permitIncluded && (!validPrice(installation.permitFee) ||
        (installation.cityFee !== null && !validPrice(installation.cityFee))))) return false;
  if (!detailed) return true;
  if (installation.installationAmount === null) return installation.installationTotal === null;
  if (!validPrice(installation.installationAmount) || !validPrice(installation.installationTotal) ||
      installation.additionalServices.some(service => !validPrice(service.amount))) return false;
  return installation.additionalServices.reduce((sum: Decimal, service) => sum.plus(service.amount),
    new Decimal(installation.installationAmount)).eq(installation.installationTotal);
}

// Only consume the published customer quote. Never reconstruct old prices from
// current settings, the dealer's ledger or an installation revision.
export function customerReference(snapshot: any) {
  if (!snapshot?.id || !Array.isArray(snapshot.pieces) || !snapshot.pieces.length) return null;
  const detailed = snapshot.publicPricingMode === 'detailed';
  if (!detailed && snapshot.publicPricingMode !== 'total') return null;
  const customer = recipient(snapshot);
  const amount = detailed ? snapshot.customerTotalPayable : snapshot.publicProjectTotal;
  if (!customer || !validPrice(amount) || !completeScope(snapshot, detailed)) return null;
  if (detailed && snapshot.pieces.some(p => !validPrice(p.customerPrice))) return null;
  if (!detailed && typeof snapshot.publicProjectTotalIncomplete !== 'boolean') return null;
  // Detailed agreement charges already account for customer discounts and
  // dealer-selected line prices. Total-only snapshots redact those amounts.
  // Custom charges already bundle the installation surcharge into Installation.
  // Use that same presentation on both sides even when only one uses custom prices.
  const charges = agreementScopes({
    ...snapshot, pieces: [],
    installationSummary: snapshot.installationSummary && {
      ...snapshot.installationSummary, installationSurcharge: undefined,
    },
  }).charges;
  // In total-only custom quotes all published line amounts, including pending
  // ones, were replaced by zero. A scope-only comparison cannot infer which
  // specific fee was pending from that zero.
  const redacted = !detailed && !!snapshot.customerChargesSummary;
  const total = detailed ? charges.projectTotal : new Decimal(amount).toFixed(2);
  if (!Number.isFinite(Number(total))) return null;
  return {
    version: 1, customer, detailed, total,
    incomplete: detailed ? charges.incomplete : Boolean(snapshot.publicProjectTotalIncomplete),
    material: charges.materialTotal, redacted,
    lines: charges.lines.map(({ description, amount }) => ({ description, amount })),
    pieces: compactCustomerPieces(snapshot.pieces),
  };
}

export type CustomerReference = ReturnType<typeof customerReference>;

function visibleAmount(line: Line | undefined, detailed: boolean): Amount | null {
  if (!line) return null;
  if (detailed) return { amount: line.amount };
  return line.amount == null ? { amount: null, pending: true } : { amount: null };
}

function validReference(ref: CustomerReference) {
  if (!ref || ref.version !== 1 || !ref.customer || typeof ref.detailed !== 'boolean' ||
      !Array.isArray(ref.pieces) || !ref.pieces.length || !Array.isArray(ref.lines) ||
      typeof ref.incomplete !== 'boolean' || !/^\d+\.\d{2}$/.test(ref.total) ||
      !/^\d+\.\d{2}$/.test(ref.material) || ref.lines.some(line =>
        typeof line.description !== 'string' || !line.description.trim() ||
        (line.amount !== null && !/^-?\d+\.\d{2}$/.test(line.amount)))) return false;
  if (!ref.detailed) return true;
  return ref.pieces.every(p => validPrice(p.customerPrice)) &&
    ref.incomplete === ref.lines.some(line => line.amount === null) &&
    ref.lines.reduce((sum, line) => sum.plus(line.amount ?? 0), new Decimal(ref.material)).eq(ref.total);
}

// Different services can share a description. Cancel unchanged occurrences
// before pairing edits so removing one does not reprice the next one.
function changedCharges(before: CustomerReference, after: CustomerReference, details: boolean) {
  const byName = new Map<string, { previous: Line[]; current: Line[] }>();
  const add = (line: Line, side: 'previous' | 'current') => {
    const name = line.description;
    if (!details && ['Installation discount', 'Permit Fee discount', 'City Fee discount'].includes(name)) return;
    if (!byName.has(name)) byName.set(name, { previous: [], current: [] });
    byName.get(name)[side].push(line);
  };
  before.lines.forEach(line => add(line, 'previous'));
  after.lines.forEach(line => add(line, 'current'));
  const changes: CustomerChanges['charges'] = [];
  for (const [name, { previous, current }] of byName) {
    const removed = previous.filter(old => {
      const index = current.findIndex(next => details ? old.amount === next.amount
        : before.redacted || after.redacted || (old.amount === null) === (next.amount === null));
      if (index === -1) return true;
      current.splice(index, 1);
      return false;
    });
    for (let i = 0; i < Math.max(removed.length, current.length); i++) {
      changes.push({
        description: name === 'Permit Fee' ? 'Permit management' : name,
        before: visibleAmount(removed[i], details), after: visibleAmount(current[i], details),
      });
    }
  }
  return changes;
}

export function compareCustomerReferences(
  before: CustomerReference, after: CustomerReference, basis: CustomerChanges['basis'], detailed: boolean,
): CustomerChanges | null {
  if (!validReference(before) || !validReference(after) || before.customer !== after.customer) return null;
  const details = detailed && before.detailed && after.detailed;
  const pieces = customerPieceChanges(before.pieces, after.pieces, details);
  const difference = new Decimal(after.total).minus(before.total).toFixed(2);
  const charges = changedCharges(before, after, details);
  if (details && before.material !== after.material) {
    charges.unshift({
      description: 'Materials including tax',
      before: { amount: before.material }, after: { amount: after.material },
    });
  }
  if (!pieces.length && !charges.length && before.incomplete === after.incomplete && difference === '0.00') return null;
  const qty = (ref: CustomerReference) => ref.pieces.reduce((sum, p) => sum + Number(p.qty), 0);
  return {
    basis, details, pieces, charges, previousQty: qty(before), newQty: qty(after),
    previousTotal: before.total, newTotal: after.total, difference,
    previousIncomplete: before.incomplete, newIncomplete: after.incomplete,
  };
}

export function compareCustomerSnapshots(
  before: unknown, after: unknown, basis: CustomerChanges['basis'], detailed: boolean,
) {
  return compareCustomerReferences(customerReference(before), customerReference(after), basis, detailed);
}
