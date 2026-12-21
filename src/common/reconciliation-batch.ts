/** One bounded page per tick. The cursor is local to a single worker and queue.
 * A restart can repeat checks, so the usual per-record locks still apply. */
export class ReconciliationBatch<Key> {
  private progress?: { after: Key; cutoff: Date };

  constructor(private readonly size: number) {}

  async read<Row extends Key>(
    load: (page: { after?: Key; cutoff: Date; take: number }) => Promise<Row[]>,
  ): Promise<Row[]> {
    // Freeze the end of this pass so new work cannot postpone retries forever.
    const { after, cutoff } = this.progress ?? { after: undefined, cutoff: new Date() };
    const rows = await load({ after, cutoff, take: this.size });
    // Advance by the last row read, even if it fails, is skipped or is grouped
    // with another row. A failed query, in contrast, leaves the page intact.
    this.progress = rows.length === this.size ? { after: rows[rows.length - 1], cutoff } : undefined;
    // An exact multiple of the page size (or vanished tail) needn't cost a tick.
    if (!rows.length && after !== undefined) return this.read(load);
    return rows;
  }
}
