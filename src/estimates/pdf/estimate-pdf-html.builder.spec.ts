import type { EstimateWithRelations } from '../estimates.service';
import { EstimatePdfHtmlBuilder } from './estimate-pdf-html.builder';

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

const estimateFixture = (installationIncluded = true) =>
  ({
    id: 9,
    number: 190918,
    name: 'Replacement windows',
    date: new Date('2026-08-18T12:00:00.000Z'),
    expiresAt: new Date('2026-09-17T12:00:00.000Z'),
    customerFirstName: 'Ada',
    customerLastName: 'Lovelace',
    customerEmail: 'customer@example.com',
    customerPhone: '+1 305 555 0123',
    customerStreet: '100 Main Street',
    customerCity: 'Miami',
    customerState: 'FL',
    customerPostalCode: '33175',
    priceT: '227.78',
    taxRate: '0.07',
    taxAmount: '15.94',
    totalPayable: '243.72',
    customerPriceT: '261.95',
    customerTaxRate: '0.07',
    customerTaxAmount: '18.34',
    customerTotalPayable: '280.29',
    rateT: '198.07',
    netProfit: '29.71',
    netProfitD: '34.17',
    dealerModeSnapshot: 'EXTERNAL',
    dealerEarningsPlanSnapshot: { version: 2, planId: 1, name: 'Markup team', revision: 1, basis: 'DEALER_MARKUP', percent: '100' },
    ownerMarkupSnapshot: '0.15',
    status: { name: 'Active' },
    user: {
      firstName: 'Dealer',
      lastName: 'Owner',
      role: { name: 'dealer' },
    },
    branding: { name: 'Dealer Windows', brandingColor: '#2563EB' },
    companyBranding: { name: 'Configured Company' },
    pieces: [
      {
        id: 77,
        mark: 'F1',
        qty: 1,
        width: 35,
        height: 62,
        screen: true,
        prod: { name: 'Single Hung' },
        bran: { name: 'Eco Windows' },
        syst: { name: 'Series 100' },
        conf: { conf: 'Equal Lites' },
        fColor: { color: 'Bronze' },
        cryst: { glass: '3/16 + 3/16' },
        tin: { color: 'Clear' },
        coat: { name: 'None' },
        privacyOption: null,
        price: '227.78',
        subtotal: '227.78',
        customerPrice: '261.95',
        customerSubtotal: '261.95',
      },
    ],
    installationSummary: installationIncluded
      ? {
          status: 'REQUESTED',
          quoteStatus: 'DRAFT',
          installationAmount: '400.00',
          installationTotal: '525.00',
          additionalServices: [
            { serviceId: 22, name: 'Concrete Cutting', amount: '125.00' },
          ],
          permitIncluded: true,
          permitFee: '1000.00',
          cityFee: null,
        }
      : null,
  }) as unknown as EstimateWithRelations;

function withExternalDealerCustomerCharges(
  estimate = estimateFixture(),
): EstimateWithRelations {
  estimate.customerChargesSummary = {
    enabled: true,
    systemTotal: '1525.00',
    customerTotal: '2300.00',
    knownSystemMargin: '475.00',
    dealerCreatedTotal: '300.00',
    systemTotalIncomplete: true,
    customerTotalIncomplete: false,
    lines: [
      {
        id: 1,
        origin: 'SYSTEM',
        source: 'INSTALLATION',
        sourceKey: 'INSTALLATION',
        sourceRefId: null,
        description: 'Installation',
        systemAmount: '400.00',
        customerAmount: '650.00',
        pricingMode: 'FINAL',
        pricingValue: '650.0000',
        usedInCustomerQuote: true,
        needsReview: false,
        sortOrder: 10,
      },
      {
        id: 2,
        origin: 'SYSTEM',
        source: 'INSTALLATION_SERVICE',
        sourceKey: 'SERVICE:22',
        sourceRefId: 22,
        description: 'Concrete Cutting',
        systemAmount: '125.00',
        customerAmount: '175.00',
        pricingMode: 'AMOUNT',
        pricingValue: '50.0000',
        usedInCustomerQuote: true,
        needsReview: false,
        sortOrder: 100,
      },
      {
        id: 3,
        origin: 'SYSTEM',
        source: 'PERMIT',
        sourceKey: 'PERMIT',
        sourceRefId: null,
        description: 'Permit Fee',
        systemAmount: '1000.00',
        customerAmount: '1100.00',
        pricingMode: 'AMOUNT',
        pricingValue: '100.0000',
        usedInCustomerQuote: true,
        needsReview: false,
        sortOrder: 900,
      },
      {
        id: 4,
        origin: 'SYSTEM',
        source: 'CITY_FEE',
        sourceKey: 'CITY_FEE',
        sourceRefId: null,
        description: 'City Fee',
        systemAmount: null,
        customerAmount: '75.00',
        pricingMode: 'FINAL',
        pricingValue: '75.0000',
        usedInCustomerQuote: true,
        needsReview: false,
        sortOrder: 910,
      },
      {
        id: 5,
        origin: 'DEALER',
        source: 'CUSTOM',
        sourceKey: null,
        sourceRefId: null,
        description: 'Remove shutters',
        systemAmount: null,
        customerAmount: '300.00',
        pricingMode: 'FINAL',
        pricingValue: '300.0000',
        usedInCustomerQuote: true,
        needsReview: false,
        sortOrder: 1000,
      },
    ],
  };

  return estimate;
}

function internalServiceEarningsFixture(): EstimateWithRelations {
  const estimate = estimateFixture(false);
  return Object.assign(estimate, {
    idUser: 7, dealerModeSnapshot: 'INTERNAL', rateT: '1000', priceT: '1200', customerPriceT: '1500', netProfitD: '300',
    dealerEarningsPlanSnapshot: { version: 2, planId: 15, name: 'Sales team', revision: 1, basis: 'EXPECTED_PROFIT', percent: '20' },
    installationJob: { status: 'REQUESTED', quotes: [{ status: 'DRAFT', total: '1000' }] },
    installationSummary: { status: 'REQUESTED', quoteStatus: 'DRAFT', installationAmount: '1000.00', installationTotal: '1000.00',
      additionalServices: [], permitIncluded: false, permitFee: null, cityFee: null },
    customerChargesSummary: { enabled: true, systemTotal: '1000.00', customerTotal: '1600.00', knownSystemMargin: '600.00',
      dealerCreatedTotal: '0.00', systemTotalIncomplete: false, customerTotalIncomplete: false,
      lines: [{ id: 1, origin: 'SYSTEM', source: 'INSTALLATION', sourceKey: 'INSTALLATION', sourceRefId: null,
        description: 'Installation', systemAmount: '1000.00', customerAmount: '1600.00', pricingMode: 'AMOUNT', pricingValue: '600.0000',
        usedInCustomerQuote: true, needsReview: false, sortOrder: 10 }] },
  } as any);
}

describe('solid garage design output in PDFs', () => {
  const designPiece = (template: unknown) => ({
    idSyst: 33, idDesign: 7, idDesignColor: 8,
    designSnapshot: {
      version: 1, systemId: 33,
      design: { id: 7, name: 'Custom pattern', imageUrl: null, template },
      color: { id: 8, name: 'Custom finish', hexCode: '#875533' },
    },
    privacyOption: { name: 'Opaque option' },
    energySnapshot: { status: 'AVAILABLE', uFactor: '1.1', shgc: '0.2', vlt: '0.3' },
    dpPosPsf: '45', dpNegPsf: '-55',
  });

  it.each(['client', 'dealer_public', 'dealer_public_total', 'dealer_internal', 'admin'] as const)(
    'omits internal glass, privacy and energy information while retaining the design and DP in %s', (view) => {
      const estimate = estimateFixture(false);
      Object.assign(estimate.pieces[0], designPiece({ version: 1, columns: [1], rows: [0.5, 0.5], cells: [['slat'], ['slat']] }));
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      expect(html).not.toContain('Glass:');
      expect(html).not.toContain('3/16 + 3/16');
      expect(html).not.toContain('Privacy:');
      expect(html).not.toContain('Opaque option');
      expect(html).not.toContain('NFRC:');
      expect(html).not.toContain('Energy performance:');
      expect(html).toContain('Design: Custom pattern');
      expect(html).toContain('Design Color: Custom finish');
      expect(html).toContain('PSF: +45.0 / -55.0');
      expect(estimate.pieces[0].cryst?.glass).toBe('3/16 + 3/16');
    },
  );

  it.each([
    { version: 1, columns: [1], rows: [0.5, 0.5], cells: [['glass'], ['slat']] },
    undefined,
    { version: 1, columns: [1], rows: [1], cells: [] },
  ])('keeps glass details for mixed, missing or invalid templates: %p', (template) => {
    const estimate = estimateFixture(false);
    Object.assign(estimate.pieces[0], designPiece(template));
    const html = EstimatePdfHtmlBuilder.build(estimate, 'client');
    expect(html).toContain('Glass: 3/16 + 3/16 + Clear');
    expect(html).toContain('Privacy: Opaque option');
    expect(html).toContain('NFRC:');
  });
});

describe('Estimate PDF fulfillment totals', () => {
  const delivery = { choice: 'DELIVERY', deliveryTotal: '100.25' } as const;

  it.each(['dealer_internal', 'admin'] as const)('includes delivery once in both %s totals, outside tax, earnings and installments', view => {
    const estimate = Object.assign(estimateFixture(false), {
      paymentSchedule: { total: '243.72', rows: [{ title: 'Place order · 50% material', amount: '121.86', description: 'First payment' }] },
    });
    const html = EstimatePdfHtmlBuilder.build({ ...estimate, fulfillmentSummary: delivery }, view);
    const report = text(html);
    expect(report).toContain('Standard delivery $100.25');
    expect(report.match(/\$100\.25/g)).toHaveLength(1);
    expect(report).toContain('Customer Project Total Including Delivery $380.54');
    expect(report).toContain('Your Project Cost Including Delivery $343.97');
    expect(report).toContain('$15.94');
    expect(report).toContain('$18.34');
    expect(report).toContain('$121.86');
    expect(report).toContain('Payment Plan Total $243.72');
    const earnings = (body: string) => body.match(/<section class="dealer-profit[\s\S]*?<\/section>/)?.[0];
    expect(earnings(html)).toBeDefined();
    expect(earnings(html)).toBe(earnings(EstimatePdfHtmlBuilder.build(estimate, view)));
  });

  it.each(['en', 'es'] as const)('keeps the separate charge private in the customer total-only PDF (%s)', locale => {
    const es = locale === 'es';
    const estimate = Object.assign(estimateFixture(false), {
      dealerModeSnapshot: 'INTERNAL', fulfillmentSummary: delivery,
      paymentSchedule: { total: '280.29', rows: [{ title: 'Place order', amount: '280.29', description: 'First payment' }] },
    });
    const render = (view: 'dealer_public' | 'dealer_public_total' | 'client') =>
      text(EstimatePdfHtmlBuilder.build(estimate, view, {}, undefined, undefined, false, locale));
    const label = es ? 'Total del proyecto con entrega' : 'Project Total Including Delivery';
    const row = es ? 'Entrega estándar' : 'Standard delivery';
    const note = es ? 'La entrega se cobrará por separado cuando la orden esté lista para entrega.'
      : 'Delivery will be charged separately when the order is ready for delivery.';
    const detailed = render('dealer_public');
    const totalOnly = render('dealer_public_total');
    for (const report of [detailed, totalOnly]) {
      expect(report).toContain(label + ' $380.54');
      expect(report).toContain(note);
      expect(report).not.toContain('$343.97');
    }
    expect(detailed).toContain(row + ' $100.25');
    expect(detailed).toContain((es ? 'Total del plan de pagos' : 'Payment Plan Total') + ' $280.29');
    expect(totalOnly).not.toContain(es ? 'Plan de pagos' : 'Payment Schedule');
    expect(totalOnly).not.toContain(row);
    expect(totalOnly).not.toMatch(/\$100\.25|\$280\.29|\$261\.95|\$18\.34/);
    estimate.user.role.name = 'client';
    expect(render('client')).toContain(label + ' $343.97');
  });

  it.each(['en', 'es'] as const)('identifies pickup and included installation delivery without adding a fee (%s)', locale => {
    const es = locale === 'es';
    const render = (choice: 'PICKUP' | 'INSTALLATION') => text(EstimatePdfHtmlBuilder.build({
      ...estimateFixture(choice === 'INSTALLATION'), fulfillmentSummary: { choice, deliveryTotal: null },
    }, 'dealer_public', {}, undefined, undefined, false, locale));
    const pickup = render('PICKUP');
    expect(pickup).toContain(es ? 'Recogida en almacén Sin cargo de entrega' : 'Warehouse pickup No delivery charge');
    expect(pickup).toContain('$280.29');
    const installation = render('INSTALLATION');
    expect(installation).toContain(es ? 'Entrega incluida con la instalación' : 'Delivery included with installation');
    expect(installation).toContain('$1,805.29');
  });

  it('keeps legacy totals for orders, active installations and absent or invalid prices', () => {
    const render = (estimate: EstimateWithRelations) => EstimatePdfHtmlBuilder.build(estimate, 'dealer_public');
    const legacy = estimateFixture(false);
    for (const estimate of [estimateFixture(), Object.assign(estimateFixture(false), { order: { id: 1 } }),
      Object.assign(estimateFixture(false), { installationJob: { id: 1, status: 'REQUESTED' } })]) {
      expect(render({ ...estimate, fulfillmentSummary: delivery })).toBe(render(estimate));
    }
    for (const deliveryTotal of [null, '0.00', '-100.00', 'invalid']) {
      expect(render({ ...legacy, fulfillmentSummary: { ...delivery, deliveryTotal } })).toBe(render(legacy));
    }
  });
});

describe('EstimatePdfHtmlBuilder', () => {
  it.each(['en', 'es'] as const)('separates the deposit from advance permit credits on installation plans (%s)', locale => {
    const schedule = { installationCanceled: false, depositAppliesToInstallation: true, rows: [] };
    const estimate = Object.assign(estimateFixture(false), { paymentSchedule: schedule });
    const render = () => EstimatePdfHtmlBuilder.build(estimate, 'client', {}, undefined, undefined, false, locale);
    const html = render();
    expect(html).toContain(locale === 'es' ? 'primera cuota de instalación' : 'first installation installment');
    expect(html).toContain(locale === 'es' ? 'solo a las siguientes cuotas de instalación' : 'only to later installation installments');
    expect(html).toContain(locale === 'es' ? 'permiso pagado por adelantado se abona a la primera cuota de la orden'
      : 'permit fee paid in advance is credited toward the first order installment');
    expect(html).not.toContain(locale === 'es' ? 'El depósito de instalación y cualquier cargo' : 'The installation deposit and any permit fee');
    schedule.installationCanceled = true;
    expect(render()).not.toContain(locale === 'es' ? 'El depósito de instalación' : 'The installation deposit');
  });

  it.each(['en', 'es'] as const)('omits the deposit credit note only for a canceled installation (%s)', locale => {
    const schedule = { installationCanceled: false, rows: [{
      title: 'Place order · 100% material', description: 'Required to place the order with the manufacturer.', amount: '800.00',
    }] };
    const estimate = Object.assign(estimateFixture(false), { paymentSchedule: schedule });
    const render = () => EstimatePdfHtmlBuilder.build(estimate, 'client', {}, undefined, undefined, false, locale);
    const deposit = locale === 'es' ? 'El depósito de instalación' : 'The installation deposit';
    expect(render()).toContain(deposit);
    schedule.installationCanceled = true;
    const html = render();
    expect(html).not.toContain(deposit);
    expect(html).toContain('$800.00');
  });

  it('localizes the document and footer while preserving catalog values, free text and the customer price', () => {
    const estimate = withExternalDealerCustomerCharges();
    estimate.name = 'Material subtotal & Installation';
    const customCharge = estimate.customerChargesSummary!.lines.find(line => line.origin === 'DEALER')!;
    customCharge.description = 'Installation';
    const before = JSON.stringify(estimate);
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_public', {}, 1, 'admin', true, 'es');
    expect(html).toContain('<html lang="es">');
    expect(html).toContain('>Cotización</h1>');
    expect(html).toContain('Proyecto: Material subtotal &amp; Installation');
    expect(html).toContain('Subtotal de materiales');
    expect(html).toContain('Patrón de barras: Ninguno');
    expect(html).toContain('Medidas: 35 x 62 pulg');
    expect(html).toContain('Single Hung');
    expect(html).toContain('Eco Windows');
    expect(html).toContain('Concrete Cutting');
    expect(html).toContain('<span>Instalación</span>');
    expect(html).toContain('<span>Installation</span>');
    expect(html).toContain('$650.00');
    expect(html).not.toContain('$400.00');
    expect(html).not.toContain('Tu costo');
    expect(html).toContain('>Activa</span>');
    const footer = EstimatePdfHtmlBuilder.buildFooterTemplate(estimate, 'dealer_public', true, 'es');
    expect(footer).toContain('Página <span class="pageNumber"></span> de ');
    expect(footer).toContain('septiembre');
    expect(footer).toContain('Gracias por su preferencia.');
    expect(JSON.stringify(estimate)).toBe(before);
  });

  it('localizes generated payment milestones and clarification messages with their original amounts', () => {
    const estimate = Object.assign(estimateFixture(false), {
      paymentSchedule: {
        provisional: true,
        rows: [{
          title: 'Place order · 50% material',
          description: 'Required to place the order with the manufacturer.',
          amount: '121.86',
        }],
      },
    });
    const html = EstimatePdfHtmlBuilder.build(estimate, 'client', {}, undefined, undefined, false, 'es');
    expect(html).toContain('Realizar la orden · 50% de los materiales');
    expect(html).toContain('Se requiere este pago para realizar la orden con el fabricante.');
    expect(html).toContain('Los importes son preliminares');
    expect(html).toContain('$121.86');
  });

  it('shows customer, branding and installation details in their respective addresses', () => {
    const estimate = estimateFixture();
    estimate.customerAddressLine2 = 'Suite 401';
    estimate.branding = { ...estimate.branding, type: 'DEALER', street: '200 Brand St', addressLine2: 'Office 9' } as any;
    estimate.installationSummary!.installationAddress = { street: '987 Work Site', addressLine2: 'Rear entrance', city: 'Miami', state: 'FL', postalCode: '33101' };
    const html = EstimatePdfHtmlBuilder.build(estimate, 'client');
    expect(html).toContain('100 Main Street, Suite 401, Miami');
    expect(html).toContain('200 Brand St, Office 9');
    expect(html).toContain('987 Work Site, Rear entrance, Miami');
  });

  it('does not borrow the account unit when the customer street has no optional detail', () => {
    const estimate = estimateFixture();
    estimate.user = { ...estimate.user, role: { name: 'client' }, street: '400 Owner St', addressLine2: 'Owner apartment 7' } as any;
    estimate.customerAddressLine2 = null;
    const html = EstimatePdfHtmlBuilder.build(estimate, 'client');
    expect(html).toContain('100 Main Street, Miami');
    expect(html).not.toContain('Owner apartment 7');
    estimate.customerStreet = null;
    expect(EstimatePdfHtmlBuilder.build(estimate, 'client')).toContain('400 Owner St, Owner apartment 7');
  });
  it('shows frozen energy values with a bold NFRC label below design pressures, without units or their internal source', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate.pieces[0], { dpPosPsf: '65', dpNegPsf: '-75' });
    (estimate.pieces[0] as any).energySnapshot = {
      status: 'AVAILABLE', uFactor: '1.062314', shgc: '0.278', vlt: '0.501',
      source: { file: 'C:/private/ratings.xlsx', notes: 'Internal import notes' },
    };
    const before = JSON.stringify(estimate.pieces[0]);
    for (const view of ['client', 'admin', 'dealer_internal', 'dealer_public', 'dealer_public_total'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      expect(html).toContain(
        '<div class="piece-detail">PSF: +65.0 / -75.0</div>' +
        '<div class="piece-detail"><strong>NFRC:</strong> U-factor: 1.062 | SHGC: 0.278 | VLT: 0.501</div>',
      );
      expect(html).not.toContain('Btu/');
      expect(html).not.toContain('ratings.xlsx');
      expect(html).not.toContain('Internal import notes');
    }
    expect(JSON.stringify(estimate.pieces[0])).toBe(before);
  });

  it('marks absent, incomplete and ambiguous energy values unavailable without inventing zeroes', () => {
    const estimate = estimateFixture(false);
    for (const snapshot of [null, { status: 'UNAVAILABLE' }, { status: 'AMBIGUOUS' },
      { status: 'AVAILABLE', uFactor: '1.062', shgc: '0.278', vlt: null }]) {
      (estimate.pieces[0] as any).energySnapshot = snapshot;
      const html = EstimatePdfHtmlBuilder.build(estimate, 'client');
      expect(html).toContain('Energy performance: Data unavailable');
      expect(html).not.toContain('U-factor:');
    }
  });

  it('omits energy values for linear materials and not-applicable snapshots', () => {
    const estimate = estimateFixture(false);
    (estimate.pieces[0] as any).energySnapshot = { status: 'NOT_APPLICABLE' };
    expect(EstimatePdfHtmlBuilder.build(estimate, 'client')).not.toContain('Energy performance:');
    (estimate.pieces[0] as any).energySnapshot = null;
    (estimate.pieces[0] as any).prod.kind = 'LINEAR_MATERIAL';
    expect(EstimatePdfHtmlBuilder.build(estimate, 'client')).not.toContain('Energy performance:');
  });

  it('adds only the internal dealer own service increases to material plan earnings, without reducing them for company discounts', () => {
    const estimate = internalServiceEarningsFixture();
    Object.assign(estimate, { manualDiscount: { scope: 'INSTALLATION', type: 'AMOUNT', value: '100' } });
    const before = JSON.stringify(estimate);
    for (const view of ['admin', 'dealer_internal'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view, {}, 7);
      const card = html.match(/<section class="dealer-profit[\s\S]*?<\/section>/)?.[0];
      expect(card).toContain('aria-label="Dealer Profit"');
      expect(card).toContain('class="dealer-profit-total">$700.00');
      expect(card).toContain('Material: <strong>$100.00</strong>');
      expect(card).toContain('Installation &amp; services: <strong>$600.00</strong>');
      expect(card).toContain('Installation &amp; services shown before card processing fees.');
      expect(card).not.toContain('$900.00');
    }
    expect(JSON.stringify(estimate)).toBe(before);
    for (const view of ['dealer_public', 'dealer_public_total', 'client'] as const) {
      expect(EstimatePdfHtmlBuilder.build(estimate, view)).not.toContain('aria-label="Dealer Profit"');
    }
  });

  it('keeps the project earnings total pending while preserving a known service increase', () => {
    const estimate = internalServiceEarningsFixture();
    (estimate.dealerEarningsPlanSnapshot as any).basis = 'REAL_PROFIT';
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 7);
    const card = html.match(/<section class="dealer-profit[\s\S]*?<\/section>/)?.[0];
    expect(card).toContain('class="dealer-profit-total">Earnings pending confirmation');
    expect(card).toContain('Material: <strong>Pending real factory cost</strong>');
    expect(card).toContain('Installation &amp; services: <strong>$600.00</strong>');
  });

  it.each(['missing', 'incomplete', 'review'])('keeps uncertain %s service earnings pending instead of inventing a total', state => {
    const estimate = internalServiceEarningsFixture();
    if (state === 'missing') estimate.customerChargesSummary = null;
    else if (state === 'incomplete') estimate.customerChargesSummary!.customerTotalIncomplete = true;
    else estimate.customerChargesSummary!.lines[0].needsReview = true;
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 7);
    const card = html.match(/<section class="dealer-profit[\s\S]*?<\/section>/)?.[0];
    expect(card).toContain('class="dealer-profit-total">Earnings pending confirmation');
    expect(card).toContain('Material: <strong>$100.00</strong>');
    expect(card).toContain('Installation &amp; services: <strong>Pending confirmation</strong>');
    expect(card).not.toContain('$700.00');
  });

  it('attributes service increases only to the internal subdealer owner, including the separate admin card', () => {
    const estimate = internalServiceEarningsFixture();
    const plan = estimate.dealerEarningsPlanSnapshot;
    Object.assign(estimate, { idUser: 2, networkBillingPriceT: '1500', networkRootPriceT: '1200', networkSubdealerPriceT: '1300',
      dealerNetworkSnapshot: { version: 1, rootMode: 'INTERNAL', rootMarkup: '0.2',
        nodes: [{ id: 1, username: 'root', level: 'DEALER', markup: '0', mode: 'INTERNAL' },
          { id: 2, username: 'owner', level: 'SUBDEALER', markup: '0.1', mode: 'INTERNAL' }],
        payerType: 'CUSTOMER', billingIndex: 2, billingAccountId: 2, billingTaxRate: '0',
        payer: { name: 'Customer', email: null, phone: null }, earningsPlan: plan,
        subdealerPlan: { mode: 'AVAILABLE_PROFIT', percent: '40' } } });
    const root = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 1);
    const rootCard = root.match(/<section class="dealer-profit[\s\S]*?<\/section>/)?.[0];
    expect(rootCard).toContain('Dealer material earnings');
    expect(rootCard).toContain('class="dealer-profit-total">$60.00');
    expect(rootCard).not.toContain('$600.00');
    const owner = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, 2);
    const ownerCard = owner.match(/<section class="dealer-profit[\s\S]*?<\/section>/)?.[0];
    expect(ownerCard).toContain('class="dealer-profit-total">$640.00');
    expect(ownerCard).toContain('Material: <strong>$40.00</strong>');
    expect(ownerCard).toContain('Installation &amp; services: <strong>$600.00</strong>');
    const admin = EstimatePdfHtmlBuilder.build(estimate, 'admin', {}, 99);
    const cards = admin.match(/<section class="dealer-profit[\s\S]*?<\/section>/g)!;
    expect(cards[0]).toContain('Dealer material earnings');
    expect(cards[0]).not.toContain('$600.00');
    expect(cards[1]).toContain('Subdealer Profit');
    expect(cards[1]).toContain('class="dealer-profit-total">$640.00');
    expect(cards.filter(card => card.includes('Installation &amp; services:'))).toHaveLength(1);
  });

  it('includes internal dealer customer charges and applies the installation discount once in PDF totals', () => {
    const estimate = withExternalDealerCustomerCharges();
    Object.assign(estimate, {
      dealerModeSnapshot: 'INTERNAL',
      manualDiscount: { scope: 'INSTALLATION', type: 'AMOUNT', value: '50' },
      installationJob: {
        status: 'REQUESTED', quotes: [{ status: 'DRAFT', total: '525' }],
        permit: { permitFeeSnapshot: '1000', cityFee: null },
      },
    });
    for (const view of ['admin', 'dealer_internal', 'dealer_public', 'dealer_public_total'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      expect(html).toContain('$2,530.29');
      expect(html).not.toContain('$2,580.29');
      if (view !== 'dealer_public_total') {
        expect(html).toContain('Remove shutters');
        expect(html).toContain('−$50.00');
        expect(html).toContain('$2,250.00');
      }
      if (view === 'admin' || view === 'dealer_internal') {
        expect(html).toMatch(/Your Project Cost<\/span>\s*<span>\$1,768\.72/);
      }
    }
  });

  it('keeps the selected profile in a fixed-pattern specification without inventing lites', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate.pieces[0], {
      pieceMuntin: {
        pattern: { name: '8L', inputMode: 'PRESET', requiresLites: false, requiresType: true },
        type: { name: '1 in Flat-Flat' },
        panels: [],
      },
    });
    const html = EstimatePdfHtmlBuilder.build(estimate, 'client');
    expect(html).toContain('Grid: 8L · 1 in Flat-Flat');
    expect(html).not.toContain('Grid: 8L · 1 in Flat-Flat -');
  });

  it('shows a material total discount once with adjusted tax in client PDF', () => {
    const estimate = estimateFixture(false);
    estimate.dealerModeSnapshot = null;
    Object.assign(estimate, { priceT: '1000', taxAmount: '70', totalPayable: '1070',
      manualDiscount: { scope: 'MATERIAL', type: 'PERCENTAGE', value: '10' } });
    const html = EstimatePdfHtmlBuilder.build(estimate, 'client');
    expect(html).toContain('Subtotal after discount');
    expect(html).toContain('−$100.00');
    expect(html).toContain('$63.00');
    expect(html).toContain('$963.00');
    expect(html).not.toContain('−$107.00');
  });
  it('shows the exact $20 material discount and tax on $80.33 in the reported example', () => {
    const estimate = estimateFixture(false);
    estimate.dealerModeSnapshot = null;
    Object.assign(estimate, {
      priceT: '100.33', taxAmount: '7.02', totalPayable: '107.35',
      manualDiscount: { scope: 'MATERIAL', type: 'AMOUNT', value: '20' },
    });
    const html = EstimatePdfHtmlBuilder.build(estimate, 'client');
    expect(html).toContain('−$20.00');
    expect(html).toContain('$5.62');
    expect(html).toContain('$85.95');
    expect(html).not.toContain('−$18.69');
    expect(html).not.toContain('−$21.40');
  });

  it('shows separate material and installation discounts with their combined commercial total', () => {
    const estimate = estimateFixture();
    estimate.dealerModeSnapshot = null;
    estimate.user.role.name = 'client';
    Object.assign(estimate, {
      priceT: '1000', taxAmount: '70', totalPayable: '1070',
      manualDiscount: {
        scope: 'MULTIPLE',
        material: { type: 'PERCENTAGE', value: '10' },
        installation: { type: 'AMOUNT', value: '50' },
      },
      installationJob: {
        status: 'REQUESTED',
        quotes: [{ status: 'DRAFT', total: '525' }],
        permit: { permitFeeSnapshot: '1000', cityFee: null },
      },
    });
    const html = EstimatePdfHtmlBuilder.build(estimate, 'client');
    const summary = html.slice(html.indexOf('<section class="summary-section">'));
    expect(summary).toMatch(/Additional discount · Material<\/span>\s*<span>−\$100\.00/);
    expect(summary).toMatch(/Additional discount · Installation<\/span>\s*<span>−\$50\.00/);
    expect(summary).toMatch(/Total additional discount<\/span>\s*<span>−\$150\.00/);
    expect(summary).toContain('$63.00');
    expect(summary).toContain('$963.00');
    expect(summary).toContain('$475.00');
    expect(summary).toContain('$2,438.00');
    expect(summary).not.toContain('−$157.00');
    expect(summary).not.toContain('Additional discount · undefined');
  });

  it('keeps both external dealer discounts private from customer PDFs', () => {
    const estimate = withExternalDealerCustomerCharges();
    Object.assign(estimate, {
      manualDiscount: {
        scope: 'MULTIPLE',
        material: { type: 'AMOUNT', value: '20' },
        installation: { type: 'PERCENTAGE', value: '10' },
      },
      installationJob: {
        status: 'REQUESTED',
        quotes: [{ status: 'DRAFT', total: '525' }],
        permit: { permitFeeSnapshot: '1000', cityFee: null },
      },
    });
    const internal = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal');
    expect(internal).toContain('Additional discount · Material');
    expect(internal).toContain('Additional discount · Installation');
    expect(internal).toContain('−$72.50');
    for (const view of ['dealer_public', 'dealer_public_total'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      expect(html).not.toContain('Additional discount');
      expect(html).not.toContain('Total additional discount');
      expect(html).toContain('$2,580.29');
    }
  });

  it('keeps an external dealer additional discount private from customer PDFs', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, { manualDiscount: { scope: 'MATERIAL', type: 'PERCENTAGE', value: '10' } });
    expect(EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal')).toContain('Additional discount');
    for (const view of ['dealer_public', 'dealer_public_total'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      expect(html).not.toContain('Additional discount');
      expect(html).toContain('$280.29');
    }
  });

  it('shows promotion comparisons internally but only final prices to an external dealer customer', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, {
      priceT: '120.00',
      discountAmount: '30.00',
      customerPriceT: '180.00',
      customerDiscountAmount: '45.00',
    });
    Object.assign(estimate.pieces[0], {
      qty: 3,
      price: '40.00',
      subtotal: '120.00',
      regularPrice: '50.00',
      customerPrice: '60.00',
      customerSubtotal: '180.00',
      regularCustomerPrice: '75.00',
      promotionSnapshot: { id: 1, percent: '20' },
    });

    const internal = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal');
    const customer = EstimatePdfHtmlBuilder.build(estimate, 'dealer_public');

    expect(internal).toContain(
      '<s class="price-original">$50.00</s><span class="promotion-current">$40.00</span>',
    );
    expect(internal).toContain(
      '<s class="price-original">$150.00</s><span class="promotion-current">$120.00</span>',
    );
    expect(customer).toContain('$60.00');
    expect(customer).toContain('$180.00');
    expect(customer).not.toContain('<s class="price-original">');
    expect(customer).not.toContain('<span class="promotion-price">');
    expect(customer).not.toContain('Before promotion');
    expect(customer).not.toContain('Promotion discount');
    expect(customer).not.toContain('−$45.00');
    expect(customer).not.toContain('$75.00');
    expect(customer).not.toContain('$225.00');

    const totalOnly = EstimatePdfHtmlBuilder.build(
      estimate,
      'dealer_public_total',
    );
    expect(totalOnly).not.toContain('<s class="price-original">');
    expect(totalOnly).not.toContain('<span class="promotion-price">');
  });

  it('preserves promotion comparisons for internal-dealer customers and direct clients', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, {
      dealerModeSnapshot: 'INTERNAL',
      priceT: '120.00', discountAmount: '30.00',
      customerPriceT: '180.00', customerDiscountAmount: '45.00',
    });
    Object.assign(estimate.pieces[0], {
      qty: 3,
      price: '40.00', subtotal: '120.00', regularPrice: '50.00',
      customerPrice: '60.00', customerSubtotal: '180.00', regularCustomerPrice: '75.00',
      promotionSnapshot: { id: 1, percent: '20' },
    });
    const customer = EstimatePdfHtmlBuilder.build(estimate, 'dealer_public');
    expect(customer).toContain(
      '<s class="price-original">$75.00</s><span class="promotion-current">$60.00</span>',
    );
    expect(customer).toContain('Promotion discount');
    expect(customer).toContain('−$45.00');

    estimate.user.role.name = 'client';
    const client = EstimatePdfHtmlBuilder.build(estimate, 'client');
    expect(client).toContain(
      '<s class="price-original">$50.00</s><span class="promotion-current">$40.00</span>',
    );
    expect(client).toContain('Promotion discount');
    expect(client).toContain('−$30.00');
  });

  it('keeps paid promotion wording private without expiring the external customer report', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, {
      promotionExpiresAt: new Date('2026-09-13T23:19:00.000Z'),
      promotionLockedAt: new Date('2026-09-07T12:00:00.000Z'),
    });
    for (const view of ['dealer_public', 'dealer_public_total'] as const) {
      expect(EstimatePdfHtmlBuilder.buildFooterText(estimate, view)).toBe(
        'The agreed terms are preserved after payment. Thank you for your business.',
      );
      expect(EstimatePdfHtmlBuilder.build(estimate, view)).not.toContain('Valid through');
    }
    expect(EstimatePdfHtmlBuilder.buildFooterText(estimate, 'dealer_internal')).toContain(
      'The agreed promotion is preserved after payment.',
    );
    estimate.dealerModeSnapshot = 'INTERNAL';
    expect(EstimatePdfHtmlBuilder.buildFooterText(estimate, 'dealer_public')).toContain(
      'The agreed promotion is preserved after payment.',
    );
  });

  it('preserves the exact estimate expiration in the external customer report', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, {
      expiresAt: new Date('2026-09-13T23:19:00.000Z'),
      promotionExpiresAt: new Date('2026-09-13T23:19:00.000Z'),
    });
    const date = new Date(estimate.expiresAt!).toLocaleString('en-US');
    expect(EstimatePdfHtmlBuilder.buildFooterText(estimate, 'dealer_public')).toBe(
      `This estimate is valid through ${date}. Thank you for your business.`,
    );
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_public');
    expect(html).toContain(date);
    expect(html).toContain('Valid through');
  });

  it('shows the saved original for a free piece and keeps ordinary pieces unchanged', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate.pieces[0], {
      qty: 2,
      price: '0.00',
      subtotal: '0.00',
      regularPrice: '50.00',
      promotionSnapshot: { id: 1, percent: '100' },
    });
    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin');
    expect(html).toContain(
      '<s class="price-original">$50.00</s><span class="promotion-current">$0.00</span>',
    );
    expect(html).toContain(
      '<s class="price-original">$100.00</s><span class="promotion-current">$0.00</span>',
    );

    Object.assign(estimate.pieces[0], { promotionSnapshot: null });
    const ordinary = EstimatePdfHtmlBuilder.build(estimate, 'admin');
    expect(ordinary).not.toContain('<s class="price-original">');
  });

  it.each(['admin', 'dealer_public'] as const)('shows captured garage design and color safely in the %s PDF', role => {
    const estimate = estimateFixture();
    Object.assign(estimate.pieces[0], { idDesign: 4, idDesignColor: 5, designSnapshot: {
      version: 1, systemId: 2,
      design: { id: 4, name: 'Solid & <special>', imageUrl: null },
      color: { id: 5, name: 'Oak & Gold', hexCode: '#995522' },
    } });
    const html = EstimatePdfHtmlBuilder.build(estimate, role);
    expect(html).toContain('Design: Solid &amp; &lt;special&gt;');
    expect(html).toContain('Design Color: Oak &amp; Gold');
    expect(html).toContain('Frame Color: Oak &amp; Gold');
    expect(html).not.toContain('Frame Color: Bronze');
  });

  it.each(['admin', 'dealer_public'] as const)('prints the saved French door code and selected frame finish in the %s PDF', role => {
    const estimate = estimateFixture();
    Object.assign(estimate.pieces[0], {
      idSyst: 3, idConf: 5, idDoorDesign: 7,
      doorDesignSnapshot: { version: 1, id: 7, kind: 'DOUBLE', code: 'Custom & <01>', artworkKey: 'DD01',
        systemId: 3, configId: 5, unitPrice: '419.73' },
    });
    const html = EstimatePdfHtmlBuilder.build(estimate, role);
    expect(html).toContain('Door Design: Custom &amp; &lt;01&gt;');
    expect(html).toContain('Frame Color: Bronze');
    expect(html).not.toContain('419.73');
  });

  it('does not use a stale garage design color after the design is removed', () => {
    const estimate = estimateFixture();
    Object.assign(estimate.pieces[0], { idDesign: null, idDesignColor: null, designSnapshot: {
      version: 1, systemId: 2,
      design: { id: 4, name: 'Solid', imageUrl: null },
      color: { id: 5, name: 'Oak', hexCode: '#995522' },
    } });
    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin');
    expect(html).toContain('Frame Color: Bronze');
    expect(html).not.toContain('Frame Color: Oak');
    expect(html).not.toContain('Design Color: Oak');
  });

  it('keeps the dealer customer PDF free of internal pricing', () => {
    const html = EstimatePdfHtmlBuilder.build(
      estimateFixture(),
      'dealer_public',
    );

    expect(html).toContain('$261.95');
    expect(html).not.toContain('$227.78');
    expect(html).not.toContain('$243.72');
    expect(html).not.toContain('Material financial summary');
    expect(html).not.toContain('Estimated factory cost');
    expect(html).not.toContain('Production cost');
    expect(html).toContain('Product Details');
    expect(html).toContain('Frame Color: Bronze');
    expect(html).toContain('Unit Price');
    expect(html).toContain('Subtotal');
    expect(html).not.toContain('Regular');
    expect(html).not.toContain('50% OFF');
  });

  it('renders external dealer service prices for the customer while hiding company cost', () => {
    const html = EstimatePdfHtmlBuilder.build(
      withExternalDealerCustomerCharges(),
      'dealer_public',
    );

    expect(html).toContain('$650.00');
    expect(html).toContain('$175.00');
    expect(html).toContain('$1,100.00');
    expect(html).toContain('$75.00');
    expect(html).toContain('$300.00');
    expect(html).toContain('$2,580.29');
    expect(html).not.toContain('$400.00');
    expect(html).not.toContain('$125.00');
    expect(html).not.toContain('$1,000.00');
    expect(html).not.toContain('Dealer-created');
  });

  it('shows both company cost and customer price in the external dealer PDF', () => {
    const html = EstimatePdfHtmlBuilder.build(
      withExternalDealerCustomerCharges(),
      'dealer_internal',
    );

    const services = html.match(/<table\b[^>]*>[\s\S]*?<\/table>/g)
      ?.find(table => table.includes('Installation &amp; services'));
    const rows = services?.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)?.map(text);
    expect(rows).toContain('Installation &amp; services Your Cost Customer Price');
    expect(rows).toContain('Installation $400.00 $650.00');
    expect(html).toContain('Dealer-created');
    expect(html).toContain('$2,580.29');
  });

  it('hides an unused system charge from customer PDFs but keeps it in the dealer comparison', () => {
    const estimate = withExternalDealerCustomerCharges();
    const cityFee = estimate.customerChargesSummary?.lines.find(
      (line) => line.source === 'CITY_FEE',
    );
    if (!cityFee || !estimate.customerChargesSummary) {
      throw new Error('City Fee fixture is missing.');
    }
    cityFee.usedInCustomerQuote = false;
    estimate.customerChargesSummary.customerTotal = '2225.00';

    const customerHtml = EstimatePdfHtmlBuilder.build(
      estimate,
      'dealer_public',
    );
    const dealerHtml = EstimatePdfHtmlBuilder.build(
      estimate,
      'dealer_internal',
    );

    expect(customerHtml).not.toContain('City Fee');
    expect(customerHtml).not.toContain('$75.00');
    expect(customerHtml).toContain('$2,505.29');
    expect(dealerHtml).toContain('City Fee');
    expect(dealerHtml).toContain('Not used');
  });

  it('uses one customer total without itemized service prices in the total-only PDF', () => {
    const html = EstimatePdfHtmlBuilder.build(
      withExternalDealerCustomerCharges(),
      'dealer_public_total',
    );

    expect(html).toContain('Project scope');
    expect(html).toContain('Remove shutters');
    expect(html).toContain('$2,580.29');
    expect(html).not.toContain('$650.00');
    expect(html).not.toContain('$175.00');
    expect(html).not.toContain('$1,100.00');
    expect(html).not.toContain('$75.00');
    expect(html).not.toContain('$300.00');
  });

  it('supports dealer-created installation prices without company installation', () => {
    const estimate = estimateFixture(false);
    estimate.customerChargesSummary = {
      enabled: true,
      systemTotal: '0.00',
      customerTotal: '2400.00',
      knownSystemMargin: '0.00',
      dealerCreatedTotal: '2400.00',
      systemTotalIncomplete: false,
      customerTotalIncomplete: false,
      lines: [
        {
          id: 10,
          origin: 'DEALER',
          source: 'CUSTOM',
          sourceKey: null,
          sourceRefId: null,
          description: 'Installation',
          systemAmount: null,
          customerAmount: '2000.00',
          pricingMode: 'FINAL',
          pricingValue: '2000.0000',
          usedInCustomerQuote: true,
          needsReview: false,
          sortOrder: 1000,
        },
        {
          id: 11,
          origin: 'DEALER',
          source: 'CUSTOM',
          sourceKey: null,
          sourceRefId: null,
          description: 'Remove shutters',
          systemAmount: null,
          customerAmount: '400.00',
          pricingMode: 'FINAL',
          pricingValue: '400.0000',
          usedInCustomerQuote: true,
          needsReview: false,
          sortOrder: 1010,
        },
      ],
    };

    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_public');

    expect(html).toContain('Installation');
    expect(html).toContain('$2,000.00');
    expect(html).toContain('Remove shutters');
    expect(html).toContain('$400.00');
    expect(html).toContain('$2,680.29');
    expect(html).not.toContain('Not included');
  });

  it('shows the material profit bases and the internal dealer earnings in the admin PDF', () => {
    const estimate = estimateFixture();
    Object.assign(estimate, {
      dealerModeSnapshot: 'INTERNAL',
    });

    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin');

    expect(html).toContain('INTERNAL DEALER');
    expect(html).toContain('Expected material profit');
    expect(html).toContain('App base price (before markups)');
    expect(html).toContain('Dealer Profit');
    expect(html).toContain('Company expected profit after dealer earnings');
    expect(html).toContain('$63.88');
    expect(html).not.toContain('Estimated Configured Company profit');
    expect(html).not.toContain('Estimated Impact profit');
    expect(html).not.toContain('Estimated Authentic profit');
    expect(html).not.toContain('Dealer profit');
  });

  it.each([
    ['DEALER_MARKUP', '100', null, '$300.00'],
    ['EXPECTED_PROFIT', '20', null, '$100.00'],
    ['REAL_PROFIT', '20', null, 'Pending real factory cost'],
    ['REAL_PROFIT', '20', '900', '$120.00'],
  ])('renders the saved %s plan consistently and keeps it out of customer PDFs', (basis, percent, realCost, amount) => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, {
      dealerModeSnapshot: 'INTERNAL', rateT: '1000', priceT: '1200', customerPriceT: '1500', netProfitD: '300',
      dealerEarningsPlanSnapshot: { version: 2, planId: 15, name: 'Sales team', revision: 1, basis, percent },
      order: { saleSubtotal: '1500', rate: '1000', rateReal: realCost },
    });
    for (const view of ['admin', 'dealer_internal'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      const card = html.match(/<section class="dealer-profit[\s\S]*?<\/section>/)?.[0];
      expect(card).toContain('Dealer Profit');
      expect(card).toContain(amount);
      if (view === 'dealer_internal') {
        expect(html).not.toContain('Company expected profit after dealer earnings');
        expect(html).not.toContain('App base price (before markups)');
      }
    }
    for (const view of ['dealer_public', 'dealer_public_total', 'client'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      expect(html).not.toContain('Dealer material earnings');
      expect(html).not.toContain('of real material profit');
      expect(html).not.toContain('of expected material profit');
      expect(html).not.toContain('Company expected profit after dealer earnings');
    }
  });

  it('uses the dealer subtotal for an external dealer in the admin PDF', () => {
    const html = EstimatePdfHtmlBuilder.build(estimateFixture(), 'admin');

    expect(html).toContain('EXTERNAL DEALER');
    expect(html).not.toContain('Estimated Impact profit');
    expect(html).toContain('Estimated material profit');
    expect(html).toContain('$29.71');
    expect(html).not.toContain('Estimated Configured Company profit');
  });

  it('shows gross profit, confirmed processing cost and net company profit only in the admin PDF', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, {
      dealerModeSnapshot: 'INTERNAL', rateT: '1000', priceT: '1200', customerPriceT: '1500', netProfitD: '300',
      dealerEarningsPlanSnapshot: { version: 2, planId: 15, name: 'Sales team', revision: 1, basis: 'REAL_PROFIT', percent: '20' },
      materialProcessingCost: '25.00', materialProcessingCostPending: false,
      order: { saleSubtotal: '1500', rate: '1000', rateReal: '900' },
    });
    const admin = EstimatePdfHtmlBuilder.build(estimate, 'admin');
    expect(admin).toContain('Gross real material profit</span><strong>$600.00');
    expect(admin).toContain('Material processing cost</span><strong>$25.00');
    expect(admin).toContain('Net real material profit</span><strong>$575.00');
    expect(admin).toContain('Company real profit after processing costs and dealer earnings</span><strong>$460.00');
    const dealer = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal');
    expect(dealer).toContain('Dealer Profit');
    expect(dealer).toContain('$115.00');
    for (const view of ['dealer_internal', 'dealer_public', 'dealer_public_total', 'client'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      expect(html).not.toMatch(/processing cost|Gross real material profit|Net real material profit/i);
      expect(html).not.toContain('$25.00');
    }
  });

  it('uses a generic earnings-pending message for both network members while processing costs are unconfirmed', () => {
    const estimate = estimateFixture(false);
    const plan = { version: 2, planId: 15, name: 'Sales team', revision: 1, basis: 'REAL_PROFIT', percent: '20' };
    Object.assign(estimate, {
      idUser: 2, dealerModeSnapshot: 'INTERNAL', rateT: '1000', priceT: '1300', customerPriceT: '1500',
      networkBillingPriceT: '1500', networkRootPriceT: '1200', networkSubdealerPriceT: '1300',
      materialProcessingCost: '0.00', materialProcessingCostPending: true,
      dealerEarningsPlanSnapshot: plan,
      order: { saleSubtotal: '1500', rate: '1000', rateReal: '900' },
      dealerNetworkSnapshot: { version: 1, rootMode: 'INTERNAL', rootMarkup: '0.2',
        nodes: [{ id: 1, username: 'root', level: 'DEALER', markup: '0', mode: 'INTERNAL' },
          { id: 2, username: 'subdealer', level: 'SUBDEALER', markup: '0.1', mode: 'INTERNAL' }],
        payerType: 'CUSTOMER', billingIndex: 2, billingAccountId: 2, billingTaxRate: '0',
        payer: { name: 'Customer', email: null, phone: null }, earningsPlan: plan,
        subdealerPlan: { mode: 'AVAILABLE_PROFIT', percent: '40' } },
    });
    for (const viewerId of [1, 2]) {
      const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_internal', {}, viewerId);
      const card = html.match(/<section class="dealer-profit[\s\S]*?<\/section>/)?.[0];
      expect(card).toContain('Earnings pending confirmation');
      expect(card).not.toMatch(/processing cost|Stripe|factory|Material: <strong>\$0\.00/);
      expect(html).not.toContain('Material processing cost');
    }
    const admin = EstimatePdfHtmlBuilder.build(estimate, 'admin');
    expect(admin).toContain('Material processing cost</span><strong>Pending processing cost confirmation');
    expect(admin).toContain('Net real material profit</span><strong>Pending processing cost confirmation');
    expect(admin).toContain('Subdealer Profit');
    expect(admin.match(/Earnings pending confirmation/g)).toHaveLength(3);
  });

  it.each(['EXTERNAL', null])('shows processing costs for %s admin reports without adding internal dealer earnings', (mode) => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, {
      dealerModeSnapshot: mode, materialProcessingCost: '11.50', materialProcessingCostPending: false,
      rateT: '1000', priceT: '1500', customerPriceT: '1600',
      user: { ...estimate.user, role: { name: mode ? 'dealer' : 'client' } },
      order: { saleSubtotal: '1500', rate: '1000', rateReal: '900' },
    });
    const admin = EstimatePdfHtmlBuilder.build(estimate, 'admin');
    expect(admin).toContain('Estimated factory cost');
    expect(admin).toContain('Estimated material profit');
    expect(admin).toContain('Material processing cost</span><strong>$11.50');
    expect(admin).toContain('Net real material profit</span><strong>$588.50');
    expect(admin).not.toContain('Dealer material earnings');
    expect(admin).not.toContain('Company real profit after');
    for (const view of ['dealer_internal', 'dealer_public', 'dealer_public_total', 'client'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      expect(html).not.toContain('Material processing cost');
      expect(html).not.toContain('Net real material profit');
      expect(html).not.toContain('$11.50');
    }
  });

  it('omits the saved plan name and formula from earnings summaries', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, {
      dealerModeSnapshot: 'INTERNAL', rateT: '1000', priceT: '1200', customerPriceT: '1500', netProfitD: '300',
      dealerEarningsPlanSnapshot: { version: 2, planId: 42, name: 'Team <A>', revision: 3, basis: 'REAL_PROFIT', percent: '20' },
      order: { saleSubtotal: '1500', rate: '1000', rateReal: '900' },
    });
    for (const view of ['admin', 'dealer_internal'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      expect(html).not.toContain('Team &lt;A&gt;');
      expect(html).not.toContain('20% of real material profit');
      expect(html).toContain('$120.00');
    }
    for (const view of ['dealer_public', 'dealer_public_total'] as const)
      expect(EstimatePdfHtmlBuilder.build(estimate, view)).not.toContain('Team &lt;A&gt;');
  });

  it('shows zero historical earnings when no plan was assigned before the sale', () => {
    const estimate = estimateFixture(false);
    Object.assign(estimate, {
      dealerModeSnapshot: 'INTERNAL', rateT: '1000', priceT: '1200', customerPriceT: '1500', netProfitD: '300',
      dealerEarningsPlanSnapshot: { version: 2, planId: null, name: 'No earnings plan assigned', revision: null, basis: 'DEALER_MARKUP', percent: '0' },
      order: { saleSubtotal: '1500', rate: '1000', rateReal: '900' },
    });
    for (const view of ['admin', 'dealer_internal'] as const) {
      const html = EstimatePdfHtmlBuilder.build(estimate, view);
      const card = html.match(/<section class="dealer-profit[\s\S]*?<\/section>/)?.[0];
      expect(card).toContain('$0.00');
      expect(card).not.toContain('No earnings plan assigned');
      expect(card).not.toContain('$300.00');
    }
  });

  it('uses a neutral material-profit label for a direct client', () => {
    const estimate = estimateFixture();
    Object.assign(estimate, {
      dealerModeSnapshot: null,
      user: {
        ...estimate.user,
        role: { name: 'client' },
      },
    });

    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin');

    expect(html).toContain('DIRECT CLIENT');
    expect(html).not.toContain('Estimated Impact profit');
    expect(html).toContain('Estimated material profit');
    expect(html).toContain('$29.71');
    expect(html).not.toContain('Estimated Configured Company profit');
  });

  it.each([
    ['dealer_public', 'Installation &amp; services'],
    ['dealer_public_total', 'Project scope'],
  ] as const)('marks installation as not included and charges only materials in %s', (view, heading) => {
    const estimate = estimateFixture(false);
    Object.assign(estimate.pieces[0], { dealerMarkup: '0.15' });
    const html = EstimatePdfHtmlBuilder.build(estimate, view);
    const report = text(html);

    expect(report).toContain(`${heading} Installation Not included`);
    expect(report).toContain('Project Total $280.29');
    expect(report).not.toMatch(/Additional services|Concrete Cutting|Permit service|Permit Fee|City Fee|Services total/);
    expect(html).not.toMatch(/Your Cost|Markup|15\.00%|\$227\.78|\$243\.72/);
    if (view === 'dealer_public_total') {
      expect(html).not.toMatch(/Unit Price|Material subtotal|Sales Tax|\$261\.95|\$18\.34/);
    } else {
      expect(report).toContain('Material total $280.29');
    }
  });

  it('consolidates automatic installation work and names only manual extras', () => {
    const html = EstimatePdfHtmlBuilder.build(
      estimateFixture(),
      'dealer_internal',
    );

    expect(html).toContain('Your Cost');
    expect(html).toContain('Customer Price');
    expect(html).toContain('Concrete Cutting');
    expect(html).not.toContain('Installation Quote');
    expect(html).not.toContain('Non-refundable deposit');
    expect(html).not.toContain('USER_SELECTED');
    expect(html).not.toContain('FIELD_ADDED');
    expect(html).not.toContain('Estimated factory rate');
  });

  it('renders the dealer project-total PDF without itemized customer prices', () => {
    const html = EstimatePdfHtmlBuilder.build(
      estimateFixture(),
      'dealer_public_total',
    );

    expect(html).toContain('Concrete Cutting');
    expect(html).toContain('Project scope');
    expect(html).toContain('Current Project Total');
    expect(html).toContain('$1,805.29');
    expect(html).not.toContain('Unit Price');
    expect(html).not.toContain('Material subtotal');
    expect(html).not.toContain('Sales Tax');
    expect(html).not.toContain('$261.95');
    expect(html).not.toContain('$125.00');
    expect(html).not.toContain('$1,000.00');
  });

  it('keeps complete product cards together when printing', () => {
    const html = EstimatePdfHtmlBuilder.build(estimateFixture(), 'admin');

    expect(html).toContain('.product-card');
    expect(html).toContain('break-inside: avoid-page !important;');
    expect(html).toContain('page-break-inside: avoid !important;');
    expect(html).toContain('Material financial summary');
    expect(html).toContain('Estimated factory cost');
  });

  it('uses the resolved branding color throughout the report and PDF', () => {
    const html = EstimatePdfHtmlBuilder.build(estimateFixture(), 'admin');

    expect(html).toContain(
      ':root { --branding-color: #2563EB; --branding-contrast-color: #FFFFFF; --report-text-color: #000000; }',
    );
    expect(html).toContain('h1 { margin: 0; color: var(--branding-color);');
    expect(html).toContain('.estimate-number { color: var(--branding-color);');
    expect(html).toContain('.brand-name { color: var(--branding-color);');
    expect(html).toContain(
      '.prepared-name { margin-top: 4px; color: var(--branding-color);',
    );
    expect(html).toContain(
      '.date-value { margin-top: 2px; color: var(--branding-color);',
    );
    expect(html).toContain('background: var(--branding-color);');
    expect(html).toContain('color: var(--branding-contrast-color);');
    expect(html).toContain(
      '.piece-system { margin-top: 4px; color: var(--branding-color);',
    );
  });

  it('falls back to black when branding has no valid color', () => {
    const estimate = estimateFixture();
    estimate.branding = {
      ...(estimate.branding as object),
      brandingColor: 'not-a-color',
    } as EstimateWithRelations['branding'];

    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin');

    expect(html).toContain('--branding-color: #000000;');
    expect(html).not.toContain('not-a-color');
  });

  it('uses a larger logo and dark neutral text in the PDF', () => {
    const html = EstimatePdfHtmlBuilder.build(estimateFixture(), 'admin');

    expect(html).toContain(
      '.logo-wrap { display: flex; align-items: center; justify-content: center; min-height: 112px; }',
    );
    expect(html).toContain(
      '.brand-logo { display: block; width: 230px; height: 112px; max-width: 100%; object-fit: contain; }',
    );
    expect(html).toContain(
      '.brand { text-align: right; color: var(--report-text-color); }',
    );
    expect(html).toContain(
      '.piece-detail { margin-top: 3px; color: var(--report-text-color);',
    );
  });

  it('uses the same semantic estimate status colors as the estimates list', () => {
    const estimate = estimateFixture();
    const expectedClasses = {
      Active: 'status-active',
      Ordered: 'status-ordered',
      Expired: 'status-expired',
    } as const;

    for (const [statusName, className] of Object.entries(expectedClasses)) {
      estimate.status = { name: statusName } as EstimateWithRelations['status'];
      const html = EstimatePdfHtmlBuilder.build(estimate, 'admin');

      expect(html).toContain(
        `<span class="status-badge ${className}">${statusName}</span>`,
      );
    }
  });

  it('embeds a captured diagram in its matching product card', () => {
    const diagram = 'data:image/png;base64,ZmFrZQ==';
    const html = EstimatePdfHtmlBuilder.build(estimateFixture(), 'admin', {
      '77': diagram,
    });

    expect(html).toContain(diagram);
    expect(html).toContain('alt="Diagram for F1"');
    expect(html).toContain(
      '<div class="diagram-column"><div class="mark-badge">F1</div><div class="diagram-frame">',
    );
    expect(html).not.toContain('Diagram unavailable');
  });

  it('uses green final-price styling without adding discount copy', () => {
    const html = EstimatePdfHtmlBuilder.build(
      estimateFixture(),
      'dealer_public',
    );

    expect(html).toContain(
      '<div class="price-block subtotal-block price-success">',
    );
    expect(html).toContain(
      '<div class="project-total project-total-success keep-together">',
    );
    expect(html).toContain('Product illustrations are visual references');
    expect(html).not.toContain('50% OFF');
    expect(html).not.toContain('Regular material price');
  });

  it('does not invent a company name when branding is missing', () => {
    const estimate = estimateFixture();
    estimate.branding = null;

    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin');

    expect(html).not.toContain('<div class="brand-name">Impact Plus</div>');
    expect(html).toContain('<div class="logo-wrap"></div>');
  });

  it('uses the item number when a product mark is empty', () => {
    const estimate = estimateFixture();
    estimate.pieces[0].mark = ' ';
    const diagram = 'data:image/png;base64,ZmFrZQ==';
    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin', {
      '77': diagram,
    });

    expect(html).toContain('<div class="mark-badge">#1</div>');
    expect(html).toContain('alt="Diagram for #1"');
  });

  it('keeps the expiration message in the real PDF footer instead of the document flow', () => {
    const estimate = estimateFixture();
    const html = EstimatePdfHtmlBuilder.build(estimate, 'admin');

    expect(EstimatePdfHtmlBuilder.buildFooterText(estimate)).toBe(
      'This estimate is valid through September 17, 2026. Thank you for your business.',
    );
    expect(html).not.toContain('document-footer');
    expect(html).not.toContain('Thank you for your business.');
  });
});


describe('Installation coverage in PDF output', () => {
  it('shows only the surcharge amount and the confirmed work address', () => {
    const estimate = estimateFixture();
    estimate.dealerModeSnapshot = null;
    estimate.installationSummary!.installationSurcharge = '150.00';
    estimate.installationSummary!.installationAddress = { street: '987 Work Site', city: 'Miami', state: 'FL', postalCode: '33101' };
    const html = EstimatePdfHtmlBuilder.build(estimate, 'client');
    expect(html).toContain('Installation surcharge');
    expect(html).toContain('$250.00');
    expect(html).toContain('$150.00');
    expect(html).toContain('987 Work Site');
    expect(html).not.toMatch(/originStreet|distanceMeters|includedMiles|coverageSnapshot/);
  });
  it('does not disclose the company surcharge in the external dealer customer PDF', () => {
    const estimate = withExternalDealerCustomerCharges();
    estimate.installationSummary!.installationSurcharge = '149.37';
    estimate.installationSummary!.installationAddress = { street: '987 Work Site', city: 'Miami', state: 'FL', postalCode: '33101' };
    const html = EstimatePdfHtmlBuilder.build(estimate, 'dealer_public');
    expect(html).toContain('987 Work Site');
    expect(html).not.toContain('$149.37');
    expect(html).toContain('$650.00');
  });
});
