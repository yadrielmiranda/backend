import puppeteer from 'puppeteer';
import type { AuthUser } from '@/auth/types/auth-user.type';
import type { NetworkSnapshot } from '@/dealer-network/dealer-network';
import { buildNetworkProfitBreakdown, type NetworkProfitBreakdown } from '@/common/network-profit-breakdown';
import type { EstimateWithRelations, PdfView } from '../estimates.service';
import { EstimatePdfHtmlBuilder } from './estimate-pdf-html.builder';
import { EstimatePdfService } from './estimate-pdf.service';

jest.mock('@/common/network-profit-breakdown', () => ({
  ...jest.requireActual('@/common/network-profit-breakdown'), buildNetworkProfitBreakdown: jest.fn(),
}));
jest.mock('puppeteer', () => ({ __esModule: true, default: { launch: jest.fn() } }));

const estimateFixture = () => ({
  id: 19, idUser: 3, number: 190919, name: 'Network example',
  date: new Date('2026-10-01T12:00:00Z'), customerFirstName: 'Sample', customerLastName: 'Customer',
  priceT: '1500.00', customerPriceT: '1700.00', taxRate: '0', customerTaxRate: '0',
  taxAmount: '0', customerTaxAmount: '0', totalPayable: '1500.00', customerTotalPayable: '1700.00',
  rateT: '1000.00', netProfitD: '200.00', dealerModeSnapshot: 'EXTERNAL',
  networkRootPriceT: '1200.00', networkSubdealerPriceT: '1300.00', networkBillingPriceT: '1500.00',
  user: { id: 3, firstName: 'Distributor', lastName: 'Example', role: { name: 'dealer' } },
  branding: { name: 'Company example' }, pieces: [], installationSummary: null,
  order: { saleSubtotal: '1500.00', rate: '1000.00', rateReal: '950.00' },
  dealerNetworkSnapshot: {
    version: 1, rootMode: 'INTERNAL', rootMarkup: '0.2', payerType: 'ACCOUNT_OWNER',
    billingIndex: 2, billingAccountId: 3, billingTaxRate: '0',
    payer: { name: 'Distributor Example', email: null, phone: null },
    nodes: [
      { id: 1, username: 'Grandparent dealer', level: 'DEALER', markup: '0', mode: 'INTERNAL' },
      { id: 2, username: 'Parent subdealer', level: 'SUBDEALER', markup: '0.1', mode: 'INTERNAL' },
      { id: 3, username: 'Owner distributor', level: 'DISTRIBUTOR', markup: '0.1', mode: 'EXTERNAL' },
    ],
    earningsPlan: { version: 2, planId: 1, name: 'Saved plan', revision: 1, basis: 'DEALER_MARKUP', percent: '100' },
    subdealerPlan: { mode: 'MARKUP', percent: '100' },
  },
  customerChargesSummary: {
    enabled: true, systemTotal: '2000.00', customerTotal: '2300.00',
    systemTotalIncomplete: false, customerTotalIncomplete: false, lines: [],
  },
}) as unknown as EstimateWithRelations;

const calculated = (amount: string) => ({ amount, status: 'CALCULATED' as const });
const breakdownFixture = (): NetworkProfitBreakdown => ({
  version: 1,
  members: [
    { userId: 3, username: 'Owner distributor', level: 'DISTRIBUTOR', mode: 'EXTERNAL', material: calculated('211.25'), services: calculated('300.00'), total: calculated('511.25') },
    { userId: 2, username: 'Parent subdealer', level: 'SUBDEALER', mode: 'INTERNAL', material: calculated('103.10'), services: calculated('0.00'), total: calculated('103.10') },
    { userId: 1, username: 'Grandparent dealer', level: 'DEALER', mode: 'INTERNAL', material: calculated('97.65'), services: calculated('0.00'), total: calculated('97.65') },
  ],
  company: { materialExpected: calculated('188.90'), materialReal: calculated('238.90'), installation: calculated('400.00'), expectedTotal: calculated('588.90') },
});

const breakdownHtml = (html: string) => html.match(/<section class="card network-profit[\s\S]*?<\/section>/)?.[0];
const mockBreakdown = jest.mocked(buildNetworkProfitBreakdown);

function realProfitEstimate() {
  const estimate = estimateFixture();
  const plan = { version: 2, planId: 1, name: 'Net material share', revision: 1, basis: 'REAL_PROFIT', percent: '50' };
  const network = estimate.dealerNetworkSnapshot as Record<string, unknown>;
  Object.assign(network, { earningsPlan: plan });
  estimate.dealerEarningsPlanSnapshot = plan;
  estimate.networkProfitBreakdown = breakdownFixture();
  return estimate;
}

function materialEstimate() {
  const estimate = estimateFixture();
  estimate.user.parentDealerId = 2;
  const network = estimate.dealerNetworkSnapshot as unknown as NetworkSnapshot;
  Object.assign(network, { billingIndex: 1, billingAccountId: 2 });
  Object.assign(network.nodes[0], { taxRate: '0.06' });
  Object.assign(network.nodes[1], { mode: 'EXTERNAL', taxRate: '0' });
  Object.assign(estimate, {
    networkBillingPriceT: '1300.00', taxRate: '0.07', taxAmount: '105.00', totalPayable: '1605.00',
    customerTaxRate: '0.07', customerTaxAmount: '119.00', customerTotalPayable: '1819.00',
    customerChargesSummary: null,
  });
  return estimate;
}

const plainText = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
function materialRows(html: string) {
  const table = html.match(/<table\b[^>]*>[\s\S]*?<\/table>/g)?.find(content =>
    /Material pricing|Precios de los materiales/.test(content));
  expect(table).toBeDefined();
  return [...table!.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map(row =>
    [...row[1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/g)].map(cell => plainText(cell[1])));
}

describe('Administrative PDF participant profit breakdown', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBreakdown.mockReturnValue(breakdownFixture());
  });

  it.each([
    { view: 'admin', role: 'admin', id: 99, parent: null, offset: 0 },
    { view: 'dealer_internal', role: 'dealer', id: 1, parent: null, offset: 0 },
    { view: 'dealer_internal', role: 'dealer', id: 2, parent: 1, offset: 1 },
    { view: 'dealer_internal', role: 'dealer', id: 3, parent: 2, offset: 2 },
  ] as const)('prices and taxes match each visible material column for $role $id in $view', ({ view, role, id, parent, offset }) => {
    const html = EstimatePdfHtmlBuilder.build(materialEstimate(), view, {}, id, role, false, 'en', parent);
    const labels = ['Dealer Grandparent dealer', 'Subdealer Parent subdealer', 'Distributor Owner distributor', 'Customer Sample Customer'].slice(offset);
    if (role === 'dealer') labels[0] = 'Your Cost';
    const amounts = ['$1,272.00', '$1,300.00', '$1,605.00', '$1,819.00'];
    expect(materialRows(html)).toEqual([
      ['Material pricing', ...labels],
      ['Material subtotal', ...['$1,200.00', '$1,300.00', '$1,500.00', '$1,700.00'].slice(offset)],
      ['Sales Tax', ...['$72.00 6.00%', '$0.00 0.00%', '$105.00 7.00%', '$119.00 7.00%'].slice(offset)],
      ['Material total', ...amounts.slice(offset)],
    ]);
    const totals = plainText(html.split('class="project-total keep-together"')[1]).split('Profit by participant')[0];
    expect(totals).toContain('Customer Project Total $1,819.00');
    expect(totals).toContain(id === 3 ? 'Your Project Cost $1,605.00' : 'Project cost · Owner distributor $1,605.00');
  });

  it.each(['en', 'es'] as const)('includes delivery in the named account project cost but leaves each material column intact (%s)', locale => {
    const estimate = materialEstimate();
    estimate.order = null;
    const render = () => EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 2, 'dealer', false, locale, 1);
    const before = materialRows(render());
    estimate.fulfillmentSummary = { choice: 'DELIVERY', deliveryTotal: '100.00' };
    const html = render();
    expect(materialRows(html)).toEqual(before);
    const totals = plainText(html);
    const cost = locale === 'es' ? 'Costo del proyecto con entrega' : 'Project Cost Including Delivery';
    const customer = locale === 'es' ? 'Total del proyecto para el cliente con entrega' : 'Customer Project Total Including Delivery';
    expect(totals).toContain(cost + ' · Owner distributor $1,705.00');
    expect(totals).toContain(customer + ' $1,919.00');
  });

  it('localizes the private price table and distinguishes an unknown past tax rate from zero', () => {
    const estimate = materialEstimate();
    const network = estimate.dealerNetworkSnapshot as unknown as NetworkSnapshot;
    delete network.nodes[0].taxRate;
    const rows = materialRows(EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 1, 'dealer', false, 'es', null));
    expect(rows[0][1]).toBe('Tu costo');
    expect(rows[2][1]).not.toMatch(/0\.00|\$/);
    expect(rows[2][2]).toBe('$0.00 0.00%');
    expect(rows[3][1]).toBe(rows[2][1]);
  });

  it('identifies the stored owner cost for an assisting dealer outside the saved sale', () => {
    const html = EstimatePdfHtmlBuilder.build(materialEstimate(), 'dealer_internal', {}, 88, 'dealer', false, 'en', null);
    const rows = materialRows(html);
    expect(rows[0]).toHaveLength(3);
    expect(rows[0][1]).toContain('Owner distributor');
    expect(rows[0].join(' ')).not.toMatch(/Your Cost|Grandparent dealer|Parent subdealer/);
    expect(rows.at(-1)).toEqual(['Material total', '$1,605.00', '$1,819.00']);
    const totals = plainText(html.split('class="project-total keep-together"')[1]);
    expect(totals).toContain('Project cost · Owner distributor $1,605.00');
    expect(totals).not.toContain('Your Project Cost');
  });

  it('prints promotions and additional material discounts in the applicable participant columns', () => {
    const estimate = materialEstimate();
    Object.assign(estimate, {
      originalPriceT: '1600.00',
      manualDiscount: { scope: 'MATERIAL', type: 'AMOUNT', value: '50', materialDiscountBasis: 'BEFORE_TAX' },
    });
    const rows = materialRows(EstimatePdfHtmlBuilder.build(estimate, 'admin', {}, 99, 'admin'));
    const byLabel = Object.fromEntries(rows.map(([label, ...cells]) => [label, cells]));
    const noDiscount = expect.stringMatching(/^(?:-|—|&mdash;)$/);
    expect(byLabel['Promotion discount']).toEqual([noDiscount, noDiscount, '-$100.00', noDiscount]);
    expect(byLabel['Additional discount']).toEqual([noDiscount, '-$50.00', noDiscount, noDiscount]);
    expect(byLabel['Material subtotal']).toEqual(['$1,200.00', '$1,250.00', '$1,500.00', '$1,700.00']);
    expect(byLabel['Material total']).toEqual(['$1,272.00', '$1,250.00', '$1,605.00', '$1,819.00']);
  });

  it('shows all saved participants separately and preserves the material financial summary', () => {
    const html = EstimatePdfHtmlBuilder.build(estimateFixture(), 'admin', {}, 99, 'admin');
    const table = breakdownHtml(html)!;
    expect(table).toContain('Profit by participant');
    expect(table).toContain('Owner distributor');
    expect(table).toContain('Parent subdealer');
    expect(table).toContain('Grandparent dealer');
    expect(table.indexOf('Owner distributor')).toBeLessThan(table.indexOf('Parent subdealer'));
    expect(table.indexOf('Parent subdealer')).toBeLessThan(table.indexOf('Grandparent dealer'));
    for (const amount of ['$211.25', '$511.25', '$103.10', '$97.65', '$188.90', '$400.00', '$588.90']) expect(table).toContain(amount);
    expect(table).toContain('Company');
    expect(table).toContain('Estimated');
    expect(table).toContain('Sales tax excluded.');
    expect(table).toContain('before card processing fees');
    expect(table).toContain('other service margins are not included');
    expect(html).toContain('Material financial summary');
    expect(html).not.toContain('<section class="dealer-profit');
    expect(mockBreakdown).toHaveBeenCalledTimes(1);
  });

  it('uses the server-built breakdown when the PDF estimate has reduced installation details', () => {
    const estimate = estimateFixture();
    estimate.networkProfitBreakdown = breakdownFixture();
    estimate.networkProfitBreakdown.company.installation = calculated('456.78');
    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin', {}, 99, 'admin');
    expect(breakdownHtml(html)).toContain('$456.78');
    expect(mockBreakdown).not.toHaveBeenCalled();
  });

  it.each([
    ['en', 'Provisional: material balance outstanding'],
    ['es', 'Provisional: saldo de materiales pendiente'],
  ] as const)('prints the selected company margin and the affected material rows in %s', (locale, notice) => {
    const estimate = estimateFixture();
    const breakdown = breakdownFixture();
    breakdown.members[2].materialProvisionalReason = 'MATERIAL_BALANCE';
    breakdown.company.materialExpected = calculated('-74.54');
    breakdown.company.material = calculated('74.53');
    breakdown.company.total = calculated('474.53');
    breakdown.company.materialProvisionalReason = 'MATERIAL_BALANCE';
    estimate.networkProfitBreakdown = breakdown;
    const table = breakdownHtml(EstimatePdfHtmlBuilder.build(estimate, 'admin', {}, 99, 'admin', false, locale))!;
    const rows = table.split('<tr');
    expect(rows.find(row => row.includes('Grandparent dealer'))).toContain(notice);
    expect(rows.find(row => row.includes('Owner distributor'))).not.toContain(notice);
    const company = rows.find(row => row.includes('company-profit-row'))!;
    expect(company).toContain('$74.53');
    expect(company).toContain('$474.53');
    expect(company).toContain(notice);
    expect(company).not.toContain('-$74.54');
  });

  it('shows a pending selected amount without falling back to its forecast or its provisional reason', () => {
    const estimate = estimateFixture();
    const breakdown = breakdownFixture();
    const pending = { amount: null, status: 'PENDING_REAL_COST' as const };
    breakdown.company.material = pending;
    breakdown.company.total = pending;
    breakdown.company.expectedMaterialProvisionalReason = 'MATERIAL_BALANCE';
    estimate.networkProfitBreakdown = breakdown;
    const company = breakdownHtml(EstimatePdfHtmlBuilder.build(estimate, 'admin', {}, 99, 'admin'))!.split('company-profit-row')[1];
    expect(company.match(/Pending real factory cost/g)).toHaveLength(2);
    expect(company).not.toContain('$188.90');
    expect(company).not.toContain('$588.90');
    expect(company).not.toContain('Provisional');
  });

  it.each(['operator', 'dealer', 'client', 'technician', undefined, ''])('does not expose the new breakdown to role %s, even in the admin view', (role) => {
    const estimate = estimateFixture();
    estimate.networkProfitBreakdown = breakdownFixture();
    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin', {}, 99, role);
    expect(breakdownHtml(html)).toBeUndefined();
    expect(html).not.toContain('Owner distributor');
    expect(mockBreakdown).not.toHaveBeenCalled();
    expect(html).toContain('<section class="dealer-profit');
  });

  it.each<PdfView>(['dealer_internal', 'dealer_public', 'dealer_public_total', 'client'])('keeps the %s report unchanged even when printed by an admin', (view) => {
    const estimate = estimateFixture();
    estimate.networkProfitBreakdown = breakdownFixture();
    const html = EstimatePdfHtmlBuilder.build(estimate, view, {}, 3, 'admin');
    expect(breakdownHtml(html)).toBeUndefined();
    expect(html).not.toContain('Grandparent dealer');
    expect(html).not.toContain('$588.90');
    expect(mockBreakdown).not.toHaveBeenCalled();
  });

  it.each([1, 2])('shows only the saved dealer branch for private PDF viewer %i', viewerId => {
    const estimate = estimateFixture();
    estimate.networkProfitBreakdown = breakdownFixture();
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, viewerId, 'dealer', false, 'en', viewerId === 1 ? null : 1);
    const table = breakdownHtml(html)!;
    expect(table).toContain('Owner distributor');
    expect(table).toContain('Parent subdealer');
    expect(table).toContain('$511.25');
    expect(table).toContain('$103.10');
    expect(table.includes('Grandparent dealer')).toBe(viewerId === 1);
    expect(html.includes('$97.65')).toBe(viewerId === 1);
    expect(html).not.toContain('<section class="dealer-profit');
    expect(html).not.toContain('<tr class="company-profit-row">');
    expect(html).not.toContain('Company totals include');
    expect(html).not.toContain('Material financial summary');
    expect(html).not.toContain('$588.90');
    expect(mockBreakdown).not.toHaveBeenCalled();
  });

  it.each(['74.53', '0.00', '-10.25'])('prints only the net company material amount %s for the network dealer with a real-profit plan', amount => {
    const estimate = realProfitEstimate();
    const company = estimate.networkProfitBreakdown!.company;
    company.materialReal = calculated(amount);
    company.material = calculated(amount);
    company.materialProvisionalReason = 'MATERIAL_BALANCE';
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 1, 'dealer', false, 'en', null);
    const row = breakdownHtml(html)!.match(/<tr class="company-material-row">[\s\S]*?<\/tr>/)?.[0];
    expect(row).toContain('Net material profit');
    const formatted = Number(amount).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    expect(row).toContain(formatted);
    expect(row?.match(/\$/g)).toHaveLength(1);
    expect(row).toContain('Provisional: material balance outstanding');
    expect(html).not.toContain('Company totals include');
    expect(html).not.toContain('Material financial summary');
    expect(row).not.toContain('$400.00');
    expect(row).not.toContain('$588.90');
  });

  it('prints the company material share for a directly assigned dealer and preserves their own profit card', () => {
    const estimate = realProfitEstimate();
    Object.assign(estimate, {
      dealerNetworkSnapshot: null, networkProfitBreakdown: null, dealerModeSnapshot: 'INTERNAL',
      materialProfits: { authenticRealProfit: '74.53', authenticExpectedProfit: '-74.54', materialProvisionalReason: 'MATERIAL_BALANCE' },
    });
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, estimate.idUser, 'dealer', false, 'es', null);
    expect(html).toContain('aria-label="Ganancia del distribuidor"');
    const row = html.match(/<section[^>]*company-material-row[\s\S]*?<\/section>/)?.[0];
    expect(row).toContain('Ganancia neta de la empresa por materiales');
    expect(row).toContain('$74.53');
    expect(row).toContain('Provisional: saldo de materiales pendiente');
    expect(row?.match(/\$/g)).toHaveLength(1);
    expect(breakdownHtml(html)).toBeUndefined();
  });

  it('preserves pending real cost on the company row without printing a forecast', () => {
    const estimate = realProfitEstimate();
    Object.assign(estimate.order!, { rateReal: null });
    estimate.networkProfitBreakdown!.company.materialReal = { amount: null, status: 'PENDING_REAL_COST' };
    const table = breakdownHtml(EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 1, 'dealer', false, 'en', null))!;
    const row = table.match(/<tr class="company-material-row">[\s\S]*?<\/tr>/)?.[0];
    expect(row).toContain('Earnings pending confirmation');
    expect(row).not.toContain('$');
  });

  it.each(['AVAILABLE_PROFIT', 'MARKUP'])('excludes the company row from a subdealer on %s and all dealer public PDFs', mode => {
    const estimate = realProfitEstimate();
    Object.assign(estimate.dealerNetworkSnapshot as object, { subdealerPlan: { mode, percent: '50' } });
    for (const [view, id] of [['dealer_internal', 2], ['dealer_internal', 3], ['dealer_internal', 99], ['dealer_public', 1], ['dealer_public_total', 1]] as const) {
      expect(EstimatePdfHtmlBuilder.build(estimate, view, {}, id, 'dealer', false, 'en', null)).not.toContain('company-material-row');
    }
  });

  it.each([51, undefined])('withholds company profit from the historical root when the current parent is %s', parentDealerId => {
    const estimate = realProfitEstimate();
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 1, 'dealer', false, 'en', parentDealerId);
    if (parentDealerId != null) {
      expect(html).not.toContain('Owner distributor');
      expect(html).not.toContain('Parent subdealer');
      expect(html).toContain('<section class="dealer-profit');
    }
    expect(html).not.toContain('company-material-row');
    Object.assign(estimate, { idUser: 1, dealerModeSnapshot: 'INTERNAL', dealerNetworkSnapshot: null, networkProfitBreakdown: null });
    const standalone = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 1, 'dealer', false, 'en', parentDealerId);
    expect(standalone).not.toContain('company-material-row');
  });

  it.each([
    [1, null, true],
    [2, 1, true],
    [3, 2, true],
    [3, 88, false],
    [3, undefined, false],
    [88, null, false],
  ] as const)('respects the saved dealer chain for customer line pricing: viewer %s, parent %s', (id, parent, allowed) => {
    const estimate = materialEstimate();
    Object.assign(estimate, { pieces: [{
      id: 1, qty: 2, price: '100.00', subtotal: '200.00',
      customerPrice: '987.65', customerSubtotal: '1975.30', dealerMarkup: '0.15',
    }] });
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, id, 'dealer', false, 'en', parent);
    const card = html.match(/<article class="product-card">[\s\S]*?<\/article>/)?.[0] ?? '';
    expect(card).toContain('$100.00');
    expect(card.includes('>Customer unit price<')).toBe(allowed);
    expect(card.includes('$987.65')).toBe(allowed);
    expect(card.includes('$1,975.30')).toBe(allowed);
  });

  it.each([null, 51])('uses the authenticated dealer parent in the private PDF service (%s)', async parentDealerId => {
    const page = { setContent: jest.fn(), emulateMediaType: jest.fn(), evaluate: jest.fn(), pdf: jest.fn().mockResolvedValue(Buffer.from('pdf')) };
    const browser = { newPage: jest.fn().mockResolvedValue(page), close: jest.fn() };
    jest.mocked(puppeteer.launch).mockResolvedValue(browser as never);
    const user: AuthUser = { id: 1, role: { name: 'dealer' }, parentDealerId };
    await new EstimatePdfService().generateEstimatePdfBuffer({ estimate: realProfitEstimate(), user, view: 'dealer_internal' });
    const html = page.setContent.mock.calls[0][0] as string;
    expect(html.includes('company-material-row')).toBe(parentDealerId === null);
  });

  it.each(['admin', 'operator'] as const)('uses the distributor perspective in the private PDF only for the administrator (%s)', async role => {
    const estimate = realProfitEstimate();
    estimate.user.parentDealerId = 2;
    const page = { setContent: jest.fn(), emulateMediaType: jest.fn(), evaluate: jest.fn(), pdf: jest.fn().mockResolvedValue(Buffer.from('pdf')) };
    const browser = { newPage: jest.fn().mockResolvedValue(page), close: jest.fn() };
    jest.mocked(puppeteer.launch).mockResolvedValue(browser as never);
    await new EstimatePdfService().generateEstimatePdfBuffer({ estimate, user: { id: 99, role: { name: role } }, view: 'dealer_internal' });
    const html = page.setContent.mock.calls[0][0] as string;
    if (role === 'admin') {
      const ownerHtml = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 3, 'dealer', true, 'en', 2);
      const previewRows = materialRows(html);
      expect(previewRows[0]).toEqual(['Material pricing', 'Distributor Owner distributor', 'Customer Sample Customer']);
      expect(materialRows(ownerHtml)[0][1]).toBe('Your Cost');
      expect(previewRows.slice(1)).toEqual(materialRows(ownerHtml).slice(1));
    } else {
      expect(html).toBe(EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 99, 'operator', true, 'en'));
    }
    expect(html.includes('$211.25')).toBe(role === 'admin');
    expect(html).not.toContain('Parent subdealer');
    expect(html).not.toContain('company-material-row');
  });

  it('preserves generic private pending labels and only includes an available material amount', () => {
    const estimate = estimateFixture();
    const report = breakdownFixture();
    report.members[1].material = { status: 'PENDING_COST', amount: '999.99' };
    report.members[1].materialProvisionalReason = 'PROCESSING_COST';
    estimate.networkProfitBreakdown = report;
    const table = breakdownHtml(EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 1, 'dealer', false, 'en', null))!;
    expect(table).toContain('Earnings pending confirmation');
    expect(table).toContain('Provisional');
    expect(table).not.toMatch(/processing (fee pending|cost)|factory cost|999\.99/);
  });

  it('preserves the single owner earnings card and omits financial cards for a dealer outside the saved branch', () => {
    const estimate = estimateFixture();
    estimate.networkProfitBreakdown = breakdownFixture();
    const own = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 3, 'dealer');
    expect(breakdownHtml(own)).toBeUndefined();
    expect(own).toContain('<section class="dealer-profit');
    expect(own).toContain('$511.25');
    expect(own).toContain('$211.25');
    expect(own).not.toContain('Grandparent dealer');
    const outsider = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 99, 'dealer');
    expect(breakdownHtml(outsider)).toBeUndefined();
    expect(outsider).not.toContain('<section class="dealer-profit');
    expect(outsider).not.toContain('Parent subdealer');
    estimate.networkProfitBreakdown.members = [];
    expect(EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 3, 'dealer')).not.toContain('<section class="dealer-profit');
  });

  it.each<PdfView>(['dealer_public', 'dealer_public_total'])('omits participant earnings from a dealer-generated %s PDF', view => {
    const estimate = estimateFixture();
    estimate.networkProfitBreakdown = breakdownFixture();
    const html = EstimatePdfHtmlBuilder.build(estimate, view, {}, 1, 'dealer');
    expect(breakdownHtml(html)).toBeUndefined();
    expect(html).not.toContain('Owner distributor');
    expect(html).not.toContain('$97.65');
    expect(mockBreakdown).not.toHaveBeenCalled();
  });

  it.each(['dealer_public', 'dealer_public_total'] as const)('keeps the entire %s document independent of private material columns', view => {
    const estimate = materialEstimate();
    const original = EstimatePdfHtmlBuilder.build(estimate, view, {}, 99, 'admin', true, 'en');
    const network = estimate.dealerNetworkSnapshot as unknown as NetworkSnapshot;
    Object.assign(network.nodes[0], { username: 'Private account', taxRate: '0.095' });
    Object.assign(estimate, { networkRootPriceT: '743.21', networkSubdealerPriceT: '825.99' });
    expect(EstimatePdfHtmlBuilder.build(estimate, view, {}, 1, 'dealer', true, 'en', null)).toBe(original);
  });

  it('preserves legacy earnings cards if there is no participant breakdown', () => {
    mockBreakdown.mockReturnValue(null);
    const html = EstimatePdfHtmlBuilder.build(estimateFixture(), 'admin', {}, 99, 'admin');
    expect(breakdownHtml(html)).toBeUndefined();
    expect(html).toContain('<section class="dealer-profit');
    expect(html).toContain('Subdealer material earnings');
  });

  it('escapes participant names and distinguishes pending amounts, losses and actual zero', () => {
    const report = breakdownFixture();
    report.members[0].username = '<script>alert("x")</script> & Company';
    report.members[0].material = { amount: null, status: 'PENDING_REVIEW' };
    report.members[0].total = { amount: null, status: 'PENDING_REVIEW' };
    report.members[1].material = { amount: null, status: 'PENDING_REAL_COST' };
    report.members[1].total = { amount: null, status: 'PENDING_REAL_COST' };
    report.members[2].material = calculated('-12.50');
    report.members[2].total = calculated('-12.50');
    report.company.materialExpected = { amount: null, status: 'PENDING_COST' };
    report.company.expectedTotal = { amount: null, status: 'PENDING_COST' };
    mockBreakdown.mockReturnValue(report);
    const table = breakdownHtml(EstimatePdfHtmlBuilder.build(estimateFixture(), 'admin', {}, 99, 'admin'))!;
    expect(table).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Company');
    expect(table).not.toContain('<script>');
    expect(table).toContain('Pending review');
    expect(table).toContain('Pending real factory cost');
    expect(table).toContain('Pending processing cost confirmation');
    expect(table).toContain('<span class="loss">-$12.50</span>');
    expect(table).toContain('<span>$0.00</span>');
  });

  it.each(['admin', 'operator'] as const)('passes the authenticated %s role into the builder without changing existing PDF access', async (role) => {
    const page = { setContent: jest.fn(), emulateMediaType: jest.fn(), evaluate: jest.fn(), pdf: jest.fn().mockResolvedValue(Buffer.from('pdf')) };
    const browser = { newPage: jest.fn().mockResolvedValue(page), close: jest.fn() };
    jest.mocked(puppeteer.launch).mockResolvedValue(browser as never);
    const build = jest.spyOn(EstimatePdfHtmlBuilder, 'build');
    const estimate = estimateFixture();
    const user: AuthUser = { id: 99, role: { name: role } };
    const service = new EstimatePdfService();
    await expect(service.generateEstimatePdfBuffer({ estimate, user, view: 'admin' })).resolves.toEqual(Buffer.from('pdf'));
    expect(build.mock.calls[0].slice(0, 5)).toEqual([estimate, 'admin', {}, 99, role]);
    expect(page.pdf.mock.calls[0][0].footerTemplate).toContain('This estimate is issued by Distributor Example, an independent distributor.');
    expect(page.pdf.mock.calls[0][0].footerTemplate).toContain('href="http://www.authenticevolutionco.com"');
    const html = page.setContent.mock.calls[0][0] as string;
    expect(Boolean(breakdownHtml(html))).toBe(role === 'admin');
    expect(browser.close).toHaveBeenCalledTimes(1);
    build.mockRestore();
  });

  it.each(['dealer', 'client', 'technician'] as const)('continues rejecting an admin PDF requested by %s', async (role) => {
    const service = new EstimatePdfService();
    await expect(service.generateEstimatePdfBuffer({ estimate: estimateFixture(), user: { id: 3, role: { name: role } }, view: 'admin' })).rejects.toThrow(/not allowed/);
    expect(puppeteer.launch).not.toHaveBeenCalled();
  });
});
