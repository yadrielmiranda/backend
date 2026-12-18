import Decimal from 'decimal.js';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { calculateEstimateDiscount, type EstimateDiscountSummary } from '@/estimates/discounts/estimate-discount';
import { networkSnapshot, type NetworkLevel, type NetworkPiecePricing } from './dealer-network';

export type MaterialPricingColumn = {
  level: NetworkLevel | 'CUSTOMER';
  name: string | null;
  isYourCost: boolean;
  subtotal: string | null;
  taxRate: string | null;
  taxAmount: string | null;
  total: string | null;
  beforePromotion?: string;
  promotionDiscount?: string;
  beforeDiscount?: string;
  discount?: string;
};

type EstimatePrices = Parameters<typeof calculateEstimateDiscount>[0] & {
  idUser?: number;
  user?: { username?: string; role?: { name?: string }; parentDealerId?: number | null; parentDealer?: { parentDealerId?: number | null } | null };
  customerFirstName?: string | null;
  customerLastName?: string | null;
  dealerNetworkSnapshot?: unknown;
  networkBillingPriceT?: unknown;
  networkRootPriceT?: unknown;
  networkSubdealerPriceT?: unknown;
  originalPriceT?: unknown;
  originalCustomerPriceT?: unknown;
  taxAmount?: unknown;
  customerTaxAmount?: unknown;
  pieces?: ReadonlyArray<{ qty?: number; networkPricing?: unknown }>;
  manualDiscountSummary?: EstimateDiscountSummary | null;
};

function decimal(value: unknown): Decimal | null {
  if (value == null || value === '') return null;
  try {
    const amount = new Decimal(String(value));
    return amount.isFinite() ? amount : null;
  } catch { return null; }
}

// Each saved unit price already includes per-level rounding. Multiplying aggregate markups
// would give a different result on estimates with several pieces.
export function savedPieceTotal(pieces: EstimatePrices['pieces'], index: number, field: 'prices' | 'regularPrices'): Decimal | null {
  if (!pieces?.length) return null;
  let total = new Decimal(0);
  for (const piece of pieces) {
    const pricing = piece.networkPricing as NetworkPiecePricing | null;
    const unit = pricing?.version === 1 ? decimal(pricing[field]?.[index]) : null;
    if (!unit || !Number.isInteger(piece.qty) || piece.qty < 0) return null;
    total = total.add(unit.mul(piece.qty));
  }
  return total;
}

export function materialPricingColumns(estimate: EstimatePrices, viewer?: AuthUser): MaterialPricingColumn[] | undefined {
  const admin = viewer?.role?.name === 'admin';
  if (!admin && viewer?.role?.name !== 'dealer') return;
  const snapshot = networkSnapshot(estimate);
  if (!snapshot && !estimate.dealerModeSnapshot && estimate.user?.role?.name !== 'dealer') return;
  if (!snapshot && !estimate.idUser) return;

  const owner = estimate.user;
  const ownerLevel: NetworkLevel = owner?.parentDealerId == null ? 'DEALER' :
    owner.parentDealer?.parentDealerId == null ? 'SUBDEALER' : 'DISTRIBUTOR';
  const nodes = snapshot?.nodes ?? [{ id: estimate.idUser, level: ownerLevel, username: owner?.username, taxRate: estimate.taxRate }];
  const viewerIndex = nodes.findIndex(node => node.id === viewer?.id);
  if (!admin && viewerIndex < 0) return;
  const savedParent = nodes[viewerIndex - 1]?.id ?? null;
  const canSeeDownstream = admin || !snapshot || viewer.parentDealerId === savedParent;
  const discount = estimate.manualDiscountSummary !== undefined ? estimate.manualDiscountSummary
    : estimate.manualDiscount ? calculateEstimateDiscount(estimate) : null;
  const customerName = [estimate.customerFirstName, estimate.customerLastName].filter(Boolean).join(' ').trim() || null;
  const columns: MaterialPricingColumn[] = [];
  for (let index = admin ? 0 : viewerIndex; index <= (canSeeDownstream ? nodes.length : viewerIndex); index++) {
    const customer = index === nodes.length;
    const isOwner = index === nodes.length - 1;
    const node = nodes[index];
    const isBilledAccount = snapshot ? snapshot.payerType === 'ACCOUNT_OWNER' && index === snapshot.billingIndex : isOwner;
    const billingSubtotal = snapshot && isBilledAccount ? estimate.networkBillingPriceT : null;
    const levelSubtotal = index === 0 ? estimate.networkRootPriceT : estimate.networkSubdealerPriceT;
    const storedSubtotal = customer ? estimate.customerPriceT : billingSubtotal ?? (isOwner ? estimate.priceT : levelSubtotal);
    const subtotal = decimal(storedSubtotal) ?? (snapshot && savedPieceTotal(estimate.pieces, index, 'prices'));
    const original = decimal(customer ? estimate.originalCustomerPriceT : isOwner ? estimate.originalPriceT : null)
      ?? (snapshot && savedPieceTotal(estimate.pieces, index, 'regularPrices'));
    const payerTaxRate = isBilledAccount ? snapshot?.billingTaxRate : null;
    const taxRate = decimal(customer ? estimate.customerTaxRate : payerTaxRate ?? (isOwner ? estimate.taxRate : null) ?? node.taxRate);
    const useSavedOwnerTotals = isOwner && (!snapshot || !isBilledAccount ||
      (taxRate?.toString() === decimal(estimate.taxRate)?.toString() && subtotal?.toString() === decimal(estimate.priceT)?.toString()));
    const materialDiscount = discount && (discount.payer === 'CUSTOMER' ? customer : isBilledAccount) && decimal(discount.material.netDiscount)?.gt(0)
      ? discount.material : null;
    const storedTax = customer ? estimate.customerTaxAmount : useSavedOwnerTotals ? estimate.taxAmount : null;
    const tax = subtotal && (decimal(storedTax) ?? taxRate?.mul(subtotal).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
    const storedTotal = customer ? estimate.customerTotalPayable : useSavedOwnerTotals ? estimate.totalPayable : null;
    const total = subtotal && (decimal(storedTotal) ?? (tax && subtotal.add(tax)));
    columns.push({
      level: customer ? 'CUSTOMER' : node.level,
      name: customer ? customerName : node.username ?? null,
      isYourCost: !admin && !customer && index === viewerIndex,
      subtotal: materialDiscount?.subtotal ?? subtotal?.toFixed(2) ?? null,
      taxRate: taxRate?.toString() ?? null,
      taxAmount: materialDiscount?.tax ?? tax?.toFixed(2) ?? null,
      total: materialDiscount?.total ?? total?.toFixed(2) ?? null,
      ...(original && subtotal && original.gt(subtotal) ? {
        beforePromotion: original.toFixed(2), promotionDiscount: original.sub(subtotal).toFixed(2),
      } : {}),
      ...(materialDiscount && subtotal ? { beforeDiscount: subtotal.toFixed(2), discount: materialDiscount.netDiscount } : {}),
    });
  }
  return columns;
}
