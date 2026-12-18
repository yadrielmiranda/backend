import { presentApiResponse } from '@/common/response-privacy.interceptor';

const dealer = { id: 7, role: { name: 'dealer' as const }, parentDealerId: null };
const estimate = {
  idUser: 7, user: dealer, pieces: [], dealerModeSnapshot: 'EXTERNAL',
  priceT: '800', taxRate: '0', taxAmount: '0', totalPayable: '800',
  customerPriceT: '1000', customerTaxRate: '0.07', customerTaxAmount: '70', customerTotalPayable: '1070',
};

describe('editor amounts after viewer filtering', () => {
  const job = {
    installationJob: { status: 'MATERIAL_PAYMENT_PENDING' },
    installationSummary: {
      installationTotal: '400', installationAmount: '350', installationSurcharge: '30',
      additionalServices: [{ serviceId: 2, name: 'Extra', amount: '50' }],
      permitIncluded: true, permitFee: '1500', cityFee: null,
    },
  };

  it('keeps proposed materials separate from the approved estimate, without publishing raw revision prices', () => {
    const raw = { ...estimate, ...job, editorRevision: {
      rateT: '178.91', networkRootPriceT: '681.34', priceT: '750', taxRate: '0', taxAmount: '0',
      totalPayable: '750', customerPriceT: '900', customerTaxRate: '.07',
      customerTotalPayable: '963', customerTaxAmount: '63',
    } };
    const view = presentApiResponse(raw, dealer, true);
    expect(view.editorAmounts).toMatchObject({ proposed: true, internalProjectTotal: 2650,
      customerProjectTotal: 2863, installationBase: 320, cityFee: null, permitFee: 1500 });
    expect(view.editorAmounts.proposedColumns.map(c => c.total)).toEqual(['750', '963']);
    expect(view.reportAmounts.customerProjectTotal).toBe(2970);
    expect(JSON.stringify(view)).not.toMatch(/editorRevision|178\.91|681\.34/);
    const restricted = presentApiResponse(raw, { id: 55, role: { name: 'operator' } }, true);
    expect(restricted.editorAmounts).toMatchObject({ proposed: false, customerProjectTotal: 2970 });
    expect(restricted.editorAmounts).not.toHaveProperty('proposedColumns');
    const client = presentApiResponse({ ...raw, dealerModeSnapshot: null, user: { role: { name: 'client' } } },
      { id: 7, role: { name: 'client' } }, true);
    expect(client.editorAmounts.internalProjectTotal).toBe(2650);
    for (const key of ['customer', 'profit', 'serviceEarnings', 'customerProjectTotal']) {
      expect(client.editorAmounts).not.toHaveProperty(key);
    }
  });

  it('keeps the retained net remeasurement deposit separate, including when the deposit is waived', () => {
    for (const net of [0, 225, 250]) {
      const response = presentApiResponse({
        ...estimate, installationJob: { status: 'CANCELED' },
        payments: [{ type: 'INSTALLATION_DEPOSIT', status: 'PAID', baseAmount: '250', netPaidBaseAmount: String(net) },
          { type: 'MATERIAL', status: 'PAID', baseAmount: '400' }],
        fulfillmentSummary: { choice: 'DELIVERY', deliveryTotal: '123.45' },
      }, dealer, true);
      expect(response.editorAmounts).toMatchObject({ retainedDeposit: net, deliveryTotal: 123.45,
        internalProjectTotal: 923.45, customerProjectTotal: 1193.45, internal: { total: 800 } });
    }
  });

  it('includes customer charges, discounts and approved City Fee only once, suppressing separate delivery with installation', () => {
    const data = {
      ...estimate, ...job, dealerModeSnapshot: 'INTERNAL',
      fulfillmentSummary: { choice: 'DELIVERY', deliveryTotal: '123.45' },
      installationSummary: { ...job.installationSummary, cityFee: '100' },
      customerChargesSummary: { systemTotal: '2000', customerTotal: '2200', lines: [] },
      dealerEarnings: { amount: '80' },
      manualDiscountSummary: {
        payer: 'CUSTOMER', material: { netDiscount: '100', tax: '63', total: '963', subtotal: '900' },
        installation: { discount: '25', total: '375' }, city: { discount: '0', total: '100' },
        permit: { discount: '0', total: '1500' },
      },
    };
    expect(presentApiResponse(data, dealer, true).editorAmounts).toMatchObject({
      deliveryTotal: 0, internalProjectTotal: 2800, customerProjectTotal: 3138, installationTotal: 375,
      systemServices: 2000, customerServices: 2175, serviceEarnings: { dealer: 200, dealerTotal: 280 },
    });
  });
});
