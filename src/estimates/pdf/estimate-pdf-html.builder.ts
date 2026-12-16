import { estimatePdfText, estimateReportStatus, type EstimatePdfText, type EstimatePdfLocale } from './estimate-pdf-language';
import { paymentRowDescription, paymentRowTitle, paymentScheduleNotice } from './estimate-pdf-payment-language';
import { matchingPieceDesignSnapshot, pieceFrameColorName } from '@/pieces/piece-frame-color';
import { pieceHasSolidGarageDesign } from '@/pieces/piece-design';
import { publicDoorDesignContent } from '@/door-designs/door-design-presentation';
import { networkSnapshot, networkMaterialProfit, billingEstimate } from '@/dealer-network/dealer-network';
import { materialPricingColumns, type MaterialPricingColumn } from '@/dealer-network/material-pricing';
import { calculateEstimateDiscount, estimateDiscountConfig } from '../discounts/estimate-discount';
import type { Branding } from '@prisma/client';
import { buildDealerEarningsReport } from '@/common/dealer-earnings';
import { buildNetworkProfitBreakdown, dealerParticipantProfits } from '@/common/network-profit-breakdown';
import { dealerCompanyMaterialProfit } from '@/common/material-profit-presentation';

import type { EstimateWithRelations, PdfView } from '../estimates.service';
import { isExternalDealerEstimate } from '../estimate-customer-charges.service';
import { buildExternalDealerPresentation } from '../reporting/estimate-report-issuer';
import {
  calculateMaterialFinancials,
  resolveMaterialSaleSubtotal,
} from '../../orders/order-material-financials';

type ReportKind =
  | 'client'
  | 'dealer-customer'
  | 'dealer-customer-total'
  | 'dealer'
  | 'admin';
type MaterialTotals = {
  manualNetDiscount?: number;
  discount?: number;
  subtotal: number;
  taxRate: number;
  taxAmount: number;
  total: number;
};
type PieceDiagramRenders = Readonly<Record<string, string>>;
type PieceReportDetails = {
  productName: string;
  systemLine: string;
  summaryLine: string;
  detailLines: string[];
};

const DEFAULT_BRANDING_COLOR = '#000000';

const normalizeBrandingColor = (value: unknown) => {
  const normalized = String(value ?? '')
    .trim()
    .toUpperCase();

  return /^#[0-9A-F]{6}$/.test(normalized)
    ? normalized
    : DEFAULT_BRANDING_COLOR;
};

const readableTextColor = (backgroundColor: unknown) => {
  const color = normalizeBrandingColor(backgroundColor);
  const channels = [
    Number.parseInt(color.slice(1, 3), 16),
    Number.parseInt(color.slice(3, 5), 16),
    Number.parseInt(color.slice(5, 7), 16),
  ];
  const [red, green, blue] = channels.map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.04045
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  const whiteContrast = 1.05 / (luminance + 0.05);
  const blackContrast = (luminance + 0.05) / 0.05;

  return whiteContrast >= blackContrast ? '#FFFFFF' : '#000000';
};

const estimateStatusBadgeClassName = (value: unknown) => {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();

  if (normalized === 'active') return 'status-active';
  if (normalized === 'ordered') return 'status-ordered';
  if (normalized === 'expired') return 'status-expired';
  return 'status-default';
};

const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');

const numberValue = (value: unknown) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

const formatSavedPieceAmount = (value: unknown) => {
  if (value == null || String(value).trim() === '') return '&mdash;';
  const amount = Number(value);
  return Number.isFinite(amount) ? formatMoney(amount) : '&mdash;';
};

const roundMoney = (value: number) =>
  Math.round((value + Number.EPSILON) * 100) / 100;

const formatMoney = (value: unknown) =>
  numberValue(value).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const estimatedMaterialProfitability = (
  estimate: EstimateWithRelations,
  ownerIsDealer: boolean,
) => {
  estimate = billingEstimate(estimate);
  const dealerMode = ownerIsDealer ? estimate.dealerModeSnapshot : null;
  const saleSubtotal = resolveMaterialSaleSubtotal({
    dealerMode,
    priceT: estimate.priceT,
    customerPriceT: estimate.customerPriceT,
  });
  const financials = calculateMaterialFinancials({
    saleSubtotal,
    factoryRate: estimate.rateT,
  });

  return {
    saleChannel: ownerIsDealer
      ? `${estimate.dealerModeSnapshot ?? 'EXTERNAL'} DEALER`
      : 'DIRECT CLIENT',
    saleSubtotal: saleSubtotal.toNumber(),
    estimatedProfit: financials.totalProfit.toNumber(),
  };
};

const formatDate = (value: unknown, locale: EstimatePdfLocale) => {
  if (!value) return '';
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return '';

  return date.toLocaleDateString(locale === 'es' ? 'es-US' : 'en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
};

const formatInchesFromEighthStep = (value: unknown) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return '?';

  const sign = parsed < 0 ? '-' : '';
  const absolute = Math.abs(parsed);
  let whole = Math.floor(absolute);
  let eighths = Math.round((absolute - whole) * 8);

  if (eighths >= 8) {
    whole += 1;
    eighths = 0;
  }
  if (eighths === 0) return `${sign}${whole}`;

  const greatestCommonDivisor = (a: number, b: number): number =>
    b ? greatestCommonDivisor(b, a % b) : a;
  const divisor = greatestCommonDivisor(eighths, 8);
  const numerator = eighths / divisor;
  const denominator = 8 / divisor;

  return whole > 0
    ? `${sign}${whole} ${numerator}/${denominator}`
    : `${sign}${numerator}/${denominator}`;
};

const formatPsf = (value: unknown) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return '';
  return `${parsed >= 0 ? '+' : ''}${parsed.toFixed(1)}`;
};

const optionName = (value: unknown) => {
  if (!value || typeof value !== 'object') return null;
  const option = value as Record<string, unknown>;
  const candidate = option.name ?? option.label;

  return typeof candidate === 'string' && candidate.trim()
    ? candidate.trim()
    : null;
};

const buildGridLine = (piece: any, t: EstimatePdfText) => {
  const muntin = piece.pieceMuntin ?? piece.muntin ?? null;
  if (!muntin) return `${t('Grid')}: ${t('None')}`;

  const patternName = [
    muntin.pattern?.name,
    muntin.patternName,
    muntin.name,
    piece.muntinPattern?.name,
    piece.pattern?.name,
  ].find((value) => typeof value === 'string' && value.trim());
  const panels = Array.isArray(muntin.panels) ? muntin.panels : [];

  if (!patternName) return `${t('Grid')}: ${t('Yes')}`;
  const typeName = optionName(muntin.type);
  const patternDescription = typeName ? `${patternName} · ${typeName}` : patternName;
  if (panels.length === 0) return `${t('Grid')}: ${patternDescription}`;

  const panelDetails = panels
    .map((panel: any) => {
      const label =
        String(panel?.panelLabel ?? '').trim() ||
        String(panel?.panelCode ?? '').trim() ||
        `Panel ${panel?.panelIndex ?? ''}`.trim();
      const horizontalLites = numberValue(panel?.horizontalLites ?? 1);
      const verticalLites = numberValue(panel?.verticalLites ?? 1);

      return `${label} ${horizontalLites}x${verticalLites}`;
    })
    .join(' | ');

  return `${t('Grid')}: ${patternDescription} - ${panelDetails}`;
};

const optionalDimension = (value: unknown) =>
  value == null || value === '' ? null : formatInchesFromEighthStep(value);

const buildSizeLabel = (piece: any, t: EstimatePdfText) => {
  const width = optionalDimension(piece.width);
  const height = optionalDimension(piece.height);

  if (width && height) return `${width} x ${height} ${t('in')}`;
  if (width) return `${width} ${t('in')}`;
  if (height) return `${height} ${t('in')}`;
  return t('Not specified');
};

const buildSpecialDimensionLines = (piece: any, t: EstimatePdfText) => {
  const lines: string[] = [];
  const dimensionParts: string[] = [];
  const heightLeft = optionalDimension(piece.heightLeft);
  const heightRight = optionalDimension(piece.heightRight);
  const legHeight = optionalDimension(piece.legHeight);
  const sashHeight = optionalDimension(piece.sashHeight);
  const windowHeight = optionalDimension(piece.windowHeight);

  if (heightLeft) dimensionParts.push(`${t('HL')}: ${heightLeft} ${t('in')}`);
  if (heightRight) dimensionParts.push(`${t('HR')}: ${heightRight} ${t('in')}`);
  if (legHeight) dimensionParts.push(`${t('Leg')}: ${legHeight} ${t('in')}`);
  if (sashHeight) dimensionParts.push(`${t('Sash')}: ${sashHeight} ${t('in')}`);
  if (windowHeight) dimensionParts.push(`${t('Window')}: ${windowHeight} ${t('in')}`);
  if (dimensionParts.length > 0) lines.push(dimensionParts.join(' | '));

  const doorWidth = optionalDimension(piece.doorWidth);
  const doorHeight = optionalDimension(piece.doorHeight);
  if (doorWidth || doorHeight) {
    lines.push(
      `${t('Door')}: ${doorWidth ?? '?'}${doorHeight ? ` x ${doorHeight}` : ''} ${t('in')}`,
    );
  }

  const sideliteParts: string[] = [];
  const leftSideliteWidth = optionalDimension(piece.leftSideliteWidth);
  const rightSideliteWidth = optionalDimension(piece.rightSideliteWidth);
  if (leftSideliteWidth) {
    sideliteParts.push(`${t('Left Sidelite')}: ${leftSideliteWidth} ${t('in')}`);
  }
  if (rightSideliteWidth) {
    sideliteParts.push(`${t('Right Sidelite')}: ${rightSideliteWidth} ${t('in')}`);
  }
  if (sideliteParts.length > 0) lines.push(sideliteParts.join(' | '));

  const panelParts: string[] = [];
  if (piece.leftPanels != null) {
    panelParts.push(`${t('Left Panels')}: ${piece.leftPanels}`);
  }
  if (piece.rightPanels != null) {
    panelParts.push(`${t('Right Panels')}: ${piece.rightPanels}`);
  }
  if (piece.panelCount != null) panelParts.push(`${t('Panels')}: ${piece.panelCount}`);
  if (panelParts.length > 0) lines.push(panelParts.join(' | '));

  if (
    Array.isArray(piece.horizontalHeights) &&
    piece.horizontalHeights.length > 0
  ) {
    lines.push(
      `${t('Horizontal Heights')}: ${piece.horizontalHeights
        .map((value: unknown) => `${formatInchesFromEighthStep(value)} ${t('in')}`)
        .join(' | ')}`,
    );
  }

  return lines;
};

const buildPieceReportDetails = (piece: any, t: EstimatePdfText): PieceReportDetails => {
  const hasSolidDesign = pieceHasSolidGarageDesign(piece);
  const active =
    optionName(piece.activeOption) ??
    optionName(piece.actOpt) ??
    optionName(piece.active);
  const preparation =
    optionName(piece.preparationOption) ??
    optionName(piece.prepOpt) ??
    optionName(piece.preparation);
  const sill = optionName(piece.sillOption) ?? optionName(piece.sill);
  const reinforcement =
    optionName(piece.reinforcementOption) ?? optionName(piece.reinforcement);
  const summaryParts = [
    piece.conf?.conf ? `${t('Config')}: ${piece.conf.conf}` : null,
    `${t('Size')}: ${buildSizeLabel(piece, t)}`,
    active ? `${t('Active')}: ${active}` : null,
  ].filter((value): value is string => Boolean(value));
  const glass = [piece.cryst?.glass, piece.tin?.color, piece.coat?.name]
    .filter(
      (value) =>
        typeof value === 'string' &&
        Boolean(value.trim()) &&
        value.trim().toLowerCase() !== 'none',
    )
    .join(' + ');
  const detailLines = [
    `${t('Frame Color')}: ${pieceFrameColorName(piece) ?? t('Not specified')}`,
  ];
  const design = matchingPieceDesignSnapshot(piece);
  const frenchDesign = publicDoorDesignContent(piece).doorDesignSnapshot;
  if (frenchDesign) detailLines.push(`${t('Door Design')}: ${frenchDesign.code}`);
  if (design) {
    detailLines.push(`${t('Design')}: ${design.design.name}`);
    detailLines.push(`${t('Design Color')}: ${design.color.name}`);
  }

  if (!hasSolidDesign && glass) detailLines.push(`${t('Glass')}: ${glass}`);
  if (preparation) detailLines.push(`${t('Preparation')}: ${preparation}`);
  if (sill) detailLines.push(`${t('Sill')}: ${sill}`);
  if (reinforcement) detailLines.push(`${t('Reinforcement')}: ${reinforcement}`);
  detailLines.push(...buildSpecialDimensionLines(piece, t));

  const optionParts = [
    `${t('Screen')}: ${piece.screen ? t('Yes') : 'No'}`,
    buildGridLine(piece, t),
  ];
  if (!hasSolidDesign) {
    const privacyName = piece.privacyOption?.name;
    optionParts.push(privacyName == null ? t('Privacy: None') : `${t('Privacy')}: ${privacyName}`);
  }
  if (piece.highBottom) optionParts.push(`${t('High Bottom')}: ${t('Yes')}`);
  detailLines.push(optionParts.join(' | '));

  if (piece.dpPosPsf != null && piece.dpNegPsf != null) {
    detailLines.push(
      `PSF: ${formatPsf(piece.dpPosPsf)} / ${formatPsf(piece.dpNegPsf)}`,
    );
  }

  const energy = piece.energySnapshot;
  if (!hasSolidDesign && piece.prod?.kind !== 'LINEAR_MATERIAL' && energy?.status !== 'NOT_APPLICABLE') {
    const values = [energy?.uFactor, energy?.shgc, energy?.vlt].map((value) => {
      if (value == null || value === '') return null;
      const number = Number(value);
      return Number.isFinite(number) && number >= 0 ? number.toFixed(3) : null;
    });
    detailLines.push(energy?.status === 'AVAILABLE' && values.every((value) => value !== null)
      ? `NFRC: ${t('U-factor')}: ${values[0]} | SHGC: ${values[1]} | VLT: ${values[2]}`
      : t('Energy performance: Data unavailable'));
  }

  return {
    productName: String(piece.prod?.name ?? '').trim() || t('Product'),
    systemLine: [piece.bran?.name, piece.syst?.name]
      .filter(Boolean)
      .join(' - '),
    summaryLine: summaryParts.join(' | '),
    detailLines,
  };
};

const reportKindFor = (view: PdfView): ReportKind => {
  if (view === 'dealer_public') return 'dealer-customer';
  if (view === 'dealer_public_total') return 'dealer-customer-total';
  if (view === 'dealer_internal') return 'dealer';
  return view;
};

const reportLabelFor = (kind: ReportKind, t: EstimatePdfText) => {
  if (kind === 'admin') return t('Admin Report');
  if (kind === 'dealer') return t('Dealer Report');
  return t('Customer Report');
};

const originalPrice = (amount: number) =>
  `<s class="price-original">${formatMoney(amount)}</s>`;

const promotionPrice = (amount: number, originalAmount?: number) => {
  if (
    originalAmount == null ||
    !Number.isFinite(originalAmount) ||
    roundMoney(originalAmount) <= roundMoney(amount)
  ) {
    return formatMoney(amount);
  }

  return `<span class="promotion-price">${originalPrice(originalAmount)}<span class="promotion-current">${formatMoney(amount)}</span></span>`;
};

const originalMaterialSubtotal = (totals: MaterialTotals) =>
  Number(totals.discount) > 0
    ? originalPrice(totals.subtotal + totals.discount!)
    : formatMoney(totals.subtotal);

const materialSubtotal = (totals: MaterialTotals) =>
  Number(totals.manualNetDiscount) > 0
    ? originalPrice(totals.subtotal)
    : Number(totals.discount) > 0
      ? `<span class="promotion-current">${formatMoney(totals.subtotal)}</span>`
      : formatMoney(totals.subtotal);

const summaryRow = (
  label: string,
  value: string,
  options: { strong?: boolean; extraClass?: string } = {},
) => `
  <div class="summary-row${options.strong ? ' strong' : ''}${
    options.extraClass ? ` ${options.extraClass}` : ''
  }">
    <span>${escapeHtml(label)}</span>
    <span>${value}</span>
  </div>
`;

const materialLevelLabels = { DEALER: 'Dealer', SUBDEALER: 'Subdealer', DISTRIBUTOR: 'Distributor', CUSTOMER: 'Customer' } as const;

function participantMaterialSummary(columns: MaterialPricingColumn[], showYourCost: boolean, t: EstimatePdfText) {
  const money = (value?: string | null) => value == null ? t('Not recorded') : formatMoney(value);
  const headers = columns.map(column => {
    const personal = showYourCost && column.isYourCost;
    const label = personal ? t('Your Cost') : t(materialLevelLabels[column.level]);
    const name = !personal && column.name ? `<small style="text-transform:none;overflow-wrap:anywhere">${escapeHtml(column.name)}</small>` : '';
    return `<th scope="col" class="right">${label}${name}</th>`;
  }).join('');
  const row = (label: string, cell: (column: MaterialPricingColumn) => string, className = '') =>
    `<tr${className ? ` class="${className}"` : ''}><td>${label}</td>${columns.map(column => `<td class="right">${cell(column)}</td>`).join('')}</tr>`;
  const rows: string[] = [];
  if (columns.some(column => Number(column.promotionDiscount) > 0)) {
    rows.push(row(t('Before promotion'), column => column.beforePromotion != null
      ? originalPrice(Number(column.beforePromotion)) : money(column.beforeDiscount ?? column.subtotal)));
    rows.push(row(t('Promotion discount'), column => column.promotionDiscount == null
      ? '&mdash;' : '-' + money(column.promotionDiscount), 'promotion-discount'));
  }
  if (columns.some(column => Number(column.discount) > 0)) {
    rows.push(row(t('Before additional discount'), column => column.beforeDiscount != null
      ? originalPrice(Number(column.beforeDiscount)) : money(column.subtotal)));
    rows.push(row(t('Additional discount'), column => column.discount == null ? '&mdash;' : '-' + money(column.discount)));
  }
  rows.push(row(t('Material subtotal'), column => money(column.subtotal)));
  rows.push(row(t('Sales Tax'), column => money(column.taxAmount) +
    (column.taxRate == null ? '' : `<small>${(Number(column.taxRate) * 100).toFixed(2)}%</small>`)));
  rows.push(row(t('Material total'), column => money(column.total), 'table-total'));
  return `<div class="card keep-together"><table class="comparison-table" aria-label="${t('Material pricing')}">
    <thead><tr><th scope="col">${t('Material pricing')}</th>${headers}</tr></thead>
    <tbody>${rows.join('')}</tbody></table></div>`;
}

export class EstimatePdfHtmlBuilder {
  static buildFooterTemplate(
    estimate: EstimateWithRelations,
    view: PdfView = 'client',
    showExternalDealerPresentation = false,
    locale: EstimatePdfLocale = 'en',
  ): string {
    const t = estimatePdfText(locale);
    const issuer = showExternalDealerPresentation
      ? estimate.externalDealerPresentation !== undefined
        ? estimate.externalDealerPresentation
        : buildExternalDealerPresentation(estimate, estimate.branding)
      : null;
    const issuerNotice = issuer
      ? locale === 'es'
        ? `Cotización emitida por ${escapeHtml(issuer.name)}, distribuidor independiente.`
        : `This estimate is issued by ${escapeHtml(issuer.name)}, an independent distributor.`
      : '';
    const footerText = escapeHtml(this.buildFooterText(estimate, view, locale));
    return `
          <div style="box-sizing:border-box;width:100%;padding:0 14mm;color:#64748b;font-family:Arial,Helvetica,sans-serif;font-size:8px;text-align:center;">
            ${issuer ? `<div style="padding-bottom:6px;overflow-wrap:anywhere;">${issuerNotice}</div>` : ''}
            <div style="border-top:1px solid #dbe3ee;padding-top:6px;">${issuer ? `<div style="margin-bottom:6px;">${t('Generated with Authentic Evolution')} | <a href="http://www.authenticevolutionco.com" style="color:#64748b;text-decoration:none;">www.authenticevolutionco.com</a></div>` : ''}${footerText}</div>
            <div style="margin-top:3px;">${t('Estimate')} #${escapeHtml(estimate.number)} - ${t('Page')} <span class="pageNumber"></span> ${t('of')} <span class="totalPages"></span></div>
          </div>`;
  }

  static buildFooterText(
    estimate: EstimateWithRelations,
    view: PdfView = 'client',
    locale: EstimatePdfLocale = 'en',
  ): string {
    const t = estimatePdfText(locale);
    const hideDealerPromotions =
      (view === 'dealer_public' || view === 'dealer_public_total') &&
      isExternalDealerEstimate(estimate);
    const manualLocked = estimateDiscountConfig(estimate.manualDiscount)?.lockedAt;
    const expirationText = estimate.promotionLockedAt || manualLocked
      ? hideDealerPromotions || !estimate.promotionLockedAt
        ? t('The agreed terms are preserved after payment.')
        : t('The agreed promotion is preserved after payment.')
      : estimate.expiresAt
        ? `${t('This estimate is valid through')} ${estimate.promotionExpiresAt ? new Date(estimate.expiresAt).toLocaleString(locale === 'es' ? 'es-US' : 'en-US') : formatDate(estimate.expiresAt, locale)}.`
        : t('This estimate is valid for 30 days.');

    return `${expirationText} ${t('Thank you for your business.')}`;
  }

  static build(
    estimate: EstimateWithRelations,
    view: PdfView,
    diagramRenders: PieceDiagramRenders = {},
    viewerId?: number,
    viewerRole?: string,
    showExternalDealerPresentation = false,
    locale: EstimatePdfLocale = 'en',
    viewerParentDealerId?: number | null,
    showYourCost = viewerRole === 'dealer',
  ): string {
    const t = estimatePdfText(locale);
    const reportKind = reportKindFor(view);
    const ownerIsDealer =
      String(estimate.user?.role?.name ?? '')
        .trim()
        .toLowerCase() === 'dealer';
    const projectTotalOnly = reportKind === 'dealer-customer-total';
    const customerFacing = reportKind === 'dealer-customer' || projectTotalOnly;
    const hideDealerPromotions =
      customerFacing && isExternalDealerEstimate(estimate);
    const comparisonView =
      reportKind === 'dealer' || (reportKind === 'admin' && ownerIsDealer);
    const internalReport = reportKind === 'dealer' || reportKind === 'admin';
    const showMarkup = internalReport && ownerIsDealer;
    const earningsReport = internalReport ? buildDealerEarningsReport(estimate) : null;
    const network = networkSnapshot(estimate);
    const adminParticipantReport = reportKind === 'admin' && viewerRole === 'admin';
    const privateDealerReport = view === 'dealer_internal' && viewerRole === 'dealer';
    const pricingColumns = comparisonView && viewerId != null && (adminParticipantReport || privateDealerReport)
      ? materialPricingColumns(estimate, {
          id: viewerId, role: { name: adminParticipantReport ? 'admin' : 'dealer' }, parentDealerId: viewerParentDealerId,
        }) : undefined;
    // Match View Details: saved downstream prices are visible only when the
    // dealer's existing material pricing projection includes the customer.
    const showDealerCustomerPricing = view === 'dealer_internal' && ownerIsDealer && (
      viewerRole === 'admin' || viewerRole === 'operator' ||
      (privateDealerReport && (!network || pricingColumns?.some(column => column.level === 'CUSTOMER') === true))
    );
    const dealerNetworkReport = privateDealerReport && Boolean(network);
    const viewerInSnapshot = network?.nodes.some(node => node.id === viewerId);
    // An assisting dealer added after the sale has no purchase price in its saved chain.
    const savedOwner = network?.nodes.at(-1);
    const fallbackOwner = dealerNetworkReport && !viewerInSnapshot ? savedOwner : undefined;
    const breakdown = adminParticipantReport || (dealerNetworkReport && viewerInSnapshot)
      ? estimate.networkProfitBreakdown ?? buildNetworkProfitBreakdown(estimate) : null;
    const privateMembers = dealerNetworkReport && viewerInSnapshot
      ? dealerParticipantProfits(breakdown, network, viewerId, viewerParentDealerId) : undefined;
    const ownProfit = privateMembers?.length === 1 && privateMembers[0].userId === viewerId ? privateMembers[0] : undefined;
    const participantRows = adminParticipantReport ? breakdown?.members
      : privateMembers?.length && !ownProfit ? privateMembers : undefined;
    const companyRow = adminParticipantReport ? breakdown?.company : undefined;
    const dealerCompanyProfit = privateDealerReport && viewerId != null
      ? dealerCompanyMaterialProfit(estimate, viewerId, viewerParentDealerId) : undefined;
    const canViewNetworkBilling = !network || reportKind === 'admin' || network.billingAccountId === viewerId ||
      network.nodes.some(node => node.id === viewerId && node.mode === 'INTERNAL');
    const dealerEarnings = network && reportKind !== 'admin'
      ? viewerId === network.nodes[0].id ? earningsReport?.dealerEarnings
        : viewerId === network.nodes[1].id ? earningsReport?.subdealerEarnings : null
      : earningsReport?.dealerEarnings;
    const materialProfits = earningsReport?.materialProfits;
    const internalDealer = ownerIsDealer && estimate.dealerModeSnapshot === 'INTERNAL';
    const branding = (estimate.branding ?? null) as Branding | null;
    const issuer = showExternalDealerPresentation
      ? estimate.externalDealerPresentation !== undefined
        ? estimate.externalDealerPresentation
        : buildExternalDealerPresentation(estimate, branding)
      : null;
    const brandingName = issuer ? issuer.name : branding?.name?.trim() || '';
    const brandingPhone = issuer ? issuer.phone : branding?.phone;
    const brandingEmail = issuer ? issuer.email : branding?.email;
    const brandingColor = normalizeBrandingColor(branding?.brandingColor);
    const brandingContrastColor = readableTextColor(brandingColor);
    const brandingLocality = [branding?.city, branding?.state]
      .filter(Boolean)
      .join(', ');
    const brandingCityLine = [brandingLocality, branding?.postalCode]
      .filter(Boolean)
      .join(' ');
    const brandingAddress = issuer ? '' : [branding?.street, branding?.addressLine2, brandingCityLine]
      .filter(Boolean)
      .join(', ');
    const logo = branding?.logoUrl
      ? `<img class="brand-logo" src="${escapeHtml(branding.logoUrl)}" alt="Logo" />`
      : '';

    const customerName = [estimate.customerFirstName, estimate.customerLastName]
      .filter(Boolean)
      .join(' ')
      .trim();
    const accountName = [estimate.user?.firstName, estimate.user?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim();
    const preparedFor =
      customerName ||
      (ownerIsDealer ? estimate.name : accountName || estimate.name);
    const projectName =
      estimate.name?.trim() && estimate.name.trim() !== preparedFor
        ? estimate.name.trim()
        : '';
    const contactEmail = ownerIsDealer
      ? estimate.customerEmail
      : estimate.customerEmail || estimate.user?.email;
    const contactPhone = ownerIsDealer
      ? estimate.customerPhone
      : estimate.customerPhone || estimate.user?.phone;
    const contactAddress = [
      estimate.customerStreet || (ownerIsDealer ? null : estimate.user?.street),
      estimate.customerStreet ? estimate.customerAddressLine2 : (ownerIsDealer ? null : estimate.user?.addressLine2),
      estimate.customerCity || (ownerIsDealer ? null : estimate.user?.city),
      estimate.customerState || (ownerIsDealer ? null : estimate.user?.state),
      estimate.customerPostalCode ||
        (ownerIsDealer ? null : estimate.user?.postalCode),
    ]
      .filter(Boolean)
      .join(', ');

    const internalMaterial: MaterialTotals = {
      discount: numberValue(estimate.discountAmount),
      subtotal: numberValue(estimate.priceT),
      taxRate: numberValue(estimate.taxRate),
      taxAmount: numberValue(estimate.taxAmount),
      total: numberValue(estimate.totalPayable),
    };
    const customerMaterial: MaterialTotals = {
      discount: hideDealerPromotions
        ? 0
        : numberValue(estimate.customerDiscountAmount),
      subtotal: numberValue(estimate.customerPriceT),
      taxRate: numberValue(estimate.customerTaxRate),
      taxAmount: numberValue(estimate.customerTaxAmount),
      total: numberValue(estimate.customerTotalPayable),
    };
    const manualDiscount = hideDealerPromotions || !canViewNetworkBilling ? null : estimate.manualDiscountSummary ?? calculateEstimateDiscount(estimate);
    const manualMaterial = manualDiscount?.payer === 'CUSTOMER' ? customerMaterial : internalMaterial;
    if (manualDiscount) {
      manualMaterial.taxAmount = Number(manualDiscount.material.tax);
      manualMaterial.total = Number(manualDiscount.material.total);
      manualMaterial.manualNetDiscount = Number(manualDiscount.material.netDiscount);
    }
    const serviceDiscount = Number(manualDiscount?.installation.discount ?? 0) + Number(manualDiscount?.permit.discount ?? 0) + Number(manualDiscount?.city.discount ?? 0);
    const selectedMaterial = customerFacing
      ? customerMaterial
      : internalMaterial;
    const installationSummary = estimate.installationSummary ?? null;
    const hasCustomerChargeAdjustments = estimate.customerChargesSummary?.lines.some(
      line => line.origin === 'DEALER' || line.customerAmount !== line.systemAmount,
    );
    const customerCharges = ownerIsDealer && (isExternalDealerEstimate(estimate) || hasCustomerChargeAdjustments)
      ? (estimate.customerChargesSummary ?? null)
      : null;
    const customerVisibleServiceLines =
      customerCharges?.lines.filter((line) => line.usedInCustomerQuote) ??
      [];
    const installationTotal = numberValue(
      installationSummary?.installationTotal,
    );
    const permitFee = installationSummary?.permitIncluded
      ? numberValue(installationSummary.permitFee)
      : 0;
    const cityFee = numberValue(installationSummary?.cityFee);
    const sharedCharges = roundMoney(installationTotal + permitFee + cityFee);
    const customerServiceCharges = (customerCharges
      ? numberValue(customerCharges.customerTotal)
      : sharedCharges) - (manualDiscount?.payer === "CUSTOMER" ? serviceDiscount : 0);
    const internalCharges = sharedCharges - (manualDiscount?.payer === "ACCOUNT_OWNER" ? serviceDiscount : 0);
    const dealerMaterialProfit = Number(networkMaterialProfit(estimate, viewerId, manualDiscount?.material.netDiscount ?? 0) ?? roundMoney(
      customerMaterial.subtotal - (customerMaterial.manualNetDiscount ?? 0) -
        (internalMaterial.subtotal - (internalMaterial.manualNetDiscount ?? 0)),
    ));
    const dealerServiceProfit = network && viewerId !== estimate.idUser && reportKind !== 'admin' ? 0 : roundMoney(customerServiceCharges - internalCharges);
    const dealerProjectProfit = roundMoney(dealerMaterialProfit + dealerServiceProfit);
    // The accepted delivery price is a separate future charge, outside materials and earnings.
    const fulfillment = estimate.order ? null : estimate.fulfillmentSummary;
    const hasInstallation = Boolean(installationSummary ||
      (estimate.installationJob && estimate.installationJob.status !== 'CANCELED'));
    const deliveryTotal = fulfillment?.choice === 'DELIVERY' && !hasInstallation
      ? Math.max(0, roundMoney(numberValue(fulfillment.deliveryTotal)))
      : 0;
    const includesDelivery = deliveryTotal > 0;
    const internalProjectTotal = roundMoney(
      internalMaterial.total + internalCharges + deliveryTotal,
    );
    const customerProjectTotal = roundMoney(
      customerMaterial.total + customerServiceCharges + deliveryTotal,
    );
    const selectedProjectTotal = customerFacing ? customerProjectTotal : internalProjectTotal;
    const cityFeePending = Boolean(
      installationSummary?.permitIncluded &&
        installationSummary.cityFee == null,
    );
    const installationAmountPending = Boolean(
      installationSummary && installationSummary.installationTotal == null,
    );
    const preliminaryInstallation = Boolean(
      installationSummary &&
        (installationSummary.quoteStatus !== 'APPROVED' ||
          installationSummary.status === 'DEPOSIT_PAYMENT_PENDING'),
    );
    const incompleteTotal = customerCharges
      ? customerFacing
        ? customerCharges.customerTotalIncomplete
        : customerCharges.systemTotalIncomplete ||
          customerCharges.customerTotalIncomplete
      : cityFeePending || installationAmountPending;

    const pieceBreakdown = new Map<string, number>();
    const totalPieces = estimate.pieces.reduce((total, piece) => {
      const productName = String(piece.prod?.name ?? '').trim() || t('Product');
      const qty = numberValue(piece.qty);
      pieceBreakdown.set(productName, (pieceBreakdown.get(productName) ?? 0) + qty);
      return total + qty;
    }, 0);
    const piecesBreakdownHtml = `
      <div class="pieces-breakdown keep-together">
        <div class="pieces-breakdown-header">
          <h3>${t('Pieces Breakdown')}</h3>
          <div class="pieces-breakdown-qty"><span>${t('Qty')}</span><strong>${totalPieces}</strong></div>
        </div>
        <div class="pieces-breakdown-items">${pieceBreakdown.size
          ? Array.from(pieceBreakdown, ([name, qty]) => `${escapeHtml(name)}: ${qty}`).join(' | ')
          : `<span class="pieces-breakdown-empty">${t('No calculated pieces yet.')}</span>`}</div>
      </div>`;

    const productCards = estimate.pieces.length
      ? estimate.pieces
          .map((piece: any, index: number) => {
            const displayMark =
              String(piece.mark ?? '').trim() || `#${index + 1}`;
            const unitPrice = customerFacing
              ? numberValue(piece.customerPrice)
              : numberValue(piece.price);
            const customerSubtotal =
              piece.customerSubtotal == null
                ? unitPrice * numberValue(piece.qty)
                : numberValue(piece.customerSubtotal);
            const subtotal = customerFacing
              ? customerSubtotal
              : numberValue(piece.subtotal);
            const originalUnitPrice = !hideDealerPromotions && piece.promotionSnapshot
              ? customerFacing
                ? piece.regularCustomerPrice == null
                  ? undefined
                  : Number(piece.regularCustomerPrice)
                : piece.regularPrice == null
                  ? undefined
                  : Number(piece.regularPrice)
              : undefined;
            const originalSubtotal =
              originalUnitPrice == null
                ? undefined
                : originalUnitPrice * numberValue(piece.qty);
            const details = buildPieceReportDetails(piece, t);
            const detailLines = details.detailLines
              .map(
                (line) => `<div class="piece-detail">${line.startsWith('NFRC: ')
                  ? `<strong>NFRC:</strong> ${escapeHtml(line.slice('NFRC: '.length))}`
                  : escapeHtml(line)}</div>`,
              )
              .join('');
            const diagramSrc =
              piece.id == null ? null : diagramRenders[String(piece.id)];
            const diagram = diagramSrc
              ? `<img src="${escapeHtml(diagramSrc)}" alt="${t('Diagram for')} ${escapeHtml(displayMark)}" />`
              : `<div class="diagram-placeholder">${t('Diagram unavailable')}</div>`;
            const dealerMarkup = piece.dealerMarkup == null ? null : Number(piece.dealerMarkup);
            const markupHtml = showMarkup
              ? `<div class="price-block markup-block">
                  <div class="price-label">${t('Markup')}</div>
                  <div class="price-value">${dealerMarkup !== null && Number.isFinite(dealerMarkup)
                    ? `${(dealerMarkup * 100).toFixed(2)}%`
                    : '—'}</div>
                </div>`
              : '';
            const multipleUnits = numberValue(piece.qty) > 1;
            const dealerCustomerPricing = showDealerCustomerPricing ? `
                <div class="price-block">
                  <div class="price-label">${t('Dealer unit cost')}</div>
                  <div class="price-value">${promotionPrice(unitPrice, originalUnitPrice)}</div>
                </div>
                ${markupHtml}
                ${multipleUnits ? `<div class="price-block">
                  <div class="price-label">${t('Customer unit price')}</div>
                  <div class="price-value">${formatSavedPieceAmount(piece.customerPrice)}</div>
                </div>` : ''}
                <div class="price-block subtotal-block price-success customer-price-highlight">
                  <div class="price-label">${t('Customer subtotal')}</div>
                  <div class="price-value price-strong">${formatSavedPieceAmount(piece.customerSubtotal)}</div>
                </div>` : '';
            const pricing = projectTotalOnly
              ? ''
              : dealerCustomerPricing || `
                <div class="price-block">
                  <div class="price-label">${t('Unit Price')}</div>
                  <div class="price-value">${promotionPrice(unitPrice, originalUnitPrice)}</div>
                </div>
                ${markupHtml}
                <div class="price-block subtotal-block price-success">
                  <div class="price-label">Subtotal</div>
                  <div class="price-value price-strong">${promotionPrice(subtotal, originalSubtotal)}</div>
                </div>`;

            return `
              <article class="product-card">
                <div class="diagram-column"><div class="mark-badge">${escapeHtml(displayMark)}</div><div class="diagram-frame">${diagram}</div></div>
                <div class="piece-description">
                  <div class="piece-name">${escapeHtml(details.productName)}</div>
                  ${details.systemLine ? `<div class="piece-system">${escapeHtml(details.systemLine)}</div>` : ''}
                  <div class="piece-summary">${escapeHtml(details.summaryLine)}</div>
                  ${detailLines}
                </div>
                <div class="piece-pricing${showDealerCustomerPricing ? ' dealer-customer-pricing' : ''}">
                  <div class="price-block">
                    <div class="price-label">${t('Qty')}</div>
                    <div class="price-value">${escapeHtml(piece.qty)}</div>
                  </div>
                  ${pricing}
                </div>
              </article>`;
          })
          .join('')
      : `<div class="empty">${t('No products included.')}</div>`;

    const materialSummary = pricingColumns?.length
      ? participantMaterialSummary(pricingColumns, showYourCost, t)
      : comparisonView
      ? `
        <div class="card keep-together">
          <table class="comparison-table">
            <thead><tr>
              <th>${t('Material pricing')}</th>
              <th class="right">${fallbackOwner
                ? t(materialLevelLabels[fallbackOwner.level]) + `<small style="text-transform:none">${escapeHtml(fallbackOwner.username)}</small>`
                : reportKind === 'admin' ? t('Dealer Price') : t('Your Cost')}</th>
              <th class="right">${t('Customer Price')}</th>
            </tr></thead>
            <tbody>
              ${internalMaterial.discount || customerMaterial.discount ? `<tr><td>${t('Before promotion')}</td><td class="right">${originalMaterialSubtotal(internalMaterial)}</td><td class="right">${originalMaterialSubtotal(customerMaterial)}</td></tr><tr class="promotion-discount"><td>${t('Promotion discount')}</td><td class="right">−${formatMoney(internalMaterial.discount ?? 0)}</td><td class="right">−${formatMoney(customerMaterial.discount ?? 0)}</td></tr>` : ''}
              <tr><td>${t('Material subtotal')}</td><td class="right">${materialSubtotal(internalMaterial)}</td><td class="right">${materialSubtotal(customerMaterial)}</td></tr>
              ${internalMaterial.manualNetDiscount || customerMaterial.manualNetDiscount ? `<tr><td>${t('Additional discount')}</td><td class="right">−${formatMoney(internalMaterial.manualNetDiscount ?? 0)}</td><td class="right">−${formatMoney(customerMaterial.manualNetDiscount ?? 0)}</td></tr><tr><td>${t('Subtotal after discount')}</td><td class="right"><span class="promotion-current">${formatMoney(internalMaterial.subtotal - (internalMaterial.manualNetDiscount ?? 0))}</span></td><td class="right"><span class="promotion-current">${formatMoney(customerMaterial.subtotal - (customerMaterial.manualNetDiscount ?? 0))}</span></td></tr>` : ''}
              <tr><td>${t('Sales Tax')}</td><td class="right">${formatMoney(internalMaterial.taxAmount)}<small>${(internalMaterial.taxRate * 100).toFixed(2)}%</small></td><td class="right">${formatMoney(customerMaterial.taxAmount)}<small>${(customerMaterial.taxRate * 100).toFixed(2)}%</small></td></tr>
              <tr class="table-total"><td>${t('Material total')}</td><td class="right">${formatMoney(internalMaterial.total)}</td><td class="right">${formatMoney(customerMaterial.total)}</td></tr>
            </tbody>
          </table>
        </div>`
      : `
        <div class="card keep-together">
          <div class="card-title">${t('Materials')}</div>
          <div class="card-body">
            ${selectedMaterial.discount ? summaryRow(t('Before promotion'), originalMaterialSubtotal(selectedMaterial)) + summaryRow(t('Promotion discount'), '−' + formatMoney(selectedMaterial.discount), { extraClass: 'promotion-discount' }) : ''}
            ${summaryRow(t('Material subtotal'), materialSubtotal(selectedMaterial))}
            ${selectedMaterial.manualNetDiscount ? summaryRow(t('Additional discount'), '−' + formatMoney(selectedMaterial.manualNetDiscount)) + summaryRow(t('Subtotal after discount'), formatMoney(selectedMaterial.subtotal - selectedMaterial.manualNetDiscount), { strong: true, extraClass: 'promotion-subtotal' }) : ''}
            ${summaryRow(`${t('Sales Tax')} (${(selectedMaterial.taxRate * 100).toFixed(2)}%)`, formatMoney(selectedMaterial.taxAmount))}
            <div class="row-divider">${summaryRow(t('Material total'), formatMoney(selectedMaterial.total), { strong: true })}</div>
          </div>
        </div>`;

    const notIncludedInstallation = (title = t('Installation &amp; services')) => `
      <div class="card keep-together">
        <div class="card-title">${title}</div>
        <div class="card-body">${summaryRow(t('Installation'), t('Not included'))}</div>
      </div>`;

    const chargeDescription = (line: NonNullable<typeof customerCharges>['lines'][number]) => {
      if (line.origin === 'SYSTEM' && locale === 'es') {
        if (line.source === 'INSTALLATION' && line.description === 'Installation') return t('Installation');
        if (line.source === 'PERMIT' && line.description === 'Permit Fee') return t('Permit Fee');
        if (line.source === 'CITY_FEE' && line.description === 'City Fee') return t('City Fee');
      }
      return line.description;
    };

    const installationSummaryHtml = (() => {
      if (customerCharges) {
        const displayedLines = comparisonView
          ? customerCharges.lines
          : customerVisibleServiceLines;

        const hasCharges = displayedLines.length > 0;

        if (comparisonView) {
          const rows = displayedLines
            .map(
              (line) => `
                <tr>
                  <td>${escapeHtml(chargeDescription(line))}${line.origin === 'DEALER' ? `<small>${t('Dealer-created')}</small>` : ''}</td>
                  <td class="right">${line.origin === 'DEALER' ? '&mdash;' : line.systemAmount == null ? t('Pending') : manualDiscount?.payer === 'ACCOUNT_OWNER' && line.sourceKey === 'INSTALLATION' && Number(manualDiscount?.installation.discount) > 0 ? originalPrice(numberValue(line.systemAmount)) : formatMoney(line.systemAmount)}</td>
                  <td class="right">${!line.usedInCustomerQuote ? t('Not used') : line.customerAmount == null ? t('Pending') : manualDiscount?.payer === 'CUSTOMER' && line.sourceKey === 'INSTALLATION' && Number(manualDiscount?.installation.discount) > 0 ? originalPrice(numberValue(line.customerAmount)) : formatMoney(line.customerAmount)}</td>
                </tr>`,
            )
            .join('');

          return `
            <div class="card keep-together">
              <table class="comparison-table">
                <thead><tr><th>${t('Installation &amp; services')}</th><th class="right">${t('Your Cost')}</th><th class="right">${t('Customer Price')}</th></tr></thead>
                <tbody>${!hasCharges ? `<tr><td>${t('Installation')}</td><td class="right">${t('Not included')}</td><td class="right">${t('Not included')}</td></tr>` : ''}${rows}${serviceDiscount > 0 ? `<tr><td>${t('Additional discount')}</td><td class="right">${manualDiscount?.payer === 'ACCOUNT_OWNER' ? '−' + formatMoney(serviceDiscount) : '&mdash;'}</td><td class="right">${manualDiscount?.payer === 'CUSTOMER' ? '−' + formatMoney(serviceDiscount) : '&mdash;'}</td></tr>` : ''}${hasCharges ? `<tr class="table-total"><td>${t('Services total')}</td><td class="right">${formatMoney(internalCharges)}</td><td class="right">${formatMoney(customerServiceCharges)}</td></tr>` : ''}</tbody>
              </table>
            </div>`;
        }

        return `
          <div class="card keep-together">
            <div class="card-title">${t('Installation &amp; services')}</div>
            <div class="card-body">${!hasCharges ? summaryRow(t('Installation'), t('Not included')) : ''}${displayedLines
              .map((line) =>
                summaryRow(
                  chargeDescription(line),
                  line.customerAmount == null
                    ? t('Pending')
                    : formatMoney(line.customerAmount),
                ),
              )
              .join('')}${manualDiscount?.payer === 'CUSTOMER' && serviceDiscount > 0 ? summaryRow(t('Additional discount · Installation & services'), '−' + formatMoney(serviceDiscount)) + summaryRow(t('Services total'), formatMoney(customerServiceCharges), { strong: true }) : ''}</div>
          </div>`;
      }

      if (!installationSummary) {
        return notIncludedInstallation();
      }

      const installationValue =
        installationSummary.installationAmount == null
          ? t('Pending')
          : Number(manualDiscount?.installation.discount) > 0
            ? originalPrice(numberValue(installationSummary.installationAmount) - numberValue(installationSummary.installationSurcharge))
            : formatMoney(numberValue(installationSummary.installationAmount) - numberValue(installationSummary.installationSurcharge));
      const rows = [
        summaryRow(
          t('Installation'),
          installationValue,
        ),
      ];

      if (numberValue(installationSummary.installationSurcharge) > 0) {
        rows.push(summaryRow(t('Installation surcharge'), formatMoney(installationSummary.installationSurcharge)));
      }
      if (installationSummary.quoteStatus !== null) {
        if (installationSummary.additionalServices.length > 0) {
          for (const service of installationSummary.additionalServices) {
            rows.push(summaryRow(service.name, formatMoney(service.amount)));
          }
        } else {
          rows.push(summaryRow(t('Additional services'), t('None included')));
        }

        if (numberValue(manualDiscount?.installation.discount) > 0) {
          rows.push(
            summaryRow(t('Additional discount · Installation'), '−' + formatMoney(manualDiscount!.installation.discount)),
            summaryRow(t('Installation total'), formatMoney(numberValue(installationSummary.installationTotal) - numberValue(manualDiscount!.installation.discount)), { strong: true }),
          );
        }

        if (installationSummary.permitIncluded) {
          rows.push(
            summaryRow(
              t('Permit Fee'),
              formatMoney(installationSummary.permitFee),
            ),
            summaryRow(
              t('City Fee'),
              installationSummary.cityFee == null
                ? t('Pending')
                : formatMoney(installationSummary.cityFee),
            ),
          );
        } else {
          rows.push(
            summaryRow(t('Permit management'), t('Not included')),
          );
        }
      }

      return `
        <div class="card keep-together">
          <div class="card-title">${t('Installation &amp; services')}</div>
          <div class="card-body">${rows.join('')}</div>
        </div>`;
    })();

    const projectScopeHtml = (() => {
      if (customerCharges) {
        const hasCharges = customerVisibleServiceLines.length > 0;
        const rows = customerVisibleServiceLines
          .map((line) =>
            summaryRow(
              chargeDescription(line),
              line.customerAmount == null ? t('Pending') : t('Included'),
            ),
          )
          .join('');

        return `
          <div class="card keep-together">
            <div class="card-title">${t('Project scope')}</div>
            <div class="card-body">${!hasCharges ? summaryRow(t('Installation'), t('Not included')) : ''}${rows}</div>
          </div>`;
      }

      if (!installationSummary) {
        return notIncludedInstallation(t('Project scope'));
      }

      const rows = [
        summaryRow(
          t('Installation'),
          '',
        ),
      ];

      if (numberValue(installationSummary.installationSurcharge) > 0) {
        rows.push(summaryRow(t('Installation surcharge'), formatMoney(installationSummary.installationSurcharge)));
      }
      if (installationSummary.quoteStatus !== null) {
        if (installationSummary.additionalServices.length > 0) {
          for (const service of installationSummary.additionalServices) {
            rows.push(summaryRow(service.name, t('Included')));
          }
        } else {
          rows.push(summaryRow(t('Additional services'), t('None included')));
        }

        rows.push(
          summaryRow(
            t('Permit service'),
            installationSummary.permitIncluded ? t('Included') : t('Not included'),
          ),
        );

        if (installationSummary.permitIncluded) {
          rows.push(
            summaryRow(
              t('City Fee'),
              installationSummary.cityFee == null ? t('Pending') : t('Included'),
            ),
          );
        }
      }

      return `
        <div class="card keep-together">
          <div class="card-title">${t('Project scope')}</div>
          <div class="card-body">${rows.join('')}</div>
        </div>`;
    })();

    const fulfillmentRow = includesDelivery && !projectTotalOnly
      ? summaryRow(t('Standard delivery'), formatMoney(deliveryTotal))
      : fulfillment?.choice === 'PICKUP' && !hasInstallation
        ? summaryRow(t('Warehouse pickup'), t('No delivery charge'))
        : '';
    const fulfillmentNotice = includesDelivery
      ? t('Delivery will be charged separately when the order is ready for delivery.')
      : fulfillment?.choice === 'INSTALLATION' && hasInstallation
        ? t('Delivery included with installation')
        : '';
    const notices = `${fulfillmentNotice ? `<p class="notice">${fulfillmentNotice}</p>` : ''}
      ${!customerCharges && installationAmountPending ? `<p class="notice warning">${t('Installation amount is pending.')}</p>` : ''}
      ${(!customerCharges || comparisonView) && cityFeePending ? `<p class="notice warning">${t('Final total is pending the City Fee.')}</p>` : ''}
      ${!customerCharges && preliminaryInstallation && !installationAmountPending ? `<p class="notice">${t('Installation is proposed and is not yet confirmed.')}</p>` : ''}
      ${customerCharges?.customerTotalIncomplete && customerFacing ? `<p class="notice warning">${t('Customer service pricing is incomplete.')}</p>` : ''}`;
    const ownerLevel = savedOwner?.level;
    const projectCostColumn = pricingColumns?.find(column => ownerLevel ? column.level === ownerLevel : column.level !== 'CUSTOMER')
      ?? pricingColumns?.find(column => column.isYourCost);
    const costAccount = projectCostColumn && !projectCostColumn.isYourCost
      ? projectCostColumn.name || t(materialLevelLabels[projectCostColumn.level])
      : fallbackOwner?.username || (fallbackOwner && t(materialLevelLabels[fallbackOwner.level]));
    const projectCostLabel = costAccount
      ? `${t(includesDelivery ? 'Project Cost Including Delivery' : 'Project cost')} · ${costAccount}`
      : t(includesDelivery ? 'Your Project Cost Including Delivery' : 'Your Project Cost');
    const projectCostValue = projectCostColumn
      ? projectCostColumn.total == null ? t('Pending') : formatMoney(roundMoney(Number(projectCostColumn.total) + internalCharges + deliveryTotal))
      : formatMoney(internalProjectTotal);
    const customerTotalLabel = t(includesDelivery ? 'Customer Project Total Including Delivery' : 'Customer Project Total');
    const projectTotalLabel = incompleteTotal
      ? t(includesDelivery ? 'Current Project Total Including Delivery' : 'Current Project Total')
      : t(includesDelivery ? 'Project Total Including Delivery' : 'Project Total');
    const projectTotalHtml = comparisonView
      ? `
        <div class="project-total keep-together">
          ${fulfillmentRow}${summaryRow(customerTotalLabel, formatMoney(customerProjectTotal), { strong: true })}
          ${summaryRow(projectCostLabel, projectCostValue, { strong: true })}
          ${notices}
        </div>`
      : `
        <div class="project-total project-total-success keep-together">
          ${fulfillmentRow}${summaryRow(projectTotalLabel, formatMoney(selectedProjectTotal), { strong: true })}
          ${notices}
        </div>`;
    const earningsAmount = (earnings: { amount: string | null; status: string }) =>
      earnings.amount != null ? formatMoney(earnings.amount)
        : earnings.status === 'PENDING_COST' ? t('Earnings pending confirmation') : t('Pending real factory cost');
    const ownServiceCharges = estimate.customerChargesSummary;
    const ownServiceProfit = ownServiceCharges && !ownServiceCharges.systemTotalIncomplete &&
      !ownServiceCharges.customerTotalIncomplete && !ownServiceCharges.lines.some(line => line.needsReview)
      ? roundMoney(numberValue(ownServiceCharges.customerTotal) - numberValue(ownServiceCharges.systemTotal)) : null;
    const earningsCard = (earnings: { amount: string | null; status: string }, label: 'Dealer' | 'Subdealer', includeOwnServices: boolean) => {
      if (!includeOwnServices) return `
        <section class="dealer-profit keep-together" aria-label="${t(`${label} material earnings`)}">
          <div class="dealer-profit-heading"><strong>${t(`${label} material earnings`)}</strong><span class="dealer-profit-total${Number(earnings.amount) < 0 ? ' loss' : ''}">${earningsAmount(earnings)}</span></div>
          <p>${t('Sales tax, installation and services excluded.')}</p>
        </section>`;
      const total = earnings.amount == null || ownServiceProfit == null ? null : roundMoney(Number(earnings.amount) + ownServiceProfit);
      const totalText = total == null ? t('Earnings pending confirmation') : formatMoney(total);
      const servicesText = ownServiceProfit == null ? t('Pending confirmation') : formatMoney(ownServiceProfit);
      return `
        <section class="dealer-profit keep-together" aria-label="${t(`${label} Profit`)}">
          <div class="dealer-profit-heading"><strong>${t(`${label} Profit`)}</strong><span class="dealer-profit-total${total != null && total < 0 ? ' loss' : ''}">${totalText}</span></div>
          <div class="dealer-profit-breakdown">
            <span>${t('Material')}: <strong${Number(earnings.amount) < 0 ? ' class="loss"' : ''}>${earningsAmount(earnings)}</strong></span>
            <span aria-hidden="true">+</span>
            <span>${t('Installation &amp; services')}: <strong${ownServiceProfit != null && ownServiceProfit < 0 ? ' class="loss"' : ''}>${servicesText}</strong></span>
          </div>
          <p>${t('Sales tax excluded. Installation &amp; services shown before card processing fees.')}</p>
        </section>`;
    };
    const provisionalLabels = {
      MATERIAL_BALANCE: t('Provisional: material balance outstanding'),
      PROCESSING_COST: t('Provisional: processing fee pending'),
      MATERIAL_REVIEW: t('Provisional: material payment under review'),
    };
    const profitAmountHtml = (profit: { amount: string | null; status: string }, reason?: keyof typeof provisionalLabels | null) => {
      const label = privateDealerReport && reason === 'PROCESSING_COST' ? t('Provisional') : provisionalLabels[reason];
      const notice = label ? `<br><small class="profit-pending">${label}</small>` : '';
      if (profit.amount == null || profit.status !== 'CALCULATED') {
        const pending = privateDealerReport ? t('Earnings pending confirmation')
          : profit.status === 'PENDING_REAL_COST' ? t('Pending real factory cost')
          : profit.status === 'PENDING_COST' ? t('Pending processing cost confirmation')
            : t('Pending review');
        return `<span class="profit-pending">${pending}</span>${notice}`;
      }
      return `<span${numberValue(profit.amount) < 0 ? ' class="loss"' : ''}>${formatMoney(profit.amount)}</span>${notice}`;
    };
    const dealerProfitHtml = comparisonView && !participantRows && (!dealerNetworkReport || ownProfit || (viewerInSnapshot && !breakdown))
      ? dealerEarnings && !ownProfit ? earningsCard(dealerEarnings, 'Dealer', internalDealer && (!network || viewerId === estimate.idUser)) : `
        <section class="dealer-profit keep-together" aria-label="${t('Dealer Profit')}">
          <div class="dealer-profit-heading">
            <strong>${t('Dealer Profit')}</strong>
            <span class="dealer-profit-total${!ownProfit && dealerProjectProfit < 0 ? ' loss' : ''}">${ownProfit ? profitAmountHtml(ownProfit.total) : formatMoney(dealerProjectProfit)}</span>
          </div>
          <div class="dealer-profit-breakdown">
            <span>${t('Material')}: <strong${!ownProfit && dealerMaterialProfit < 0 ? ' class="loss"' : ''}>${ownProfit ? profitAmountHtml(ownProfit.material, ownProfit.materialProvisionalReason) : formatMoney(dealerMaterialProfit)}</strong></span>
            <span aria-hidden="true">+</span>
            <span>${t('Installation &amp; services')}: <strong${!ownProfit && dealerServiceProfit < 0 ? ' class="loss"' : ''}>${ownProfit ? profitAmountHtml(ownProfit.services) : formatMoney(dealerServiceProfit)}</strong></span>
          </div>
          <p>${t('Sales tax excluded.')}</p>
        </section>`
      : '';

    const subdealerEarnings = reportKind === 'admin' ? earningsReport?.subdealerEarnings : null;
    const subdealerEarningsHtml = subdealerEarnings && !participantRows ? earningsCard(subdealerEarnings, 'Subdealer',
      internalDealer && network?.nodes[1]?.id === estimate.idUser && network.nodes[1].mode === 'INTERNAL') : '';

    const participantLabels = { DEALER: t('Dealer'), SUBDEALER: t('Subdealer'), DISTRIBUTOR: t('Distributor') };
    const companyMaterialAmount = dealerCompanyProfit ? profitAmountHtml(dealerCompanyProfit.material, dealerCompanyProfit.materialProvisionalReason) : '';
    const networkProfitHtml = participantRows ? `
      <section class="card network-profit keep-together" aria-label="${t('Profit by participant')}">
        <div class="profit-heading"><strong>${t('Profit by participant')}</strong><small>${t('Each participant\'s own earnings are shown separately.')}</small></div>
        <table class="network-profit-table">
          <thead><tr><th scope="col">${t('Participant')}</th><th scope="col" class="right">${t('Material')}</th><th scope="col" class="right">${t('Installation &amp; services')}</th><th scope="col" class="right">Total</th></tr></thead>
          <tbody>
            ${participantRows.map(member => `<tr>
              <th scope="row"><strong>${participantLabels[member.level]}</strong><span class="participant-name">${escapeHtml(member.username)}</span></th>
              <td class="right">${profitAmountHtml(member.material, member.materialProvisionalReason)}</td><td class="right">${profitAmountHtml(member.services)}</td><td class="right profit-total">${profitAmountHtml(member.total)}</td>
            </tr>`).join('')}
            ${companyRow ? `<tr class="company-profit-row"><th scope="row"><strong>${t('Company')}</strong><span class="participant-name">${t('Estimated')}</span></th>
              <td class="right">${profitAmountHtml(companyRow.material ?? companyRow.materialExpected,
                companyRow.material ? companyRow.materialProvisionalReason : companyRow.expectedMaterialProvisionalReason)}</td>
              <td class="right">${profitAmountHtml(companyRow.installation)}</td><td class="right profit-total">${profitAmountHtml(companyRow.total ?? companyRow.expectedTotal)}</td>
            </tr>` : ''}
            ${dealerCompanyProfit ? `<tr class="company-material-row"><th scope="row"><strong>${t('Company')}</strong><span class="participant-name">${t('Net material profit')}</span></th>
              <td class="right">${companyMaterialAmount}</td><td colspan="2"></td></tr>` : ''}
          </tbody>
        </table>
        <div class="network-profit-notes"><p>${t('Sales tax excluded. Installation &amp; services shown before card processing fees.')}</p>${companyRow ? `<p>${t('Company totals include material and installation margin; other service margins are not included.')}</p>` : ''}</div>
      </section>` : dealerCompanyProfit ? `<section class="card dealer-profit keep-together company-material-row" aria-label="${t('Company net material profit')}">
        <div class="dealer-profit-heading"><strong>${t('Company net material profit')}</strong><span>${companyMaterialAmount}</span></div></section>` : '';

    const profitability = estimatedMaterialProfitability(
      manualDiscount ? { ...estimate, ...(manualDiscount.payer === 'CUSTOMER' ? { customerPriceT: manualDiscount.material.subtotal } : { priceT: manualDiscount.material.subtotal }) } as unknown as EstimateWithRelations : estimate,
      ownerIsDealer,
    );
    const saleChannelLabel = locale === 'en' ? profitability.saleChannel
      : !ownerIsDealer ? t('Direct client')
        : internalDealer ? t('Internal dealer') : t('External dealer');
    const hasProcessingCost = materialProfits?.processingCostStatus != null;
    const processingPending = materialProfits?.processingCostStatus === 'PENDING';
    const pendingNetProfit = processingPending ? t('Pending processing cost confirmation') : t('Pending real factory cost');
    const pendingCompanyProfit = processingPending ? pendingNetProfit
      : materialProfits?.realProfit == null ? t('Pending real factory cost') : t('Pending dealer earnings');
    const showDealerEarnings = internalDealer || Boolean(earningsReport?.dealerEarnings || subdealerEarnings);
    const adminProfitability =
      reportKind === 'admin'
        ? `
          <div class="card profitability keep-together">
            <div class="profit-heading"><strong>${t('Material financial summary')}</strong><small>${t('Installation profit is not included in these figures.')}</small></div>
            <div class="profit-grid">
              <div class="profit-metric"><span>${t('Sale channel')}</span><strong>${escapeHtml(saleChannelLabel)}</strong></div>
              <div class="profit-metric"><span>${t('Material sale subtotal')}</span><strong>${formatMoney(network ? estimate.order?.saleSubtotal ?? manualDiscount?.material.subtotal ?? estimate.networkBillingPriceT : materialProfits ? estimate.order?.saleSubtotal ?? profitability.saleSubtotal : profitability.saleSubtotal)}</strong></div>
              <div class="profit-metric"><span>${internalDealer ? t('App base price (before markups)') : t('Estimated factory cost')}</span><strong>${formatMoney(materialProfits ? estimate.order?.rate ?? estimate.rateT : estimate.rateT)}</strong></div>
              <div class="profit-metric"><span>${internalDealer ? t('Expected material profit') : t('Estimated material profit')}</span><strong>${formatMoney(materialProfits?.expectedProfit ?? profitability.estimatedProfit)}</strong></div>
              ${materialProfits ? `
                <div class="profit-metric"><span>${hasProcessingCost ? t('Gross real material profit') : t('Real material profit')}</span><strong>${materialProfits.realProfit == null ? t('Pending real factory cost') : formatMoney(materialProfits.realProfit)}</strong></div>
                ${hasProcessingCost ? `
                  <div class="profit-metric"><span>${t('Material processing cost')}</span><strong>${processingPending || materialProfits.processingCost == null ? t('Pending processing cost confirmation') : formatMoney(materialProfits.processingCost)}</strong></div>
                  <div class="profit-metric"><span>${t('Net real material profit')}</span><strong>${processingPending || materialProfits.netRealProfit == null ? pendingNetProfit : formatMoney(materialProfits.netRealProfit)}</strong></div>
                ` : ''}
                ${showDealerEarnings ? `
                <div class="profit-metric"><span>${t('Company expected profit after dealer earnings')}</span><strong>${materialProfits.authenticExpectedProfit == null ? t('Pending dealer earnings') : formatMoney(materialProfits.authenticExpectedProfit)}</strong></div>
                <div class="profit-metric"><span>${hasProcessingCost ? t('Company real profit after processing costs and dealer earnings') : t('Company real profit after dealer earnings')}</span><strong>${materialProfits.authenticRealProfit == null ? pendingCompanyProfit : formatMoney(materialProfits.authenticRealProfit)}</strong></div>
                ` : ''}
              ` : ''}
            </div>
          </div>`
        : '';
    const summaryGridClass =
      !installationSummaryHtml || (pricingColumns?.length ?? 0) > 2
        ? 'summary-grid single-column'
        : 'summary-grid';
    const manualDiscountHtml = (() => {
      if (!manualDiscount) return '';
      const rows = manualDiscount.scope === 'MULTIPLE'
        ? [
            numberValue(manualDiscount.material.netDiscount) > 0
              ? summaryRow(t('Additional discount · Material'), '−' + formatMoney(manualDiscount.material.netDiscount))
              : '',
            numberValue(manualDiscount.installation.discount) > 0
              ? summaryRow(t('Additional discount · Installation'), '−' + formatMoney(manualDiscount.installation.discount))
              : '',
            summaryRow(t('Total additional discount'), '−' + formatMoney(manualDiscount.discount), { strong: true }),
          ].join('')
        : summaryRow(t('Additional discount') + ' · ' + ({ PROJECT: t('Project total'), MATERIAL: t('Material'), INSTALLATION: t('Installation') }[manualDiscount.scope]), '−' + formatMoney(manualDiscount.discount), { strong: true }) +
          (serviceDiscount ? summaryRow(t('Included installation & services discount'), '−' + formatMoney(serviceDiscount)) : '');
      return `<div class="card keep-together"><div class="card-body">${rows}</div></div>`;
    })();
    const schedule = canViewNetworkBilling && !(projectTotalOnly && includesDelivery) ? estimate.paymentSchedule : null;
    const scheduleHtml = schedule && !(customerFacing && isExternalDealerEstimate(estimate))
      ? `<section class="card keep-together" style="margin-top:16px"><div class="card-title">${t('Payment Schedule')}</div><div class="card-body">
          ${schedule.provisional ? `<p class="notice warning">${escapeHtml(paymentScheduleNotice(locale, schedule.provisionalMessage ?? 'Amounts are preliminary until the included charges are finalized.'))}</p>` : ''}
          ${schedule.rows.map((row: any) => `<div style="padding:7px 0;border-bottom:1px solid #e2e8f0">${summaryRow(paymentRowTitle(locale, row), formatMoney(row.amount))}<small>${escapeHtml(paymentRowDescription(locale, row))}</small></div>`).join('')}
          ${includesDelivery && schedule.total != null ? summaryRow(t('Payment Plan Total'), formatMoney(numberValue(schedule.total)), { strong: true }) : ''}
          ${schedule.installationCanceled ? '' : `<p style="font-size:10px;margin-top:10px">${t('The installation deposit and any permit fee paid in advance are credited toward the first order installment. Remaining credit carries forward and is counted once. Delivery and separate extra charges are excluded.')}</p>`}
        </div></section>` : '';
    const projectSummaryHtml = projectTotalOnly
      ? `<div class="summary-start"><h2 class="section-heading">${t('Project Summary')}</h2></div>${projectScopeHtml}${projectTotalHtml}${scheduleHtml}<p class="illustration-footer">${t('Product illustrations are visual references and are not to scale; written specifications govern.')}</p>`
      : `<div class="summary-start"><h2 class="section-heading">${t('Project Summary')}</h2></div><div class="${summaryGridClass}">${materialSummary}${installationSummaryHtml}</div>${manualDiscountHtml}${projectTotalHtml}${dealerProfitHtml}${subdealerEarningsHtml}${networkProfitHtml}${adminProfitability}${scheduleHtml}<p class="illustration-footer">${t('Product illustrations are visual references and are not to scale; written specifications govern.')}</p>`;

    const statusBadge = estimate.status?.name
      ? `<span class="status-badge ${estimateStatusBadgeClassName(estimate.status.name)}">${escapeHtml(estimateReportStatus(locale, estimate.status.name))}</span>`
      : '';
    const internalBadge = internalReport
      ? `<span class="internal-badge">${t('Internal')} - ${escapeHtml(reportLabelFor(reportKind, t))}</span>`
      : '';
    return `<!doctype html>
<html lang="${locale}"><head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${t('Estimate')} ${escapeHtml(estimate.number)} - ${escapeHtml(reportLabelFor(reportKind, t))}</title>
  <style>
    :root { --branding-color: ${brandingColor}; --branding-contrast-color: ${brandingContrastColor}; --report-text-color: #000000; }
    @page { size: Letter portrait; margin: 12mm 12mm ${issuer ? '28mm' : '18mm'}; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: #fff; color: var(--report-text-color); font-family: Arial, Helvetica, sans-serif; font-size: 10px; line-height: 1.35; -webkit-print-color-adjust: exact; print-color-adjust: exact; orphans: 3; widows: 3; }
    .report { width: 100%; }
    .document-header { display: grid; grid-template-columns: 1fr 230px 1fr; align-items: start; gap: 18px; padding-bottom: 15px; border-bottom: 1px solid #dbe3ee; break-inside: avoid; page-break-inside: avoid; }
    h1 { margin: 0; color: var(--branding-color); font-size: 29px; font-weight: 800; letter-spacing: .08em; line-height: 1; text-transform: uppercase; }
    .number-label, .eyebrow, .date-label { color: var(--report-text-color); font-size: 8px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
    .number-label { margin-top: 11px; }
    .estimate-number-row { display: flex; align-items: center; flex-wrap: wrap; gap: 9px; margin-top: 2px; }
    .estimate-number { color: var(--branding-color); font-size: 18px; font-weight: 700; }
    .header-badges { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 9px; }
    .status-badge, .internal-badge, .badge { display: inline-block; border-radius: 999px; padding: 3px 9px; font-size: 9px; font-weight: 700; line-height: 1.2; white-space: nowrap; }
    .status-active { background: #dcfce7; color: #166534; }
    .status-ordered { background: #dbeafe; color: #1e40af; }
    .status-expired { background: #fee2e2; color: #991b1b; }
    .status-default { background: #f3f4f6; color: #1f2937; }
    .internal-badge { background: #0f172a; color: #fff; }
    .badge-not-included { border: 1px solid #f3c765; background: #fffbeb; color: #92400e; }
    .badge-included { border: 1px solid #6ee7b7; background: #ecfdf5; color: #047857; }
    .badge-proposed { border: 1px solid #93c5fd; background: #eff6ff; color: #1d4ed8; }
    .badge-preliminary { border: 1px solid #cbd5e1; background: #f8fafc; color: var(--report-text-color); }
    .logo-wrap { display: flex; align-items: center; justify-content: center; min-height: 112px; }
    .logo-wrap.with-attribution { flex-direction: column; }
    .platform-attribution { margin-top: 4px; color: #64748b; font-size: 8px; text-align: center; }
    .brand.external-issuer { overflow-wrap: anywhere; }
    .brand-logo { display: block; width: 230px; height: 112px; max-width: 100%; object-fit: contain; }
    .brand { text-align: right; color: var(--report-text-color); }
    .brand-name { color: var(--branding-color); font-size: 16px; font-weight: 700; }
    .brand-line { margin-top: 2px; font-size: 9px; }
    .prepared-section { display: grid; grid-template-columns: 1.05fr 1.45fr auto; align-items: center; gap: 20px; margin: 16px 0 18px; padding: 12px 14px; border: 1px solid #dbe3ee; border-radius: 9px; background: #f8fafc; break-inside: avoid; page-break-inside: avoid; }
    .prepared-name { margin-top: 4px; color: var(--branding-color); font-size: 15px; font-weight: 700; }
    .project-name { margin-top: 3px; color: var(--report-text-color); }
    .contact { color: var(--report-text-color); }
    .contact div { margin-top: 2px; }
    .dates { min-width: 150px; text-align: right; color: #0f172a; font-weight: 600; }
    .date-group + .date-group { margin-top: 8px; }
    .date-value { margin-top: 2px; color: var(--branding-color); }
    .section-heading { margin: 0 0 9px; color: #0f172a; font-size: 15px; font-weight: 800; letter-spacing: .035em; text-transform: uppercase; break-after: avoid; page-break-after: avoid; }
    .products-heading { display: flex; align-items: flex-end; justify-content: space-between; gap: 20px; margin-bottom: 9px; break-after: avoid; page-break-after: avoid; }
    .products-heading .section-heading { margin: 0; }
    .illustration-note { color: var(--report-text-color); font-size: 8px; text-align: right; }
    table { width: 100%; border-spacing: 0; }
    .product-list { display: block; }
    .product-card { position: relative; display: grid; grid-template-columns: 190px minmax(0, 1fr) 180px; min-height: 202px; margin: 0 0 9px; overflow: hidden; border: 1px solid #dbe3ee; border-radius: 9px; background: #fff; break-inside: avoid-page !important; page-break-inside: avoid !important; }
    .mark-badge { align-self: flex-start; min-width: 41px; margin-bottom: 2px; padding: 5px 10px; border-radius: 5px; background: var(--branding-color); color: var(--branding-contrast-color); font-size: 10px; font-weight: 700; line-height: 1.2; text-align: center; }
    .diagram-column { display: flex; flex-direction: column; align-items: stretch; padding: 8px; }
    .diagram-frame { display: flex; align-items: center; justify-content: center; width: 100%; height: 158px; overflow: hidden; border: 1px solid #dbe3ee; border-radius: 7px; background: #f1f5f9; }
    .diagram-frame img { display: block; width: 100%; height: 100%; object-fit: contain; }
    .diagram-placeholder { color: var(--report-text-color); font-size: 8px; text-align: center; }
    .piece-description { min-width: 0; padding: 11px 12px; }
    .piece-name { color: #0f172a; font-size: 14px; font-weight: 700; line-height: 1.15; }
    .piece-system { margin-top: 4px; color: var(--branding-color); font-size: 10px; font-weight: 700; }
    .piece-summary { margin-top: 11px; color: #0f172a; font-size: 10px; font-weight: 700; }
    .piece-detail { margin-top: 3px; color: var(--report-text-color); font-size: 8.5px; line-height: 1.3; }
    .piece-pricing { display: flex; flex-direction: column; justify-content: space-between; gap: 0; padding: 12px 11px; border-left: 1px solid #dbe3ee; background: #fff; }
    .price-block { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
    .price-label { flex: 0 0 auto; color: var(--report-text-color); font-size: 8px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; }
    .price-value { color: #0f172a; font-size: 11px; font-variant-numeric: tabular-nums; font-weight: 600; text-align: right; white-space: nowrap; }
    .subtotal-block { margin-top: 0; padding-top: 0; }
    .price-strong { font-size: 13px; font-weight: 700; }
    .price-success .price-label, .price-success .price-value { color: #07883f; }
    .price-success .price-strong { font-size: 17px; font-weight: 800; }
    .dealer-customer-pricing { gap: 7px; }
    .dealer-customer-pricing .price-label { flex: 0 1 auto; min-width: 0; }
    .dealer-customer-pricing .customer-price-highlight { padding: 5px 6px; border-radius: 5px; background: #ecfdf5; }
    .dealer-customer-pricing .customer-price-highlight .price-strong { font-size: 14px; }
    .price-original { color: #dc2626; font-weight: 400; text-decoration: line-through; text-decoration-color: #dc2626; white-space: nowrap; }
    .promotion-price { display: inline-flex; flex-direction: column; align-items: flex-end; gap: 2px; vertical-align: middle; }
    .promotion-price .price-original { font-size: 10px; line-height: 1.3; }
    .promotion-current { color: #07883f; }
    .empty { padding: 28px; border: 1px dashed #cbd5e1; border-radius: 9px; color: var(--report-text-color); text-align: center; }
    .summary-section { margin-top: 22px; break-inside: avoid-page; page-break-inside: avoid; }
    .pieces-breakdown { margin-bottom: 18px; }
    .pieces-breakdown-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
    .pieces-breakdown-header h3 { margin: 0; font-size: 11px; font-weight: 600; }
    .pieces-breakdown-qty { display: flex; align-items: center; gap: 8px; font-size: 11px; }
    .pieces-breakdown-qty strong { min-width: 58px; padding: 5px 12px; border: 1px dashed #dbe3ee; border-radius: 6px; background: #f1f5f9; text-align: center; font-variant-numeric: tabular-nums; }
    .pieces-breakdown-items { padding: 10px 12px; border: 1px solid #dbe3ee; border-radius: 6px; background: #f1f5f9; font-family: 'Courier New', monospace; font-size: 10px; line-height: 1.5; overflow-wrap: anywhere; }
    .pieces-breakdown-empty { color: #64748b; font-style: italic; }
    .summary-start { break-inside: avoid; page-break-inside: avoid; }
    .summary-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; gap: 10px; }
    .summary-grid.single-column { grid-template-columns: 1fr; }
    .card, .project-total { min-width: 0; margin-top: 0; overflow: hidden; border: 1px solid #dbe3ee; border-radius: 9px; background: #fff; }
    .keep-together { break-inside: avoid; page-break-inside: avoid; }
    .card-title { padding: 10px 13px; background: #f8fafc; color: #172033; font-size: 12px; font-weight: 700; }
    .card-title small { display: block; margin-top: 2px; color: var(--report-text-color); font-size: 8px; font-weight: 400; }
    .card-body { padding: 3px 13px; }
    .summary-row { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 7px 0; color: var(--report-text-color); }
    .summary-row > span:last-child { color: #172033; font-weight: 600; text-align: right; }
    .summary-row.strong { font-weight: 700; color: #172033; }
    .summary-row.strong > span:last-child { font-weight: 700; }
    .row-divider { border-top: 1px solid #dbe3ee; }
    .value-with-badge { display: inline-flex; align-items: center; justify-content: flex-end; gap: 8px; }
    .comparison-table { border-collapse: separate; }
    .comparison-table th, .comparison-table td { padding: 9px 13px; }
    .comparison-table th { background: #f8fafc; color: var(--report-text-color); font-size: 9px; text-align: left; text-transform: uppercase; }
    .comparison-table td { border-top: 1px solid #e2e8f0; color: var(--report-text-color); }
    .comparison-table .right { text-align: right; color: #172033; font-weight: 600; }
    .summary-row.promotion-discount > span:last-child, .comparison-table .promotion-discount td { color: #dc2626; }
    .summary-row.promotion-subtotal > span:last-child { color: #07883f; }
    .summary-grid:not(.single-column) .comparison-table { table-layout: fixed; font-size: 10px; }
    .summary-grid:not(.single-column) .comparison-table th, .summary-grid:not(.single-column) .comparison-table td { padding: 8px; vertical-align: top; }
    .summary-grid:not(.single-column) .comparison-table th:first-child { width: 44%; }
    .comparison-table td.right { white-space: nowrap; }
    .comparison-table small { display: block; margin-top: 2px; color: var(--report-text-color); font-size: 8px; font-weight: 400; }
    .comparison-table .table-total td { background: #f8fafc; color: #172033; font-weight: 700; }
    .project-total { margin-top: 10px; padding: 6px 14px; border-color: #bfdbfe; background: #eff6ff; }
    .project-total .summary-row.strong { font-size: 13px; }
    .project-total .summary-row.strong > span:last-child { font-size: 17px; }
    .project-total-success { padding: 16px 18px; border-color: #86efac; background: #ecfdf5; }
    .project-total-success .summary-row.strong > span:first-child { font-size: 16px; letter-spacing: .03em; text-transform: uppercase; }
    .project-total-success .summary-row.strong > span:last-child { color: #07883f; font-size: 25px; font-weight: 800; }
    .profit-row > span:last-child { color: #047857; }
    .notice { margin: 0 0 7px; color: #1e40af; font-size: 9px; }
    .notice.warning { color: #92400e; font-weight: 600; }
    .dealer-profit { margin-top: 12px; padding: 14px; border: 1px solid #a7f3d0; border-radius: 9px; background: #ecfdf5; color: #064e3b; }
    .dealer-profit-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 12px; }
    .dealer-profit-heading > strong { font-size: 12px; }
    .dealer-profit-total { color: #065f46; font-size: 20px; font-weight: 800; }
    .dealer-profit-breakdown { display: flex; flex-wrap: wrap; align-items: baseline; gap: 12px; margin-top: 10px; font-size: 11px; }
    .dealer-profit p { margin: 6px 0 0; color: #065f46; font-size: 9px; }
    .dealer-profit .loss { color: #b91c1c; }
    .network-profit { margin-top: 14px; }
    .network-profit-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 10px; }
    .network-profit-table thead th { padding: 9px 12px; background: #f1f5f9; color: #334155; font-size: 9px; }
    .network-profit-table th:first-child { width: 29%; text-align: left; }
    .network-profit-table .right { text-align: right; }
    .network-profit-table td, .network-profit-table tbody th { padding: 10px 12px; border-top: 1px solid #e2e8f0; vertical-align: top; overflow-wrap: anywhere; }
    .network-profit-table tbody th { font-weight: 400; }
    .network-profit-table .participant-name { display: block; margin-top: 3px; color: #475569; font-size: 9px; }
    .network-profit-table .profit-total { font-weight: 700; }
    .network-profit-table .company-profit-row { background: #ecfdf5; }
    .network-profit-table .loss { color: #b91c1c; }
    .network-profit-table .profit-pending, .dealer-profit .profit-pending { color: #92400e; font-size: 9px; font-weight: 400; }
    .network-profit-notes { padding: 9px 12px; color: #475569; font-size: 8px; }
    .network-profit-notes p { margin: 0 0 4px; }
    .profitability { margin-top: 14px; }
    .profit-heading { padding: 13px; }
    .profit-heading strong { display: block; color: #172033; font-size: 11px; }
    .profit-heading small { display: block; margin-top: 3px; color: var(--report-text-color); font-size: 8px; font-weight: 400; }
    .profit-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 13px 30px; padding: 3px 13px 13px; }
    .profit-metric span { display: block; color: var(--report-text-color); font-size: 9px; }
    .profit-metric strong { display: block; margin-top: 3px; color: #172033; font-size: 10px; }
    .illustration-footer { margin: 14px 0 0; color: var(--report-text-color); font-size: 8px; }
  </style>
</head><body><main class="report">
  <header class="document-header">
    <div><h1>${t('Estimate')}</h1><div class="number-label">${t('Number')}</div><div class="estimate-number-row"><span class="estimate-number">${escapeHtml(estimate.number)}</span>${statusBadge}</div><div class="header-badges">${internalBadge}</div></div>
    <div class="logo-wrap${issuer ? ' with-attribution' : ''}">${logo}${issuer ? `<div class="platform-attribution">${t('Generated with Authentic Evolution')}</div>` : ''}</div>
    <div class="brand${issuer ? ' external-issuer' : ''}">${brandingName ? `<div class="brand-name">${escapeHtml(brandingName)}</div>` : ''}${issuer ? `<div class="brand-line">${t('Independent Distributor')}</div>` : ''}${brandingPhone ? `<div class="brand-line">${escapeHtml(brandingPhone)}</div>` : ''}${brandingEmail ? `<div class="brand-line">${escapeHtml(brandingEmail)}</div>` : ''}${brandingAddress ? `<div class="brand-line">${escapeHtml(brandingAddress)}</div>` : ''}${!issuer && branding?.website ? `<div class="brand-line">${escapeHtml(branding.website)}</div>` : ''}</div>
  </header>
  <section class="prepared-section">
    <div class="prepared-details"><div class="eyebrow">${t('Prepared for')}</div><div class="prepared-name">${escapeHtml(preparedFor)}</div>${projectName ? `<div class="project-name">${t('Project')}: ${escapeHtml(projectName)}</div>` : ''}</div>
    <div class="contact">${contactPhone ? `<div>${escapeHtml(contactPhone)}</div>` : ''}${contactEmail ? `<div>${escapeHtml(contactEmail)}</div>` : ''}${contactAddress ? `<div>${escapeHtml(contactAddress)}</div>` : ''}${installationSummary?.installationAddress ? `<div><strong>${t('Installation address')}:</strong> ${escapeHtml(Object.values(installationSummary.installationAddress).filter(Boolean).join(', '))}</div>` : ''}</div>
    <div class="dates"><div class="date-group"><div class="date-label">${t('Date')}</div><div class="date-value">${escapeHtml(formatDate(estimate.date, locale))}</div></div>${estimate.expiresAt && !estimate.promotionLockedAt && !estimateDiscountConfig(estimate.manualDiscount)?.lockedAt ? `<div class="date-group"><div class="date-label">${t('Valid through')}</div><div class="date-value">${escapeHtml(estimate.promotionExpiresAt ? new Date(estimate.expiresAt).toLocaleString(locale === 'es' ? 'es-US' : 'en-US') : formatDate(estimate.expiresAt, locale))}</div></div>` : ''}</div>
  </section>
  <section class="products-section"><div class="products-heading"><h2 class="section-heading">${t('Product Details')}</h2><div class="illustration-note">${t('Illustrations are visual references; written specifications govern.')}</div></div><div class="product-list">${productCards}</div></section>
  <section class="summary-section">${piecesBreakdownHtml}${projectSummaryHtml}</section>
</main></body></html>`;
  }
}
