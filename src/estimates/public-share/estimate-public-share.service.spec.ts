import { EstimatePublicShareService } from './estimate-public-share.service';
import { PublicEstimatesController } from './public-estimates.controller';
import { buildPublicEstimateData } from './public-estimate-data';
import { EstimateCustomerChargesService } from '../estimate-customer-charges.service';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { SCHEDULE_DEPOSIT_TERMS } from '@/installation/installation-deposit-terms';

function sharedEstimateFixture() {
  return {
    id: 9,
    idUser: 44,
    number: '190918',
    name: 'Replacement windows',
    date: new Date('2026-08-18T12:00:00.000Z'),
    expiresAt: new Date('2026-09-17T12:00:00.000Z'),
    publicToken: 'detailed-token',
    publicTotalToken: 'total-token',
    customerFirstName: 'Ada',
    customerLastName: 'Lovelace',
    customerEmail: 'customer@example.com',
    customerPhone: '+1 305 555 0123',
    customerStreet: '100 Main Street',
    customerCity: 'Miami',
    customerState: 'FL',
    customerPostalCode: '33175',
    customerPriceT: '261.95',
    customerTaxRate: '0.07',
    customerTaxAmount: '18.34',
    customerTotalPayable: '280.29',
    dealerModeSnapshot: 'EXTERNAL',
    status: { name: 'Active' },
    user: {
      dealerMode: 'EXTERNAL',
      role: { name: 'dealer' },
    },
    customerCharges: [],
    installationJob: {
      id: 18,
      status: 'REQUESTED',
      quotes: [
        {
          status: 'DRAFT',
          total: '525.00',
          serviceMinimumsSnapshot: [],
          lines: [
            {
              serviceId: 22,
              origin: 'USER_SELECTED',
              serviceNameSnapshot: 'Concrete Cutting',
              adjustedAmount: '125.00',
            },
          ],
        },
      ],
      permit: {
        permitFeeSnapshot: '1000.00',
        cityFee: null,
      },
    },
    pieces: [
      {
        id: 77,
        mark: 'F1',
        qty: 1,
        width: '35',
        height: '62',
        heightLeft: null,
        heightRight: null,
        legHeight: null,
        doorWidth: null,
        leftSideliteWidth: null,
        rightSideliteWidth: null,
        leftPanels: null,
        rightPanels: null,
        panelCount: null,
        horizontalHeights: null,
        idProd: 1,
        idBrand: 1,
        idSyst: 1,
        idConf: 1,
        idFC: 1,
        idCryst: 1,
        idTint: 1,
        idCoat: 1,
        idPrivacy: null,
        screen: true,
        dpPosPsf: '75',
        dpNegPsf: '-90',
        customerPrice: '261.95',
        customerSubtotal: '261.95',
        prod: { name: 'Single Hung' },
        bran: { name: 'Eco Windows' },
        syst: { name: 'Series 100' },
        conf: { conf: 'Equal Lites' },
        fColor: { color: 'Bronze' },
        cryst: { glass: '3/16 + 3/16' },
        tin: { color: 'Clear' },
        coat: { name: 'None' },
        privacyOption: null,
        activeOption: null,
        preparationOption: null,
        sillOption: null,
        reinforcementOption: null,
        pieceMuntin: null,
      },
    ],
  };
}

function buildService(estimate = sharedEstimateFixture()) {
  const prisma = {
    estimate: {
      findFirst: jest.fn().mockResolvedValue(estimate),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    user: {
      findUnique: jest.fn(async ({ where: { id } }) => {
        const parents = new Map([[44, 22], [22, 11], [55, 22], [66, 44]]);
        const parentDealerId = parents.get(id) ?? null;
        return {
          parentDealerId,
          parentDealer: parentDealerId == null ? null : {
            parentDealerId: parents.get(parentDealerId) ?? null,
          },
        };
      }),
    },
    branding: {
      findFirst: jest.fn().mockResolvedValue({ name: 'Dealer Windows', type: 'DEALER', isActive: true }),
    },
    sysConf: {
      findMany: jest.fn().mockResolvedValue([
        {
          idSystem: 1,
          idConfig: 1,
          dimensionMode: 'STANDARD',
        },
      ]),
    },
    brandCoating: {
      findMany: jest.fn().mockResolvedValue([
        {
          idBrand: 1,
          idCoating: 1,
          surchargeEnabled: false,
        },
      ]),
    },
    brandPrivacy: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    notification: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
  const notifications = {
    createAndSend: jest.fn().mockResolvedValue(undefined),
  };
  const customerCharges = new EstimateCustomerChargesService(prisma as any);

  return {
    prisma,
    notifications,
    service: new EstimatePublicShareService(
      prisma as any,
      notifications as any,
      customerCharges,
    ),
  };
}

describe('EstimatePublicShareService customer pricing modes', () => {
  it.each(['INTERNAL', 'EXTERNAL', null])('uses saved %s pricing after an account change on both HTTP views', async mode => {
    const estimate = sharedEstimateFixture();
    estimate.user.dealerMode = mode === 'INTERNAL' ? 'EXTERNAL' : 'INTERNAL';
    Object.assign(estimate, {
      dealerModeSnapshot: mode, totalPayable: '224.70', priceT: '210.00', taxRate: '0.07',
      manualDiscount: { scope: 'MATERIAL', type: 'AMOUNT', value: '20.00' },
    });
    const { service } = buildService(estimate);
    const detailed = presentApiResponse(await service.findPublicEstimateByToken('detailed-token'));
    const total = presentApiResponse(await service.findPublicEstimateByToken('total-token'));
    for (const report of [detailed, total]) {
      expect(report.pieceSummary).toEqual({ totalUnits: 1, groups: [{ name: 'Single Hung', qty: 1 }] });
    }
    expect(detailed).not.toHaveProperty('idUser');
    expect(total).not.toHaveProperty('reportAmounts');
    expect(detailed.reportAmounts.customerProjectTotal).toBe(total.publicProjectTotal);
    expect(detailed.reportAmounts.customer.total).toBe(mode === 'INTERNAL' ? 258.89 : 280.29);
    expect(detailed.reportAmounts.customer.manualNetDiscount).toBe(mode === 'INTERNAL' ? 20 : 0);
    expect(detailed.reportAmounts).not.toHaveProperty('internal');
  });

  it.each(['INTERNAL', 'EXTERNAL'])('keeps accepted delivery separate from %s material prices and agreement snapshots', async mode => {
    const estimate = sharedEstimateFixture();
    const address = { street: 'Private delivery street', city: 'Miami', state: 'FL', postalCode: '33175' };
    Object.assign(estimate, {
      dealerModeSnapshot: mode, installationJob: null, payments: [{ status: 'PAID', baseAmount: '100.00' }],
      paymentPlanSnapshot: { version: 1, planId: 1, name: 'Order', definition: {
        withInstallation: [{ milestone: 'ORDER', basis: 'PROJECT', percent: 100 }],
        withoutInstallation: [{ milestone: 'ORDER', basis: 'MATERIAL', percent: 100 }],
      } },
      fulfillment: { choice: 'DELIVERY', quote: {
        origin: address, destination: address, revision: 3, distanceMeters: 4000, routeProvider: 'test',
        maxDeliveryMiles: '50', pricing: { basePrice: '100.25', includedMiles: '5', additionalMiles: '0',
          additionalMilePrice: '2', additionalMileageCharge: '0', roadMiles: '2.49', total: '100.25' },
      } },
    });
    estimate.user.dealerMode = mode;
    const { service } = buildService(estimate);
    const detailed = await service.findPublicEstimateByToken('detailed-token');
    expect(detailed.fulfillmentSummary).toEqual({ choice: 'DELIVERY', deliveryTotal: '100.25' });
    expect(detailed.customerTotalPayable).toBe('280.29');
    expect(detailed).toMatchObject({ reportAmounts: { customerProjectTotal: 380.54 } });
    expect(detailed.customerTaxAmount).toBe('18.34');
    if (mode === 'INTERNAL') expect(detailed.paymentSchedule?.total).toBe('280.29');
    const total = await service.findPublicEstimateByToken('total-token');
    expect(total.publicProjectTotal).toBe(380.54);
    expect(total).not.toHaveProperty('reportAmounts');
    expect(total.fulfillmentSummary).toEqual({ choice: 'DELIVERY', deliveryTotal: null });
    expect(total).not.toHaveProperty('paymentSchedule');
    expect(total).not.toHaveProperty('paymentPlanTerms');
    expect(JSON.stringify(total)).not.toMatch(/100\.25|280\.29/);
    for (const result of [total, detailed]) {
      expect(result).not.toHaveProperty('fulfillment');
      expect(JSON.stringify(result)).not.toContain(address.street);
    }
    const snapshot = buildPublicEstimateData(estimate, null, [], 'total');
    expect(snapshot.publicProjectTotal).toBe(280.29);
    expect(snapshot).not.toHaveProperty('fulfillmentSummary');
    Object.assign(estimate, { order: { id: 1 } });
    const converted = await service.findPublicEstimateByToken('total-token');
    expect(converted.publicProjectTotal).toBe(280.29);
    expect(converted).not.toHaveProperty('fulfillmentSummary');
  });

  it.each(['detailed-token', 'total-token'])('exposes only owner display contacts for unbranded external link %s', async (token) => {
    const estimate = sharedEstimateFixture();
    Object.assign(estimate.user, {
      firstName: 'Pepe', lastName: 'Ernandez',
      phone: '+1 (999) 999-9999', email: 'pepe@example.com',
      password: 'private-password', username: 'private-login',
      markupOverride: '0.25', street: 'Private account address',
    });
    const { service, prisma } = buildService(estimate);
    prisma.branding.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ type: 'COMPANY', isActive: true, name: 'Authentic Evolution' });

    const result = await service.findPublicEstimateByToken(token);

    expect(result.externalDealerPresentation).toEqual({
      name: 'Pepe Ernandez', phone: '+1 (999) 999-9999', email: 'pepe@example.com',
    });
    expect(result).not.toHaveProperty('user');
    expect(JSON.stringify(result)).not.toContain('private-password');
    expect(JSON.stringify(result)).not.toContain('private-login');
    expect(JSON.stringify(result)).not.toContain('Private account address');
    expect(prisma.branding.findFirst).toHaveBeenNthCalledWith(1, {
      where: { type: 'DEALER', userId: estimate.idUser, isActive: true },
    });
  });

  it.each(['INTERNAL', 'EXTERNAL'])('keeps own branding unchanged for %s shared estimates', async (mode) => {
    const estimate = sharedEstimateFixture();
    estimate.user.dealerMode = estimate.dealerModeSnapshot = mode;
    const { service, prisma } = buildService(estimate);
    const branding = { name: 'Dealer Windows', type: 'DEALER', isActive: true };
    prisma.branding.findFirst.mockResolvedValue(branding);

    const result = await service.findPublicEstimateByToken('detailed-token');

    expect(result.externalDealerPresentation).toBeNull();
    expect(result.branding).toBe(branding);
    expect(prisma.branding.findFirst).toHaveBeenCalledTimes(1);
  });

  it('does not add an issuer to an internal shared estimate without branding', async () => {
    const estimate = sharedEstimateFixture();
    estimate.user.dealerMode = estimate.dealerModeSnapshot = 'INTERNAL';
    const { service, prisma } = buildService(estimate);
    prisma.branding.findFirst.mockResolvedValue(null);
    const result = await service.findPublicEstimateByToken('detailed-token');
    expect(result.externalDealerPresentation).toBeNull();
  });

  it.each([
    { order: { id: 2 } },
    { payments: [{ status: 'CANCELED', paidAt: new Date('2026-08-18') }] },
  ])('keeps committed internal classification after the account becomes external', async (history) => {
    const estimate = Object.assign(sharedEstimateFixture(), history);
    estimate.dealerModeSnapshot = 'INTERNAL';
    const { service, prisma } = buildService(estimate);
    prisma.branding.findFirst.mockResolvedValue(null);

    const result = await service.findPublicEstimateByToken('detailed-token');

    expect(result.externalDealerPresentation).toBeNull();
    expect(prisma.estimate.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({
        order: { select: { id: true } },
        payments: true,
      }),
    }));
    expect(result).not.toHaveProperty('order');
    expect(result).not.toHaveProperty('payments');
  });

  it.each([true, false])('respects earlier deposit terms on a shared split plan (accepted: %s)', async accepted => {
    const estimate = sharedEstimateFixture();
    estimate.user.dealerMode = estimate.dealerModeSnapshot = 'INTERNAL';
    Object.assign(estimate, {
      paymentPlanSnapshot: { version: 1, planId: 1, name: 'Default', definition: defaultPlan },
      payments: [],
      installationJob: { id: 4, status: 'DEPOSIT_PAYMENT_PENDING', permit: null,
        depositTermsAcceptedAt: accepted ? new Date(0) : null, depositTermsSnapshot: SCHEDULE_DEPOSIT_TERMS,
        quotes: [{ status: 'DRAFT', total: '500.00', lines: [] }] },
    });
    const { service, prisma } = buildService(estimate);
    const detailed: any = await service.findPublicEstimateByToken('detailed-token');
    expect(prisma.estimate.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({ installationJob: { select: expect.objectContaining({
        depositTermsAcceptedAt: true, depositTermsSnapshot: true,
      }) } }),
    }));
    expect(Boolean(detailed.paymentSchedule.depositAppliesToInstallation)).toBe(!accepted);
    expect(JSON.stringify(detailed)).not.toContain('depositTerms');
  });

  it('uses the discounted taxable subtotal in both detailed and total-only public quotes', async () => {
    const estimate = sharedEstimateFixture();
    estimate.dealerModeSnapshot = estimate.user.dealerMode = 'INTERNAL';
    Object.assign(estimate, {
      customerPriceT: '100.33', customerTaxAmount: '7.02', customerTotalPayable: '107.35',
      installationJob: null, manualDiscount: { scope: 'MATERIAL', type: 'AMOUNT', value: '20' },
    });
    const { service } = buildService(estimate);
    const detailed: any = await service.findPublicEstimateByToken('detailed-token');
    expect(detailed.manualDiscountSummary).toMatchObject({
      discount: '20.00', material: { subtotal: '80.33', tax: '5.62', total: '85.95' },
    });
    const total: any = await service.findPublicEstimateByToken('total-token');
    expect(total.publicProjectTotal).toBe(85.95);
    expect(total.manualDiscountSummary).toBeUndefined();
  });
  it('shares internal-dealer net project totals and hides the breakdown in total-only mode', async () => {
    const estimate = sharedEstimateFixture();
    estimate.dealerModeSnapshot = estimate.user.dealerMode = 'INTERNAL';
    Object.assign(estimate, { manualDiscount: { scope: 'PROJECT', type: 'PERCENTAGE', value: '10' } });
    const { service } = buildService(estimate);
    const detailed: any = await service.findPublicEstimateByToken('detailed-token');
    expect(detailed.manualDiscountSummary.discount).toBe('180.53');
    expect(detailed.manualDiscountSummary.projectTotal).toBe('1624.76');
    expect(detailed.manualDiscountSummary.material.total).toBe('252.26');
    expect(detailed.reportAmounts.customerProjectTotal).toBe(1624.76);
    const total: any = await service.findPublicEstimateByToken('total-token');
    expect(total.manualDiscountSummary).toBeUndefined();
    expect(total.publicProjectTotal).toBe(1624.76);
  });
  it.each([
    [{ scope: 'MATERIAL', type: 'AMOUNT', value: '50' }, 50, 0, 1550],
    [{ scope: 'INSTALLATION', type: 'PERCENTAGE', value: '10' }, 50, 50, 1550],
    [{ scope: 'MULTIPLE', material: { type: 'AMOUNT', value: '50' },
      installation: { type: 'PERCENTAGE', value: '10' } }, 100, 50, 1500],
    [{ scope: 'PROJECT', type: 'PERCENTAGE', value: '10' }, 150, 50, 1450],
  ] as const)('shares only customer prices for an adjusted installation with %j', async (manualDiscount, discount, serviceDiscount, total) => {
    const estimate = sharedEstimateFixture();
    estimate.user.dealerMode = estimate.dealerModeSnapshot = 'INTERNAL';
    Object.assign(estimate.pieces[0], { customerPrice: '1000.00', customerSubtotal: '1000.00' });
    Object.assign(estimate, {
      customerPriceT: '1000.00', customerTaxRate: '0', customerTaxAmount: '0.00', customerTotalPayable: '1000.00',
      paymentPlanSnapshot: { version: 1, planId: 1, name: 'Default', definition: defaultPlan },
      payments: [],
      installationJob: { status: 'DEPOSIT_PAYMENT_PENDING', permit: null,
        quotes: [{ status: 'DRAFT', total: '500.00', lines: [] }] },
      customerCharges: [{ id: 1, origin: 'SYSTEM', source: 'INSTALLATION', sourceKey: 'INSTALLATION',
        pricingMode: 'PERCENTAGE', pricingValue: '20', systemAmountSnapshot: '500.00', sortOrder: 10 }],
      manualDiscount,
    });
    const { service } = buildService(estimate);
    const controller = new PublicEstimatesController(service);
    const detailed = presentApiResponse(await controller.findByToken('detailed-token'));
    expect(detailed.customerChargesSummary.lines[0]).toMatchObject({ customerAmount: '600.00', systemAmount: null });
    expect(detailed.reportAmounts).toMatchObject({ customerProjectTotal: total, serviceDiscount });
    expect(detailed.paymentSchedule.total).toBe(total.toFixed(2));
    const summary = detailed.manualDiscountSummary;
    expect(summary).toMatchObject({
      payer: 'CUSTOMER', scope: manualDiscount.scope, discount: discount.toFixed(2), projectTotal: total.toFixed(2),
      installation: { discount: serviceDiscount.toFixed(2) },
    });
    for (const key of ['type', 'value', 'rules', 'base', 'projectBefore']) expect(summary).not.toHaveProperty(key);
    for (const key of ['installation', 'permit', 'city']) {
      expect(summary[key]).not.toHaveProperty('before');
      expect(summary[key]).not.toHaveProperty('total');
    }
    expect(JSON.stringify(detailed)).not.toContain('"500.00"');
    const totalOnly = presentApiResponse(await controller.findByToken('total-token'));
    expect(totalOnly.publicProjectTotal).toBe(total);
    expect(totalOnly.manualDiscountSummary).toBeUndefined();
  });

  it('keeps subdealer service, permit and city fee prices private even with a locked material discount', async () => {
    const estimate = sharedEstimateFixture();
    const lockedAt = '2026-09-01T12:00:00Z';
    estimate.user.dealerMode = estimate.dealerModeSnapshot = 'INTERNAL';
    estimate.installationJob.permit.cityFee = '75.00';
    Object.assign(estimate, {
      networkBillingPriceT: estimate.customerPriceT,
      dealerNetworkSnapshot: {
        version: 1, rootMode: 'INTERNAL', rootMarkup: '0', payerType: 'CUSTOMER',
        nodes: [{ id: 22, mode: 'INTERNAL' }, { id: 44, mode: 'INTERNAL' }],
        billingIndex: 2, billingAccountId: 44, billingTaxRate: '0.07',
      },
      manualDiscount: { scope: 'MATERIAL', type: 'AMOUNT', value: '20', materialDiscountBasis: 'BEFORE_TAX', lockedAt },
      customerCharges: ['SERVICE:22', 'PERMIT', 'CITY_FEE'].map((sourceKey, index) => ({
        id: index + 1, origin: 'SYSTEM', sourceKey, pricingMode: 'AMOUNT', pricingValue: '25',
      })),
    });
    const { service } = buildService(estimate);
    const response = presentApiResponse(await service.findPublicEstimateByToken('detailed-token'));
    expect(response.manualDiscountSummary).toMatchObject({ lockedAt, discount: '20.00', projectTotal: '1933.89' });
    expect(response.customerChargesSummary.lines.map(line => line.customerAmount))
      .toEqual(['400.00', '150.00', '1025.00', '100.00']);
    expect(JSON.stringify(response)).not.toMatch(/"(125|525|1000|75)\.00"/);
  });

  it('never exposes an external dealer manual discount in public responses', async () => {
    const estimate = sharedEstimateFixture();
    Object.assign(estimate, { manualDiscount: { scope: 'MATERIAL', type: 'PERCENTAGE', value: '10', lockedAt: '2026-09-07T12:00:00Z' } });
    const { service } = buildService(estimate);
    for (const token of ['detailed-token', 'total-token']) {
      const response = JSON.parse(JSON.stringify(await service.findPublicEstimateByToken(token)));
      expect(response).not.toHaveProperty('manualDiscount');
      expect(response).not.toHaveProperty('manualDiscountSummary');
      expect(response.termsPreservedAfterPayment).toBe(true);
      if (token === 'detailed-token') expect(response.customerTotalPayable).toBe('280.29');
      else expect(response.publicProjectTotal).toBe(1805.29);
    }
  });

  it('keeps customer promotion details for an internal dealer and hides item prices in total-only mode', async () => {
    const estimate = sharedEstimateFixture();
    estimate.dealerModeSnapshot = 'INTERNAL';
    estimate.user.dealerMode = 'INTERNAL';
    Object.assign(estimate.pieces[0], {
      regularPrice: '200.00',
      regularCustomerPrice: '300.00',
      promotionSnapshot: { id: 1, percent: '20' },
    });
    const { service } = buildService(estimate);

    const detailed = await service.findPublicEstimateByToken('detailed-token');
    expect(detailed.pieces[0].regularCustomerPrice).toBe('300.00');
    expect(detailed.pieces[0]).toMatchObject({ regularCustomerSubtotal: '300.00' });
    expect(detailed.pieces[0]).not.toHaveProperty('regularSubtotal');
    expect(detailed.pieces[0]).not.toHaveProperty('regularPrice');
    expect(detailed.pieces[0]).not.toHaveProperty('promotionSnapshot');

    const totalOnly = await service.findPublicEstimateByToken('total-token');
    expect(JSON.parse(JSON.stringify(totalOnly)).pieces[0]).not.toHaveProperty(
      'regularCustomerPrice',
    );
    expect(totalOnly.pieces[0]).not.toHaveProperty('regularPrice');
    expect(totalOnly.pieces[0]).not.toHaveProperty('regularCustomerSubtotal');

    Object.assign(estimate.pieces[0], { promotionSnapshot: null });
    const ordinary = await service.findPublicEstimateByToken('detailed-token');
    expect(ordinary.pieces[0].regularCustomerPrice).toBeUndefined();
  });

  it.each([false, true])(
    'keeps an external dealer promotion private in both public links (paid: %s)',
    async (paid) => {
      const estimate = sharedEstimateFixture();
      const expiresAt = new Date('2026-09-13T23:19:00.000Z');
      Object.assign(estimate, {
        expiresAt,
        promotionExpiresAt: expiresAt,
        promotionLockedAt: paid ? new Date('2026-09-07T12:00:00.000Z') : null,
        originalCustomerPriceT: '300.00',
        customerDiscountAmount: '38.05',
        originalPriceT: '200.00',
        discountAmount: '50.00',
      });
      Object.assign(estimate.pieces[0], {
        regularPrice: '200.00',
        regularCustomerPrice: '300.00',
        rate: '118.74',
        markup: '0.15',
        dealerMarkup: '0.50',
        promotionSnapshot: {
          id: 1, percent: '26.07', name: 'Private dealer offer',
          automaticDealerAdjustment: true,
          dealerPriceBasis: { regularPrice: '200.00', promotionalPrice: '150.00' },
        },
      });
      const before = JSON.stringify(estimate);
      const { service } = buildService(estimate);

      for (const token of ['detailed-token', 'total-token']) {
        const response = await service.findPublicEstimateByToken(token);
        const json = JSON.parse(JSON.stringify(response));
        expect(json.customerPromotionsVisible).toBe(false);
        expect(json.termsPreservedAfterPayment).toBe(paid);
        expect(json.expiresAt).toBe(expiresAt.toISOString());
        for (const field of [
          'promotionExpiresAt', 'promotionLockedAt', 'customerDiscountAmount',
          'originalCustomerPriceT', 'discountAmount', 'originalPriceT',
        ]) expect(json).not.toHaveProperty(field);
        for (const field of [
          'regularPrice', 'regularCustomerPrice', 'promotionSnapshot',
          'rate', 'markup', 'dealerMarkup',
        ]) expect(json.pieces[0]).not.toHaveProperty(field);
        expect(JSON.stringify(json)).not.toContain('Private dealer offer');
        if (token === 'detailed-token') {
          expect(json.pieces[0].customerPrice).toBe('261.95');
          expect(json.pieces[0].customerSubtotal).toBe('261.95');
          expect(json.customerPriceT).toBe('261.95');
          expect(json.customerTaxAmount).toBe('18.34');
          expect(json.customerTotalPayable).toBe('280.29');
        } else {
          expect(json.pieces[0].customerPrice).toBe(0);
          expect(json.publicProjectTotal).toBeGreaterThanOrEqual(280.29);
        }
      }
      expect(JSON.stringify(estimate)).toBe(before);
    },
  );

  it('returns the detailed customer token with customer prices intact', async () => {
    const { service } = buildService();

    const result = await service.findPublicEstimateByToken('detailed-token');

    expect(result.publicPricingMode).toBe('detailed');
    expect(result.customerTotalPayable).toBe('280.29');
    expect(result.pieces[0].customerPrice).toBe('261.95');
    expect(result.pieces[0].diagramMetadata).toEqual({
      dimensionMode: 'STANDARD',
      hasCoating: false,
      hasPrivacy: false,
    });
    expect(result.installationSummary?.additionalServices[0].amount).toBe(
      '0.00',
    );
    expect(result.customerChargesSummary?.systemTotal).toBe('0.00');
    expect(result.customerChargesSummary?.dealerCreatedTotal).toBe('0.00');
    expect(result.customerChargesSummary?.lines[0]).toEqual(
      expect.objectContaining({
        origin: 'DEALER',
        source: 'CUSTOM',
        systemAmount: null,
        customerAmount: '400.00',
        pricingMode: null,
        pricingValue: null,
      }),
    );
  });

  it('uses the external dealer customer prices without exposing company installation cost', async () => {
    const estimate = sharedEstimateFixture();
    estimate.customerCharges = [
      {
        id: 1,
        origin: 'SYSTEM',
        source: 'INSTALLATION',
        sourceKey: 'INSTALLATION',
        sourceRefId: null,
        description: 'Installation',
        pricingMode: 'PERCENTAGE',
        pricingValue: '25.0000',
        systemAmountSnapshot: '400.00',
        sortOrder: 10,
      },
      {
        id: 2,
        origin: 'DEALER',
        source: 'CUSTOM',
        sourceKey: null,
        sourceRefId: null,
        description: 'Remove shutters',
        pricingMode: 'FINAL',
        pricingValue: '250.0000',
        systemAmountSnapshot: null,
        sortOrder: 1000,
      },
    ] as any;
    const { service } = buildService(estimate);

    const result = await service.findPublicEstimateByToken('detailed-token');

    expect(result.customerChargesSummary?.customerTotal).toBe('1875.00');
    expect(result).toMatchObject({ reportAmounts: {
      customerProjectTotal: 2155.29, customerServiceCharges: 1875,
    } });
    for (const field of ['company', 'profit', 'serviceEarnings', 'internal', 'internalCharges',
      'ownerProjectTotal', 'internalProjectTotal', 'installationBase', 'installationAfterDiscount']) {
      expect(result).not.toHaveProperty('reportAmounts.' + field);
    }
    expect(result.customerChargesSummary?.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          description: 'Installation',
          customerAmount: '500.00',
          systemAmount: null,
        }),
        expect.objectContaining({
          description: 'Remove shutters',
          customerAmount: '250.00',
          systemAmount: null,
        }),
      ]),
    );
    expect(result.installationSummary).toEqual(
      expect.objectContaining({
        installationAmount: '0.00',
        installationTotal: '0.00',
        permitFee: '0.00',
      }),
    );
    expect(result.installationSummary?.additionalServices[0].amount).toBe(
      '0.00',
    );
  });

  it('omits unused system charges from the customer link and its pending total', async () => {
    const estimate = sharedEstimateFixture();
    estimate.customerCharges = [
      {
        id: 3,
        origin: 'SYSTEM',
        source: 'CITY_FEE',
        sourceKey: 'CITY_FEE',
        sourceRefId: null,
        description: 'City Fee',
        pricingMode: 'SAME',
        pricingValue: '0.0000',
        usedInCustomerQuote: false,
        systemAmountSnapshot: null,
        sortOrder: 910,
      },
    ] as any;
    const { service } = buildService(estimate);

    const result = await service.findPublicEstimateByToken('detailed-token');

    expect(result.customerChargesSummary?.customerTotal).toBe('1525.00');
    expect(result.customerChargesSummary?.customerTotalIncomplete).toBe(false);
    expect(
      result.customerChargesSummary?.lines.some(
        (line: any) => line.description === 'City Fee',
      ),
    ).toBe(false);
  });

  it('returns one project total and removes every component price for the total token', async () => {
    const { service } = buildService();

    const result = await service.findPublicEstimateByToken('total-token');

    expect(result.publicPricingMode).toBe('total');
    expect(result.publicProjectTotal).toBe(1805.29);
    expect(result.publicProjectTotalIncomplete).toBe(true);
    expect(result.customerPriceT).toBe(0);
    expect(result.customerTaxAmount).toBe(0);
    expect(result.customerTotalPayable).toBe(0);
    expect(result.pieces[0].customerPrice).toBe(0);
    expect(result.pieces[0].customerSubtotal).toBe(0);
    expect(result.installationSummary?.installationAmount).toBe('0.00');
    expect(result.installationSummary?.installationTotal).toBe('0.00');
    expect(result.installationSummary?.additionalServices[0]).toEqual(
      expect.objectContaining({
        name: 'Concrete Cutting',
        amount: '0.00',
      }),
    );
    expect(result).not.toHaveProperty('priceT');
    expect(result.pieces[0]).not.toHaveProperty('price');
    expect(result.pieces[0]).not.toHaveProperty('rate');
  });

  it('creates an independent total-only token', async () => {
    const { prisma, service } = buildService();
    prisma.estimate.findUnique.mockResolvedValue({
      id: 9,
      idUser: 44,
      publicToken: 'detailed-token',
      publicTotalToken: null,
      publicTokenEnabled: true,
      dealerModeSnapshot: 'EXTERNAL',
      order: null,
      payments: [],
      status: { name: 'Active' },
      user: {
        dealerMode: 'EXTERNAL',
        role: { name: 'dealer' },
      },
    });
    prisma.estimate.update.mockImplementation(async ({ data }: any) => ({
      publicToken: 'detailed-token',
      publicTotalToken: data.publicTotalToken,
      publicTokenEnabled: data.publicTokenEnabled,
    }));

    const result = await service.getOrCreatePublicLinkToken(
      9,
      { id: 44, role: { name: 'dealer' } } as any,
      'total',
    );

    expect(result.pricingMode).toBe('total');
    expect(result.token).toMatch(/^total_[0-9a-f-]{36}$/);
    expect(result.token).not.toBe('detailed-token');
    expect(prisma.estimate.update.mock.calls[0][0].data).not.toHaveProperty('dealerModeSnapshot');
  });

  it.each([null, 'EXTERNAL'])('preserves saved %s conditions when the owner is now internal and requests its token', async mode => {
    const { prisma, service } = buildService();
    prisma.estimate.findUnique.mockResolvedValue({
      id: 9,
      idUser: 44,
      publicToken: 'detailed-token',
      publicTotalToken: null,
      publicTokenEnabled: true,
      dealerModeSnapshot: mode,
      order: null,
      payments: [],
      status: { name: 'Active' },
      user: {
        dealerMode: 'INTERNAL',
        role: { name: 'dealer' },
      },
    });
    prisma.estimate.update.mockResolvedValue({});

    const result = await service.getOrCreatePublicLinkToken(
      9,
      { id: 44, role: { name: 'dealer' } } as any,
      'detailed',
    );

    expect(prisma.estimate.update).not.toHaveBeenCalled();
    expect(result).toEqual({
      token: 'detailed-token',
      enabled: true,
      pricingMode: 'detailed',
    });
  });
});

describe.each(['detailed', 'total'] as const)('Estimate sharing permissions (%s)', (pricingMode) => {
  const actor = (id: number, name: NonNullable<AuthUser['role']>['name'] = 'dealer'): AuthUser => ({
    id, role: { name },
  });
  function sharingService() {
    const estimate = Object.assign(sharedEstimateFixture(), {
      publicTokenEnabled: true,
      order: null,
      payments: [],
    });
    const built = buildService(estimate);
    built.prisma.estimate.findUnique.mockResolvedValue(estimate);
    return { ...built, estimate };
  }

  it('marks only newly issued internal payment links for the first-payment choice', async () => {
    const { service, prisma, estimate } = sharingService();
    Object.assign(estimate, { dealerModeSnapshot: 'INTERNAL', publicToken: null, publicTotalToken: null });
    prisma.estimate.update.mockImplementation(async ({ data }) => ({ ...estimate, ...data }));
    const link = await service.getOrCreatePublicLinkToken(9, actor(44), pricingMode);
    expect(link.token).toMatch(pricingMode === 'total' ? /^total_v2_[a-f0-9-]{36}$/ : /^v2_[a-f0-9-]{36}$/);
  });

  it.each([
    ['owner', actor(44)], ['parent', actor(22)],
    ['grandparent', actor(11)], ['admin', actor(99, 'admin')],
  ])('allows %s to share the estimate owner customer link', async (_label, user) => {
    const { service, prisma, estimate } = sharingService();
    const result = await service.getOrCreatePublicLinkToken(9, user, pricingMode);
    expect(result).toEqual({
      token: pricingMode === 'total' ? estimate.publicTotalToken : estimate.publicToken,
      enabled: true,
      pricingMode,
    });
    expect(prisma.estimate.update).not.toHaveBeenCalled();
    await service.findPublicEstimateByToken(result.token!);
    expect(prisma.branding.findFirst).toHaveBeenCalledWith({
      where: { type: 'DEALER', userId: 44, isActive: true },
    });
  });

  it.each([
    ['unrelated dealer', actor(99)], ['sibling', actor(55)],
    ['descendant', actor(66)], ['operator', actor(99, 'operator')],
    ['client', actor(44, 'client')], ['technician', actor(44, 'technician')],
  ])('denies %s without creating or changing a token', async (_label, user) => {
    const { service, prisma } = sharingService();
    await expect(service.getOrCreatePublicLinkToken(9, user, pricingMode)).rejects.toThrow('not found');
    expect(prisma.estimate.update).not.toHaveBeenCalled();
  });

  it('does not enable an existing disabled token when an admin shares it', async () => {
    const { service, prisma, estimate } = sharingService();
    estimate.publicTokenEnabled = false;
    const result = await service.getOrCreatePublicLinkToken(9, actor(99, 'admin'), pricingMode);
    expect(result.enabled).toBe(false);
    expect(prisma.estimate.update).not.toHaveBeenCalled();
  });

  it('preserves saved conditions when the owner and the sharing ancestor have different modes', async () => {
    const { service, prisma, estimate } = sharingService();
    estimate.user.dealerMode = 'INTERNAL';
    const parent = Object.assign(actor(22), { dealerMode: 'EXTERNAL' });
    await service.getOrCreatePublicLinkToken(9, parent, pricingMode);
    expect(prisma.estimate.update).not.toHaveBeenCalled();
  });

  it('does not let an admin share a client-owned estimate', async () => {
    const { service, prisma, estimate } = sharingService();
    estimate.user.role.name = 'client';
    await expect(service.getOrCreatePublicLinkToken(9, actor(99, 'admin'), pricingMode)).rejects.toThrow('not found');
    expect(prisma.estimate.update).not.toHaveBeenCalled();
  });
});
