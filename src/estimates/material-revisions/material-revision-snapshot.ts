import { createHash } from 'crypto';
import type { MaterialRevision } from '@prisma/client';
import { pieceDesignContent } from '@/pieces/piece-design';
import { doorDesignContent } from '@/door-designs/piece-door-design';
import { BadRequestException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { CreatePieceDto } from '@/pieces/dto/create-piece.dto';
import type { CalculatedPieceCombined } from '@/estimates/calculation/estimate-piece-calculator.service';
import { buildPublicEstimateData } from '@/estimates/public-share/public-estimate-data';
import { scheduleAmounts } from '@/payment-plans/payment-schedule';
import { hasRetainedInstallationDeposit, sumAmounts } from '@/payment-plans/payment-plan';
import { decimalAmount, appliedPrincipal } from '@/payments/payment-accounting';
import { stripEnergySnapshotMetadata } from '@/energy-ratings/energy-rating-lookup';

export type MaterialRevisionItemSnapshot = {
  key: string;
  action: 'ADD' | 'UPDATE' | 'REMOVE';
  originalPieceId: number | null;
  input: CreatePieceDto;
  pricing: any;
  label: string;
  originalLabel: string | null;
  changeDescription: string[];
  original?: any;
  preserveOriginalPricing?: boolean;
};
export const revisionCustomerFields = {
  name: 'name', firstName: 'customerFirstName', lastName: 'customerLastName',
  email: 'customerEmail', phone: 'customerPhone', street: 'customerStreet',
  addressLine2: 'customerAddressLine2', city: 'customerCity', state: 'customerState', postalCode: 'customerPostalCode',
} as const;
export type MaterialRevisionCustomer = Record<keyof typeof revisionCustomerFields, string>;
export function revisionCustomer(estimate: any): MaterialRevisionCustomer {
  return Object.fromEntries(Object.entries(revisionCustomerFields).map(([key, field]) => [key, estimate[field] ?? ''])) as MaterialRevisionCustomer;
}
export function revisionCustomerData(customer?: MaterialRevisionCustomer): Record<string, string | null> {
  return customer ? Object.fromEntries(Object.entries(revisionCustomerFields).map(([key, field]) =>
    [field, customer[key as keyof MaterialRevisionCustomer] || (key === 'name' ? '' : null)])) : {};
}
export type MaterialRevisionProposal = {
  pieces: any[];
  totals: Record<string, any>;
  installation: any | null;
  paymentPlanSnapshot?: any;
  customer?: MaterialRevisionCustomer;
  originalCustomer?: MaterialRevisionCustomer;
};

export function revisionJson<T = any>(value: unknown): T {
  return JSON.parse(JSON.stringify(value));
}
function stable(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

// La versión identifica la revisión, pero sus piezas y su propuesta pueden cambiar en el mismo borrador.
export function materialRevisionReviewToken(revision: MaterialRevision, actorId: number): string {
  const { estimateId, id, version, status, reason, baseHash, items, proposal, originalSummary, revisedSummary, requiresSignature } = revision;
  return createHash('sha256').update(stable({
    actorId, estimateId, id, version, status, reason, baseHash, items, proposal, originalSummary, revisedSummary, requiresSignature,
  })).digest('hex');
}

// Los cobros y la bitácora no cambian la huella; sí los importes/especificaciones acordados.
export function materialRevisionBaseHash(estimate: any): string {
  const pieces = (estimate.pieces ?? []).map((piece: any) => {
    const { createdAt, updatedAt, factoryUnits, prod, bran, syst, conf, fColor, cryst, tin, coat, privacyOption, activeOption, preparationOption, sillOption, reinforcementOption, pieceMuntin, energyRatingId, energySnapshot, idDesign, idDesignColor, designSnapshot, frameColorBeforeDesignId, frameColorBeforeDesign, idDoorDesign, doorDesignSnapshot, ...content } = piece;
    // The remembered editing preference is not part of the agreed product.
    // Additive nullable columns must not invalidate revisions created before energy support.
    return { ...content, ...pieceDesignContent({ idDesign, idDesignColor, designSnapshot }), ...doorDesignContent(piece), ...(energyRatingId != null ? { energyRatingId } : {}), ...(energySnapshot != null ? { energySnapshot: stripEnergySnapshotMetadata(energySnapshot) } : {}), pieceMuntin: pieceMuntin ? { patternId: pieceMuntin.patternId, typeId: pieceMuntin.typeId, totalLites: pieceMuntin.totalLites, panels: pieceMuntin.panels.map((panel: any) => ({ panelIndex: panel.panelIndex, panelCode: panel.panelCode, horizontalLites: panel.horizontalLites, verticalLites: panel.verticalLites })) } : null };
  });
  const quote = estimate.installationJob?.quotes?.[0];
  const content = revisionJson({
    idUser: estimate.idUser,
    pieces,
    totals: Object.fromEntries(['units', 'rateT', 'priceT', 'customerPriceT', 'taxRate', 'customerTaxRate', 'totalPayable', 'customerTotalPayable', 'manualDiscount', 'ownerMarkupSnapshot', 'dealerModeSnapshot', 'dealerEarningsPlanSnapshot', 'paymentPlanSnapshot', 'dealerNetworkSnapshot', 'networkBillingPriceT', 'networkRootPriceT', 'networkSubdealerPriceT'].map(key => [key, estimate[key]])),
    customer: { ...Object.fromEntries(['name', 'customerFirstName', 'customerLastName', 'customerEmail', 'customerPhone', 'customerStreet', 'customerCity', 'customerState', 'customerPostalCode'].map(key => [key, estimate[key]])), ...(estimate.customerAddressLine2 ? { customerAddressLine2: estimate.customerAddressLine2 } : {}) },
    installation: estimate.installationJob ? {
      id: estimate.installationJob.id, canceled: estimate.installationJob.status === 'CANCELED',
      address: estimate.installationJob.installationAddress,
      quote: quote ? { id: quote.id, version: quote.version, status: quote.status, total: quote.total, updatedAt: quote.updatedAt } : null,
      measurements: (estimate.installationJob.measurements ?? []).map((m: any) => ({ id: m.id, updatedAt: m.updatedAt })),
      permit: estimate.installationJob.permit,
    } : null,
    customerCharges: estimate.customerCharges,
  });
  return createHash('sha256').update(stable(content)).digest('hex');
}

// Un cambio sin diferencia de tarifa conserva exactamente el precio histórico,
// aunque el catálogo se haya actualizado desde que se acordó la pieza.
export function preserveAgreedPiecePrices(original: any, before: CalculatedPieceCombined, after: CalculatedPieceCombined): CalculatedPieceCombined {
  const delta = (saved: Decimal.Value, previous: Decimal.Value, next: Decimal.Value) =>
    new Decimal(String(saved)).add(next).sub(previous).toDecimalPlaces(2);
  const agreed = (key: 'rate' | 'price' | 'customerPrice') => {
    const value = delta(original[key], before[key], after[key]);
    if (value.lt(0)) throw new BadRequestException('The revision would produce a negative unit price. Review the original pricing.');
    return value;
  };
  // Sin oferta, la diferencia entre el catálogo y el precio acordado no es un descuento.
  // Si la oferta sigue aplicando, conservamos la referencia histórica de cada nivel.
  const regular = (final: Decimal, savedRegular: Decimal.Value | null | undefined, savedPrice: Decimal.Value,
    previous: Decimal.Value, next: Decimal.Value) => {
    if (!after.promotionSnapshot) return final;
    const saved = savedRegular == null || Number(savedRegular) === 0 ? savedPrice : savedRegular;
    return Decimal.max(final, delta(saved, previous, next));
  };
  const rate = agreed('rate'), price = agreed('price'), customerPrice = agreed('customerPrice');
  let networkPricing = after.networkPricing;
  if (original.networkPricing && before.networkPricing && after.networkPricing) {
    const saved = original.networkPricing, previous = before.networkPricing, next = after.networkPricing;
    const prices = next.prices.map((value, i) => {
      const adjusted = delta(saved.prices[i], previous.prices[i], value);
      if (adjusted.lt(0)) throw new BadRequestException('The revision would produce a negative network price.');
      return adjusted.toFixed(2);
    });
    const regularPrices = prices.map((value, i) => regular(new Decimal(value), saved.regularPrices?.[i], saved.prices[i],
      previous.regularPrices[i], next.regularPrices[i]).toFixed(2));
    networkPricing = { ...next, prices, regularPrices };
  }

  return {
    ...after, networkPricing, rate, price, customerPrice,
    regularPrice: regular(price, original.regularPrice, original.price, before.regularPrice ?? before.price, after.regularPrice ?? after.price),
    regularCustomerPrice: regular(customerPrice, original.regularCustomerPrice, original.customerPrice,
      before.regularCustomerPrice ?? before.customerPrice, after.regularCustomerPrice ?? after.customerPrice),
    subtotal: price.mul(after.qty).toDecimalPlaces(2),
    customerSubtotal: customerPrice.mul(after.qty).toDecimalPlaces(2),
    netProfit: price.sub(rate).toDecimalPlaces(2),
    netProfitD: customerPrice.sub(price).mul(after.qty).toDecimalPlaces(2),
  };
}

export function revisionProjectSummary(estimate: any) {
  const amounts = scheduleAmounts(estimate);
  const payerTotal = sumAmounts(amounts);
  const customer = buildPublicEstimateData(estimate, null, estimate.pieces ?? [], 'total');
  const retainedDeposit = hasRetainedInstallationDeposit(estimate);
  const payments = (estimate.payments ?? []).filter((payment: any) =>
    !(retainedDeposit && payment.type === 'INSTALLATION_DEPOSIT') &&
    ['MATERIAL', 'INSTALLMENT', 'INSTALLATION_DEPOSIT', 'INSTALLATION', 'PERMIT'].includes(payment.type));
  const paid = payments.reduce((sum: Decimal, payment: any) => sum.add(appliedPrincipal(payment)), new Decimal(0));
  const credits = payments.reduce((sum: Decimal, payment: any) => sum.add(decimalAmount(payment.refundCreditAmount)), new Decimal(0));
  return {
    material: amounts.material,
    installation: amounts.installation,
    servicesAndFees: new Decimal(amounts.permit).add(amounts.city).toFixed(2),
    projectTotal: payerTotal.toFixed(2),
    customerProjectTotal: new Decimal(String(customer.publicProjectTotal)).toFixed(2),
    paid: paid.toFixed(2), approvedCredit: credits.toFixed(2),
    balance: Decimal.max(0, payerTotal.sub(paid).sub(credits)).toFixed(2),
    creditBalance: Decimal.max(0, paid.add(credits).sub(payerTotal)).toFixed(2),
    provisionalInstallation: Boolean(estimate.installationJob && estimate.installationJob.status !== 'CANCELED' && estimate.installationJob.quotes?.[0]?.status !== 'APPROVED'),
    customerTotalIncomplete: customer.publicProjectTotalIncomplete,
  };
}

// Únicamente el visor de contratos utiliza esta proyección. El estimado/orden
// vigente y sus PDFs normales no cambian mientras falte la aceptación/firma.
export function projectMaterialRevision(estimate: any, revision: any) {
  if (!revision?.proposal) return estimate;
  const proposal = revision.proposal as MaterialRevisionProposal;
  return {
    ...estimate, ...proposal.totals, ...revisionCustomerData(proposal.customer), pieces: proposal.pieces,
    ...(proposal.paymentPlanSnapshot ? { paymentPlanSnapshot: proposal.paymentPlanSnapshot } : {}),
    installationJob: proposal.installation && estimate.installationJob ? {
      ...estimate.installationJob,
      status: proposal.installation.status,
      quotes: [proposal.installation.quote],
    } : estimate.installationJob,
  };
}
