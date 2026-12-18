import Decimal from 'decimal.js';
import type { EstimateDiscountSummary } from '@/estimates/discounts/estimate-discount';
import { installationQuoteExtras } from '@/estimates/reporting/estimate-installation-summary';

type Money = string | number | { toString(): string };
type VisibleDiscount = Pick<EstimateDiscountSummary, 'installation' | 'permit' | 'city'>;
type InstallationSummary = {
  installationTotal: Money | null;
  permitIncluded: boolean;
  permitFee: Money | null;
  cityFee: Money | null;
};
type VisibleQuote = {
  total: Money;
  installationSurcharge?: Money;
  additionalServices?: Array<{ amount: Money }>;
  lines?: Parameters<typeof installationQuoteExtras>[0];
  serviceMinimumsSnapshot?: unknown;
};
type VisibleJob = {
  status: string;
  canceledAt?: Date | string | null;
  quotes: VisibleQuote[];
  permit?: { permitFeeSnapshot: Money; cityFee: Money | null } | null;
  manualDiscountSummary?: VisibleDiscount | null;
};

const decimal = (amount: Money) => new Decimal(String(amount));

// The restricted order view supplies its own quote selection. Only use the
// discounts left on that estimate after the viewer's billing data was filtered.
export function installationSummaryAmounts(summary: InstallationSummary, discount?: VisibleDiscount | null) {
  const amount = (price: Money | null, discounted?: string) =>
    price == null ? null : decimal(discounted ?? price).toFixed(2);
  return {
    installationTotal: amount(summary.installationTotal, discount?.installation?.total),
    permitFee: summary.permitIncluded ? amount(summary.permitFee, discount?.permit?.total) : null,
    cityFee: summary.permitIncluded ? amount(summary.cityFee, discount?.city?.total) : null,
  };
}

// The full job, unlike the restricted summary, displays its latest quote.
// Cancellation preserves the historical permit fees without applying a later
// material-only discount or presenting a new installation balance.
export function installationDisplayAmounts(job: VisibleJob) {
  const canceled = job.status === 'CANCELED' || job.canceledAt != null;
  const quote = canceled ? null : job.quotes[0];
  const discount = canceled ? null : job.manualDiscountSummary;
  const amounts = installationSummaryAmounts({
    installationTotal: quote?.total ?? null,
    permitIncluded: Boolean(job.permit),
    permitFee: job.permit?.permitFeeSnapshot ?? null,
    cityFee: job.permit?.cityFee ?? null,
  }, discount);
  const extras = quote?.additionalServices ?? installationQuoteExtras(quote?.lines ?? [], quote?.serviceMinimumsSnapshot);
  const base = quote && extras.reduce(
    (value, service) => value.minus(String(service.amount)),
    decimal(quote.total).minus(String(quote.installationSurcharge ?? 0)),
  );
  return {
    ...amounts,
    installationBase: base?.toFixed(2) ?? null,
    installationDiscount: decimal(discount?.installation?.discount ?? 0).toFixed(2),
    total: amounts.installationTotal == null ? null : decimal(amounts.installationTotal)
      .plus(amounts.permitFee ?? 0).plus(amounts.cityFee ?? 0).toFixed(2),
  };
}
