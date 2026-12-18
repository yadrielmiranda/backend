type ReportPiece = { qty?: unknown; prod?: { name?: string | null } | null };

/** Count the lines of this exact report (including frozen agreements), never the current catalog. */
export function estimatePieceSummary(pieces: readonly ReportPiece[]) {
  const products = new Map<string | null, number>();
  let totalUnits = 0;
  for (const piece of pieces) {
    // A missing product name is translated by the renderer. Preserve first appearance order.
    const name = piece.prod?.name?.trim() || null;
    const quantity = Number(piece.qty);
    const qty = Number.isFinite(quantity) ? quantity : 0;
    totalUnits += qty;
    products.set(name, (products.get(name) ?? 0) + qty);
  }
  return { totalUnits, groups: Array.from(products, ([name, qty]) => ({ name, qty })) };
}
