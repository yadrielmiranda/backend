import Decimal from 'decimal.js';
import type { AuthUser } from '@/auth/types/auth-user.type';
import type { MaterialPricingColumn } from '@/dealer-network/material-pricing';
import { paidPrincipal } from '@/payments/payment-accounting';
import { dealerServiceProfits } from './dealer-service-profits';
import { projectTotal, reportAmounts, reportProfit } from './estimate-report-amounts';

type EditorSource = Parameters<typeof reportAmounts>[0];
type Proposal = Record<string, unknown>;

// A pending measurement revision replaces only the material amounts in the
// editor. Never forward its JSON (it also contains factory and network costs).
function proposedMaterials(revision: Proposal) {
  const { priceT, taxRate, taxAmount, totalPayable, discountAmount, customerPriceT,
    customerTaxRate, customerTaxAmount, customerTotalPayable, customerDiscountAmount } = revision;
  return { priceT, taxRate, taxAmount, totalPayable, discountAmount, customerPriceT,
    customerTaxRate, customerTaxAmount, customerTotalPayable, customerDiscountAmount } as Partial<EditorSource>;
}

function proposedColumns(estimate: EditorSource, revision: Proposal): MaterialPricingColumn[] | undefined {
  return estimate.materialPricing?.map(({ level, name, isYourCost }) => {
    const identity = { level, name, isYourCost };
    if (level !== 'CUSTOMER' && level !== (estimate.dealerNetwork?.level ?? 'DEALER')) {
      return { ...identity, subtotal: null, taxRate: null, taxAmount: null, total: null };
    }
    const customer = level === 'CUSTOMER';
    const before = customer ? revision.originalCustomerPriceT : revision.originalPriceT;
    const promotion = customer ? revision.customerDiscountAmount : revision.discountAmount;
    return {
      ...identity,
      subtotal: String(customer ? revision.customerPriceT : revision.priceT),
      taxRate: String(customer ? revision.customerTaxRate : revision.taxRate),
      taxAmount: String(customer ? revision.customerTaxAmount : revision.taxAmount),
      total: String(customer ? revision.customerTotalPayable : revision.totalPayable),
      ...(before != null && { beforePromotion: String(before) }),
      ...(promotion != null && { promotionDiscount: String(promotion) }),
    };
  });
}

function retainedDeposit(estimate: EditorSource) {
  if (estimate.installationJob?.status !== 'CANCELED') return 0;
  const retained = (estimate.payments ?? []).reduce((sum, payment) => {
    if (payment.type !== 'INSTALLATION_DEPOSIT') return sum;
    return sum.plus(paidPrincipal(payment));
  }, new Decimal(0));
  return Decimal.max(0, retained).toDecimalPlaces(2).toNumber();
}

export function buildEditorAmounts(estimate: EditorSource, viewer: AuthUser, proposal?: Proposal) {
  const revision = estimate.installationSummary && proposal;
  const network = estimate.dealerNetwork;
  const comparison = Boolean(network || estimate.dealerModeSnapshot) &&
    ['admin', 'operator', 'dealer'].includes(viewer.role?.name);
  const columns = revision ? proposedColumns(estimate, revision) : estimate.materialPricing;
  const ownerPricing = columns?.find(column => column.level === (network?.level ?? 'DEALER'));
  const customerPricing = columns?.find(column => column.level === 'CUSTOMER');
  const charges = comparison ? estimate.customerChargesSummary : null;
  const manual = estimate.manualDiscountSummary;
  const values = reportAmounts(revision ? { ...estimate, ...proposedMaterials(revision) } : estimate,
    { ownerPricing, charges });
  const installation = estimate.installationSummary;
  const customerProjectTotal = customerPricing
    ? customerPricing.total == null ? null : projectTotal(customerPricing.total, values.customerServiceCharges, values.deliveryTotal)
    : values.customerProjectTotal;
  return {
    proposed: Boolean(revision),
    ...(revision && columns && { proposedColumns: columns }),
    internal: values.internal,
    internalProjectTotal: values.ownerProjectTotal,
    deliveryTotal: values.deliveryTotal,
    extras: installation?.additionalServices ?? [],
    installationBase: values.installationBase,
    installationTotal: values.installationAfterDiscount,
    permitFee: installation?.permitIncluded ? Number(manual?.permit.total ?? installation.permitFee) : 0,
    cityFee: installation?.permitIncluded && installation.cityFee != null
      ? Number(manual?.city.total ?? installation.cityFee) : null,
    retainedDeposit: retainedDeposit(estimate),
    ...(comparison && {
      customer: values.customer, customerProjectTotal, serviceDiscount: values.serviceDiscount,
      systemServices: new Decimal(charges?.systemTotal ?? 0)
        .minus(manual?.payer === 'ACCOUNT_OWNER' ? values.serviceDiscount : 0).toDecimalPlaces(2).toNumber(),
      customerServices: values.customerServiceCharges,
      ...(network?.canAssist !== false && {
        profit: reportProfit(values, network?.materialProfit, !network || network.viewerIsOwner),
        serviceEarnings: dealerServiceProfits(estimate),
      }),
    }),
  };
}
