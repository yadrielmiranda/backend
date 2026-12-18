/** The dashboard count and the Pending PO list filter must include the same orders. */
export function isPendingFactoryPo(order: { poNumber?: string | null; status?: { name: string } | null }) {
  return !order.poNumber?.trim() && order.status?.name?.trim().toLowerCase() !== 'delivered';
}
