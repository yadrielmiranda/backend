import Decimal from 'decimal.js';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { calculateMaterialProfitBases } from '@/common/material-profit-bases';
import type { MaterialPricingColumn } from '@/dealer-network/material-pricing';
import type { EstimateDiscountSummary } from '../discounts/estimate-discount';
import type { EstimateWithRelations } from '../estimates.service';
import { dealerServiceProfits } from './dealer-service-profits';

const decimal = (value: unknown) =>
  value != null && String(value).trim() && Number.isFinite(Number(value))
    ? new Decimal(String(value)) : new Decimal(0);
const money = (value: Decimal) => value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

export function projectTotal(material: unknown, services: unknown, delivery: unknown) {
  return money(decimal(material).plus(decimal(services)).plus(decimal(delivery)));
}

export function reportMaterialTotals(
  values: Record<string, unknown>,
  manual?: Pick<EstimateDiscountSummary['material'], 'tax' | 'total' | 'netDiscount'> | null,
) {
  const subtotal = decimal(values.subtotal);
  const discount = decimal(values.discount);
  const manualNetDiscount = decimal(manual?.netDiscount);
  return {
    subtotal: money(subtotal),
    discount: money(discount),
    manualNetDiscount: money(manualNetDiscount),
    beforePromotion: money(subtotal.plus(discount)),
    afterDiscount: money(subtotal.minus(manualNetDiscount)),
    taxRate: Number(values.taxRate ?? 0),
    taxAmount: money(decimal(manual?.tax ?? values.taxAmount)),
    total: money(decimal(manual?.total ?? values.total)),
  };
}

type Source = Partial<EstimateWithRelations> & {
  dealerNetwork?: { level?: string; canAssist?: boolean; viewerIsOwner?: boolean; materialProfit?: string | null };
  materialPricing?: MaterialPricingColumn[];
};

// Work only with the report's already selected prices. Never refresh a catalog,
// an installation quote or a tax rate while reading an estimate or agreement.
export function reportAmounts(
  estimate: Source,
  {
    manual = estimate.manualDiscountSummary,
    charges = estimate.customerChargesSummary,
    ownerPricing,
    hidePromotions = false,
  }: {
    manual?: EstimateDiscountSummary | null;
    charges?: Source['customerChargesSummary'];
    ownerPricing?: MaterialPricingColumn;
    hidePromotions?: boolean;
  } = {},
) {
  const ownerDiscount = manual?.payer === 'ACCOUNT_OWNER';
  const customerDiscount = manual?.payer === 'CUSTOMER';
  const internal = reportMaterialTotals({
    discount: estimate.discountAmount, subtotal: estimate.priceT,
    taxRate: estimate.taxRate, taxAmount: estimate.taxAmount, total: estimate.totalPayable,
  }, ownerDiscount ? manual.material : null);
  const customer = reportMaterialTotals({
    discount: hidePromotions ? 0 : estimate.customerDiscountAmount, subtotal: estimate.customerPriceT,
    taxRate: estimate.customerTaxRate, taxAmount: estimate.customerTaxAmount, total: estimate.customerTotalPayable,
  }, customerDiscount ? manual.material : null);
  const installation = estimate.installationSummary;
  const hasInstallation = Boolean(installation ||
    (estimate.installationJob && estimate.installationJob.status !== 'CANCELED'));
  const fulfillment = estimate.order ? null : estimate.fulfillmentSummary;
  const deliveryTotal = fulfillment?.choice === 'DELIVERY' && !hasInstallation
    ? money(Decimal.max(0, decimal(fulfillment.deliveryTotal))) : 0;
  const otherDiscount = decimal(manual?.permit?.discount).plus(decimal(manual?.city?.discount));
  const installationDiscount = decimal(manual?.installation?.discount);
  const serviceDiscount = otherDiscount.plus(installationDiscount);
  const installationTotal = decimal(installation?.installationTotal);
  const shared = installationTotal.plus(installation?.permitIncluded ? decimal(installation.permitFee) : 0)
    .plus(decimal(installation?.cityFee));
  const internalCharges = money(shared.minus(ownerDiscount ? serviceDiscount : 0));
  const customerServiceCharges = money((charges ? decimal(charges.customerTotal) : shared)
    .minus(customerDiscount ? serviceDiscount : 0));
  const internalProjectTotal = projectTotal(internal.total, internalCharges, deliveryTotal);
  return {
    internal, customer, internalCharges, customerServiceCharges, deliveryTotal,
    internalProjectTotal,
    ownerProjectTotal: !ownerPricing ? internalProjectTotal : ownerPricing.total == null
      ? null : projectTotal(ownerPricing.total, internalCharges, deliveryTotal),
    customerProjectTotal: projectTotal(customer.total, customerServiceCharges, deliveryTotal),
    serviceDiscount: money(serviceDiscount),
    otherServiceDiscount: money(otherDiscount),
    installationBase: money(decimal(installation?.installationAmount).minus(decimal(installation?.installationSurcharge))),
    installationAfterDiscount: money(installationTotal.minus(installationDiscount)),
  };
}

export function reportProfit(
  values: ReturnType<typeof reportAmounts>,
  networkProfit: string | null | undefined,
  includeServices: boolean,
) {
  const material = networkProfit != null ? decimal(networkProfit)
    : decimal(values.customer.afterDiscount).minus(values.internal.afterDiscount);
  const services = includeServices ? decimal(values.customerServiceCharges).minus(values.internalCharges) : decimal(0);
  return { material: money(material), services: money(services), total: money(material.plus(services)) };
}

// The estimate's projected margin always uses its own quoted amounts. Actual
// costs, payments and settled earnings belong to the separate financial report.
type CompanyQuote = Pick<Source, 'user' | 'dealerNetwork' | 'dealerNetworkSnapshot' | 'networkBillingPriceT' |
  'dealerModeSnapshot' | 'customerPriceT' | 'priceT' | 'rateT' | 'manualDiscountSummary'>;

export function reportCompanyAmounts(estimate: CompanyQuote) {
  const network = estimate.dealerNetwork || estimate.dealerNetworkSnapshot;
  const internalDealer = estimate.user?.role?.name === 'dealer' && estimate.dealerModeSnapshot === 'INTERNAL';
  const quoteSale = network ? estimate.networkBillingPriceT
    : internalDealer ? estimate.customerPriceT : estimate.priceT;
  const manual = estimate.manualDiscountSummary;
  // Network discounts already use the payer selected by billingEstimate.
  const discountedSale = network || manual?.payer === (internalDealer ? 'CUSTOMER' : 'ACCOUNT_OWNER')
    ? manual?.material.subtotal : undefined;
  const saleSubtotal = decimal(discountedSale ?? quoteSale);
  const factoryRate = decimal(estimate.rateT);
  const { expectedProfit } = calculateMaterialProfitBases({
    customerPrice: saleSubtotal, appBasePrice: factoryRate, dealerPrice: saleSubtotal,
  });
  return {
    factoryRate: money(factoryRate),
    materialSaleSubtotal: money(saleSubtotal),
    estimatedCompanyProfit: money(expectedProfit),
  };
}

// Called only after network and role filtering. A masked discount, commission
// or account price must never be recoverable through a derived amount.
export function buildPrivateReportAmounts(estimate: Source, viewer: AuthUser) {
  const staff = viewer.role?.name === 'admin' || viewer.role?.name === 'operator';
  const ownerIsDealer = estimate.user?.role?.name === 'dealer';
  const network = estimate.dealerNetwork;
  const comparison = ownerIsDealer && (staff || viewer.role?.name === 'dealer');
  const ownerPricing = estimate.materialPricing?.find(column => column.level === (network?.level ?? 'DEALER'));
  const values = reportAmounts(estimate, {
    ownerPricing,
    charges: ownerIsDealer ? estimate.customerChargesSummary : null,
  });
  return {
    internal: values.internal,
    internalCharges: values.internalCharges,
    internalProjectTotal: values.internalProjectTotal,
    installationBase: values.installationBase,
    installationAfterDiscount: values.installationAfterDiscount,
    serviceDiscount: values.serviceDiscount,
    otherServiceDiscount: values.otherServiceDiscount,
    ...(ownerIsDealer && {
      customer: values.customer,
      customerProjectTotal: values.customerProjectTotal,
      customerServiceCharges: values.customerServiceCharges,
    }),
    ...(comparison && { ownerProjectTotal: values.ownerProjectTotal }),
    ...(comparison && (staff || network?.canAssist !== false) && {
      profit: reportProfit(values, network?.materialProfit, !network || network.viewerIsOwner),
      serviceEarnings: dealerServiceProfits(estimate),
    }),
    ...(staff && { company: reportCompanyAmounts(estimate) }),
  };
}
