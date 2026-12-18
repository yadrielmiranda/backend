import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { map } from 'rxjs/operators';
import Decimal from 'decimal.js';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { installationQuoteExtras } from '@/estimates/reporting/estimate-installation-summary';

type RecordValue = Record<string, any>;

const pick = (value: RecordValue, keys: string[]) =>
  Object.fromEntries(
    keys.filter((key) => key in value).map((key) => [key, value[key]]),
  );

function record(value: unknown): value is RecordValue {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

const internalFields = new Set([
  'networkProfitBreakdown',
  'coverageSnapshot',
  'estimatedMinutes',
  'timeSnapshot',
  'rate',
  'rateT',
  'rateReal',
  'netProfit',
  'netProfitReal',
  'markup',
  'markupOverride',
  'installationPriceProfileId',
  'providerCostSnapshot',
  'companyGrossMargin',
  'profileIncrease',
  'profileRateAdjustmentsSnapshot',
  'rateAdjustmentSnapshot',
  'saleRate',
  'installationProcessingSummary',
]);
const credentialFields = new Set([
  'password',
  'passwordHash',
  'refreshTokenHash',
]);

function presentQuote(quote: RecordValue, user: AuthUser | undefined) {
  const admin = user?.role?.name === 'admin';
  const lines = quote.lines.map((line: RecordValue) => {
    const quantity = Math.max(1, Number(line.occurrences) || 1);
    const unitPrice = new Decimal(String(line.adjustedAmount)).div(quantity).toFixed(6);
    if (admin) return { ...line, unitPrice };
    const requested = line.origin === 'USER_SELECTED';
    return {
      ...pick(line, [
        'id',
        'quoteId',
        'serviceId',
        'measurementId',
        'serviceNameSnapshot',
        'componentLabel',
        'description',
        'sortOrder',
        'occurrences',
        'adjustedAmount',
      ]),
      // Conserva las medidas ingresadas para poder editar una solicitud pendiente.
      ...(requested
        ? pick(line, [
            'widthIn',
            'heightIn',
            'areaSqFt',
            'panelCount',
            'lengthIn',
          ])
        : {}),
      unitPrice,
      isRequestedService: requested,
      canRemove:
        (quote.status === 'DRAFT' || (quote.status === 'SUPERSEDED' && !quote.submittedAt && user?.role?.name === 'operator')) &&
        (requested ||
          (user?.role?.name === 'operator' && line.origin === 'FIELD_ADDED')),
    };
  });
  const linesTotal = lines.reduce(
    (sum: Decimal, line: RecordValue) => sum.add(String(line.adjustedAmount)),
    new Decimal(0),
  );
  const total = new Decimal(String(quote.total));
  const amounts = {
    lines,
    additionalServices: installationQuoteExtras(quote.lines, quote.serviceMinimumsSnapshot),
    // Muestra el importe restante sin revelar las reglas de mínimos que lo originaron.
    additionalInstallationCharge: Decimal.max(
      0, total.minus(linesTotal).minus(String(quote.installationSurcharge ?? 0)),
    ).toFixed(2),
  };
  if (admin) {
    const providerCost = quote.providerCostSnapshot?.total;
    return {
      ...quote,
      ...amounts,
      pricingDetailsVisible: true,
      profileIncrease: new Decimal(String(quote.adjustedSubtotal ?? 0))
        .minus(String(quote.baseSubtotal ?? 0)).toFixed(2),
      companyGrossMargin: providerCost == null ? null : total.minus(String(providerCost)).toFixed(2),
    };
  }
  return {
    ...pick(quote, [
      'id',
      'jobId',
      'version',
      'status',
      'approvalReason',
      'total',
      'installationSurcharge',
      'needsRecalculation',
      'notes',
      'submittedAt',
      'approvedAt',
      'createdAt',
      'updatedAt',
      'approvals',
    ]),
    pricingDetailsVisible: false,
    ...amounts,
  };
}

export function presentInstallationPricing(
  value: unknown,
  user?: AuthUser,
): any {
  const admin = user?.role?.name === 'admin';
  const visit = (input: unknown): any => {
    if (Array.isArray(input)) return input.map(visit);
    if (!record(input)) return input;
    let source = input;
    if (Array.isArray(input.lines) && 'profileNameSnapshot' in input) {
      source = presentQuote(input, user);
    } else if (!admin && 'billingUnit' in input && 'baseRate' in input) {
      // Las medidas requeridas siguen disponibles para solicitar servicios; sus tarifas no.
      source = pick(input, [
        'id',
        'name',
        'description',
        'billingUnit',
        'ruleMetric',
        'availableForRequest',
        'availableForField',
        'isActive',
        'sortOrder',
      ]);
    }
    return Object.fromEntries(
      Object.entries(source)
        .filter(
          ([key]) =>
            !(key === '_count' && source.type === 'DELIVERY' && record(source._count) && 'receipts' in source._count) &&
            key !== 'customerCharges' &&
            (key !== 'customerChargesSummary' || !('estimate' in source && Array.isArray(source.quotes)) ||
              ['admin', 'operator', 'dealer'].includes(user?.role?.name ?? '')) &&
            !credentialFields.has(key) && (admin || !internalFields.has(key)),
        )
        .map(([key, child]) => [key, visit(child)]),
    );
  };
  return visit(value);
}

@Injectable()
export class InstallationPricingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const user = context.switchToHttp().getRequest<{ user?: AuthUser }>().user;
    // Solo transforma la respuesta HTTP; los cálculos y las transacciones conservan sus datos.
    return next
      .handle()
      .pipe(map((value) => presentInstallationPricing(value, user)));
  }
}
