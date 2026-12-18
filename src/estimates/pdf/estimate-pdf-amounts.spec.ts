import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { buildMaterialEarningsReport } from '@/referrals/referral-report';
import { calculateEstimateDiscount } from '../discounts/estimate-discount';
import type { EstimateWithRelations } from '../estimates.service';
import { buildPublicEstimateData } from '../public-share/public-estimate-data';
import { withPublicReportAmounts } from '../public-share/public-report-amounts';
import { EstimatePdfHtmlBuilder } from './estimate-pdf-html.builder';
import { estimatePdfText } from './estimate-pdf-language';

const admin = { id: 1, role: { name: 'admin' as const } };
const booked = { saleSubtotal: '950.00', rate: '625.00', rateReal: '612.00' };
const customerViews = ['dealer_public', 'dealer_public_total'] as const;

function fixture(mode: 'DIRECT' | 'EXTERNAL' | 'INTERNAL', order: typeof booked | null = null, cost = '0.00') {
  const estimate = {
    id: 9, number: 100009, name: 'Windows', date: new Date('2026-10-01'), pieces: [],
    idUser: 7, user: { id: 7, role: { name: mode === 'DIRECT' ? 'client' : 'dealer' } },
    dealerModeSnapshot: mode === 'DIRECT' ? null : mode,
    dealerEarningsPlanSnapshot: { version: 2, planId: 1, name: 'Sales', revision: 1, basis: 'DEALER_MARKUP', percent: '50' },
    priceT: '1000.00', taxRate: '0', taxAmount: '0', totalPayable: '1000.00', rateT: '589.11',
    customerPriceT: '1300.00', customerTaxRate: '0', customerTaxAmount: '0', customerTotalPayable: '1300.00',
    manualDiscount: { scope: 'MATERIAL', type: 'AMOUNT', value: '100' },
    order, materialProcessingCost: cost,
  };
  return {
    ...estimate, manualDiscountSummary: calculateEstimateDiscount(estimate), ...buildMaterialEarningsReport(estimate),
  } as unknown as EstimateWithRelations;
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const usd = (value: number) => value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

function networkFixture(mode: 'INTERNAL' | 'EXTERNAL') {
  const estimate = fixture(mode);
  const internal = mode === 'INTERNAL';
  const levels = internal ? ['DEALER', 'SUBDEALER'] : ['DEALER', 'SUBDEALER', 'DISTRIBUTOR'];
  Object.assign(estimate, {
    networkRootPriceT: '750', networkSubdealerPriceT: internal ? '1000' : '850',
    networkBillingPriceT: internal ? '1300' : '750',
    dealerNetworkSnapshot: {
      version: 1, rootMode: mode, billingIndex: internal ? 2 : 0, billingTaxRate: '0',
      billingAccountId: internal ? estimate.idUser : 5, payerType: internal ? 'CUSTOMER' : 'ACCOUNT_OWNER',
      nodes: levels.map((level, i) => ({ id: i === levels.length - 1 ? estimate.idUser : 5 + i, level, mode, taxRate: '0' })),
      earningsPlan: internal ? estimate.dealerEarningsPlanSnapshot : null,
      subdealerPlan: internal ? { mode: 'MARKUP', percent: '100' } : null,
    },
  });
  estimate.manualDiscountSummary = calculateEstimateDiscount(estimate);
  return Object.assign(estimate, buildMaterialEarningsReport(estimate));
}

describe.each(['en', 'es'] as const)('View Details and the estimate PDF (%s)', locale => {
  const t = estimatePdfText(locale);
  describe.each(['DIRECT', 'EXTERNAL', 'INTERNAL'] as const)('%s sale', mode => {
    const internal = mode === 'INTERNAL';
    function checkEstimate(estimate: EstimateWithRelations) {
      const response = presentApiResponse(estimate, admin, true);
      const details = response.reportAmounts.company;
      expect(details).toEqual({
        materialSaleSubtotal: internal ? 1200 : 900,
        factoryRate: 589.11,
        estimatedCompanyProfit: internal ? 610.89 : 310.89,
      });
      const pdf = text(EstimatePdfHtmlBuilder.build(estimate, 'admin', {}, admin.id, admin.role.name, true, locale));
      expect(pdf).toContain(`${t('Material sale subtotal')} ${usd(details.materialSaleSubtotal)}`);
      expect(pdf).toContain(`${t(internal ? 'App base price (before markups)' : 'Estimated factory cost')} ${usd(details.factoryRate)}`);
      expect(pdf).toContain(`${t(internal ? 'Expected material profit' : 'Estimated material profit')} ${usd(details.estimatedCompanyProfit)}`);
      return { response, pdf };
    }

    it('uses the discounted estimate for the payer before the order exists', () => {
      checkEstimate(fixture(mode));
    });

    it.each(['0.00', '12.34'])('keeps the estimate separate from booked profits with processing cost %s', cost => {
      const { response, pdf } = checkEstimate(fixture(mode, booked, cost));
      if (!internal && cost === '0.00') {
        expect(response.materialProfits).toBeNull();
        expect(pdf).not.toContain(t('Gross real material profit'));
        return;
      }
      // The order sold for $950 with a $612 real factory cost.
      const net = cost === '0.00' ? '338.00' : '325.66';
      expect(response.materialProfits).toMatchObject({ realProfit: '338.00', processingCost: cost, netRealProfit: net });
      expect(pdf).toContain(`${t('Gross real material profit')} $338.00`);
      expect(pdf).toContain(`${t('Net real material profit')} $${net}`);
    });
  });

  it.each(['client', 'dealer'] as const)('keeps company amounts out of the %s report', role => {
    const estimate = fixture(role === 'client' ? 'DIRECT' : 'EXTERNAL', booked, '12.34');
    const viewer = { id: estimate.idUser, role: { name: role }, parentDealerId: null };
    const details = presentApiResponse(estimate, viewer, true).reportAmounts;
    expect(details).not.toHaveProperty('company');
    const view = role === 'client' ? 'client' : 'dealer_internal';
    const pdf = text(EstimatePdfHtmlBuilder.build(estimate, view, {}, viewer.id, role, true, locale));
    const cost = role === 'client' ? details.internalProjectTotal : details.ownerProjectTotal;
    expect(cost).toBe(900);
    expect(pdf).toContain(`${t(role === 'client' ? 'Project Total' : 'Your Project Cost')} ${usd(cost)}`);
    expect(pdf).not.toContain(t('Material financial summary'));
    expect(pdf).not.toMatch(/\$(?:625|325|612)\.00/);
  });

  it.each(customerViews)('excludes private prices and discounts from %s', view => {
    const estimate = fixture('EXTERNAL', booked, '12.34');
    const pricingMode = view === 'dealer_public' ? 'detailed' : 'total';
    const shared = presentApiResponse(withPublicReportAmounts(buildPublicEstimateData(estimate, null, [], pricingMode)));
    const total = shared.reportAmounts?.customerProjectTotal ?? shared.publicProjectTotal;
    expect(total).toBe(1300);
    const pdf = text(EstimatePdfHtmlBuilder.build(estimate, view, {}, estimate.idUser, 'dealer', true, locale));
    expect(pdf).toContain(`${t('Project Total')} ${usd(total)}`);
    expect(pdf).not.toContain(t('Additional discount'));
    expect(pdf).not.toContain(t('Dealer Profit'));
    expect(pdf).not.toMatch(/\$(?:1,000|900|950|625|325|100)\.00/);
  });

  describe.each(['INTERNAL', 'EXTERNAL'] as const)('%s dealer network', mode => {
    it.each(['admin', 'operator'] as const)('uses the quoted billing price for the %s report', role => {
      const estimate = Object.assign(networkFixture(mode), { order: booked });
      const viewer = { id: 99, role: { name: role } };
      const details = presentApiResponse(estimate, viewer, true).reportAmounts.company;
      const internal = mode === 'INTERNAL';
      expect(details).toEqual({
        materialSaleSubtotal: internal ? 1200 : 650, factoryRate: 589.11,
        estimatedCompanyProfit: internal ? 610.89 : 60.89,
      });
      const pdf = text(EstimatePdfHtmlBuilder.build(estimate, 'admin', {}, viewer.id, role, true, locale));
      expect(pdf).toContain(`${t('Material sale subtotal')} ${usd(details.materialSaleSubtotal)}`);
      expect(pdf).toContain(`${t(internal ? 'Expected material profit' : 'Estimated material profit')} ${usd(details.estimatedCompanyProfit)}`);
    });

    it('keeps the company summary private for every dealer level', () => {
      const estimate = networkFixture(mode);
      const members = mode === 'INTERNAL' ? [5, 7] : [5, 6, 7];
      members.forEach((id, index) => {
        const viewer = { id, parentDealerId: members[index - 1] ?? null, role: { name: 'dealer' as const } };
        expect(presentApiResponse(estimate, viewer, true).reportAmounts).not.toHaveProperty('company');
        const pdf = text(EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, id, 'dealer', true, locale, viewer.parentDealerId));
        expect(pdf).not.toContain(t('Material financial summary'));
        expect(pdf).not.toContain('$589.11');
      });
    });
  });

  it('keeps the internal dealer quote separate from processing and a pending factory cost', () => {
    const estimate = Object.assign(fixture('INTERNAL'), {
      customerPriceT: '7925.67', customerTotalPayable: '7925.67', rateT: '6891.90',
      manualDiscount: null, manualDiscountSummary: null, materialProcessingCost: '4.77',
      order: { ...booked, rateReal: null },
    });
    Object.assign(estimate, buildMaterialEarningsReport(estimate));
    const details = presentApiResponse(estimate, admin, true);
    expect(details.reportAmounts.company).toEqual({
      materialSaleSubtotal: 7925.67, factoryRate: 6891.9, estimatedCompanyProfit: 1033.77,
    });
    expect(details.materialProfits).toMatchObject({ realProfit: null, processingCost: '4.77' });
    const pdf = text(EstimatePdfHtmlBuilder.build(estimate, 'admin', {}, admin.id, admin.role.name, true, locale));
    expect(pdf).toContain(`${t('Material sale subtotal')} $7,925.67`);
    expect(pdf).toContain(`${t('App base price (before markups)')} $6,891.90`);
    expect(pdf).toContain(`${t('Expected material profit')} $1,033.77`);
    expect(pdf).toContain(`${t('Material processing cost')} $4.77`);
    expect(pdf).toContain(`${t('Gross real material profit')} ${t('Pending real factory cost')}`);
  });
});
