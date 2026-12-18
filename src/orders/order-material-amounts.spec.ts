import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { presentApiResponse, ResponsePrivacyInterceptor } from '@/common/response-privacy.interceptor';
import { scheduleAmounts } from '@/payment-plans/payment-schedule';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

function networkOrder(discount = false) {
  const estimate = {
    id: 8, idUser: 3, dealerModeSnapshot: 'EXTERNAL',
    user: { role: { name: 'dealer' }, dealerMode: 'EXTERNAL' },
    dealerNetworkSnapshot: {
      version: 1, rootMode: 'INTERNAL', billingIndex: 1, billingAccountId: 2,
      payerType: 'ACCOUNT_OWNER', billingTaxRate: '0.065',
      // Older networks have a frozen billing rate, but no tax rate per member.
      nodes: [
        { id: 1, level: 'DEALER', mode: 'INTERNAL' },
        { id: 2, level: 'SUBDEALER', mode: 'EXTERNAL' },
        { id: 3, level: 'DISTRIBUTOR', mode: 'EXTERNAL' },
      ],
      earningsPlan: { version: 2, planId: 1, name: 'Saved', revision: 1, basis: 'DEALER_MARKUP', percent: '50' },
    },
    networkRootPriceT: '1000', networkSubdealerPriceT: '1200', networkBillingPriceT: '1200',
    priceT: '1440', discountAmount: '144', taxAmount: '0', taxRate: '0', totalPayable: '1440',
    customerPriceT: '1728', customerTaxRate: '0.08', customerTaxAmount: '138.24', customerTotalPayable: '1866.24',
    rateT: '800', payments: [], installationJob: null, customerCharges: [],
    manualDiscount: discount ? { scope: 'MATERIAL', type: 'AMOUNT', value: '100', materialDiscountBasis: 'BEFORE_TAX' } : null,
    pieces: [{ qty: 2, rate: '400', networkPricing: {
      version: 1, billingIndex: 1, prices: ['500', '600', '720'], regularPrices: ['550', '660', '792'],
    } }],
  };
  return { id: 10, idEst: 8, userId: 3, dealerModeSnapshot: 'EXTERNAL', amount: '250',
    saleSubtotal: discount ? '1100' : '1200', rate: '800', deliveries: [], estimate };
}

describe('order detail material amounts', () => {
  let app: INestApplication;
  let order: ReturnType<typeof networkOrder>;
  const db = {
    order: { findUnique: jest.fn(async () => order) },
    estimate: { findUnique: jest.fn(async () => order.estimate) },
    user: { findUnique: jest.fn(async () => ({ parentDealerId: 2, parentDealer: { parentDealerId: 1 } })) },
  };
  beforeAll(async () => {
    const service = new OrdersService(db as any, null, null, null);
    const module = await Test.createTestingModule({
      controllers: [OrdersController], providers: [{ provide: OrdersService, useValue: service }],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalInterceptors(new ResponsePrivacyInterceptor());
    app.use((req: any, _res: unknown, next: () => void) => {
      const id = Number(req.headers['x-viewer']);
      req.user = { id, parentDealerId: id > 1 ? id - 1 : null,
        role: { name: id === 99 ? 'admin' : id === 98 ? 'operator' : 'dealer' } };
      next();
    });
    await app.init();
  });
  afterAll(async () => { await app.close(); });
  const detail = (id: number) => request(app.getHttpServer()).get('/orders/10').set('x-viewer', String(id));

  it('keeps the release signal and payment link within the existing billing projection', async () => {
    order = networkOrder();
    Object.assign(order, { status: { name: 'Awaiting release' } });
    order.estimate.payments.push({ type: 'MATERIAL', status: 'PAID', baseAmount: '250', netPaidBaseAmount: '225', refundedAmount: '25' });
    const raw = { ...order, paymentAnchor: 'estimate-payment', materialReleasePaymentStatus: 'DUE' };
    for (const id of [99, 98, 1, 2, 3]) {
      const { body } = await detail(id).expect(200);
      const viewer = { id, role: { name: id === 99 ? 'admin' : id === 98 ? 'operator' : 'dealer' } } as const;
      const [listed] = presentApiResponse([raw], viewer);
      for (const visible of [body, listed]) {
        if (id === 3) expect(visible).not.toHaveProperty('materialReleasePaymentStatus');
        else expect(visible.materialReleasePaymentStatus).toBe('DUE');
        expect(visible.estimate.dealerNetwork.canPay).toBe(id === 2);
      }
      expect(listed.paymentAnchor).toBe(id === 3 ? null : 'estimate-payment');
    }
    const legacy = { ...raw, estimate: { ...order.estimate, dealerNetworkSnapshot: null } };
    const owner = { id: 3, role: { name: 'client' } } as const;
    expect(presentApiResponse(legacy, owner)).toMatchObject({ materialReleasePaymentStatus: 'DUE' });
    for (const viewer of [undefined, { id: 3, role: { name: 'technician' as const } }, { id: 1, role: { name: 'dealer' as const } }]) {
      expect(presentApiResponse(legacy, viewer)).not.toHaveProperty('materialReleasePaymentStatus');
      expect(presentApiResponse(legacy, viewer).paymentAnchor).toBeNull();
    }
  });

  it.each([false, true])('uses one saved sale for price, promotion, tax and total, with discount %s', async discounted => {
    order = networkOrder(discounted);
    const saved = JSON.stringify(order);
    const billed = scheduleAmounts(order.estimate).material;
    expect(billed).toBe(discounted ? '1171.50' : '1278.00');
    for (const id of [99, 98, 1, 2]) {
      const { body } = await detail(id).expect(200);
      expect(body.orderMaterialAmounts).toEqual({
        customer: false, beforePromotion: '1320.00', promotionDiscount: '120.00', beforeDiscount: '1200.00',
        manualNetDiscount: discounted ? '100.00' : '0.00', subtotal: discounted ? '1100.00' : '1200.00',
        taxPercent: '6.50', taxAmount: discounted ? '71.50' : '78.00', total: billed,
      });
      expect(body.estimate.pieces[0]).not.toHaveProperty('networkPricing');
    }
    const { body } = await detail(3).expect(200);
    expect(body.orderMaterialAmounts).toEqual({
      customer: false, beforePromotion: '1584.00', promotionDiscount: '144.00', beforeDiscount: '1440.00',
      manualNetDiscount: '0.00', subtotal: '1440.00', taxPercent: '0.00', taxAmount: '0.00', total: '1440.00',
    });
    expect(body.estimate.manualDiscountSummary).toBeNull();
    expect(body.estimate.pieces[0]).not.toHaveProperty('networkPricing');
    expect(body).not.toHaveProperty('netProfit');
    expect(body.paymentSchedule).toBeNull();
    expect(JSON.stringify(order)).toBe(saved);
    expect(db.order.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({ estimate: expect.objectContaining({
        include: expect.objectContaining({ pieces: { select: { qty: true, rate: true, networkPricing: true } } }),
      }) }),
    }));
    await detail(44).expect(404);
  });

  it('keeps the saved billing tax when historical promotion data is missing', async () => {
    order = networkOrder();
    order.estimate.pieces = [];
    const { body } = await detail(2).expect(200);
    expect(body.orderMaterialAmounts).toMatchObject({
      beforePromotion: '1200.00', promotionDiscount: '0.00',
      taxPercent: '6.50', taxAmount: '78.00', total: '1278.00',
    });
  });

  it('uses the customer tax on internal sales, including networks with an internal payer', () => {
    const viewer = { id: 99, role: { name: 'admin' as const } };
    const source = networkOrder();
    const snapshot = source.estimate.dealerNetworkSnapshot;
    const internal = { ...source, dealerModeSnapshot: 'INTERNAL', saleSubtotal: '1728', estimate: {
      ...source.estimate, dealerModeSnapshot: 'INTERNAL', customerDiscountAmount: '10.25',
      dealerNetworkSnapshot: null,
    } };
    const network = { ...internal, estimate: { ...internal.estimate, networkBillingPriceT: '1728',
      dealerNetworkSnapshot: { ...snapshot, billingIndex: 2, billingAccountId: 2, payerType: 'CUSTOMER',
        nodes: snapshot.nodes.slice(0, 2).map(node => ({ ...node, mode: 'INTERNAL' })) },
    } };
    for (const raw of [internal, network]) {
      expect(presentApiResponse(raw, viewer, true).orderMaterialAmounts).toMatchObject({
        customer: true, beforePromotion: '1738.25', taxPercent: '8.00', taxAmount: '138.24', total: '1866.24',
      });
    }
  });

  it('preserves the direct client tax and historical allocation, including zero, without using the first payment', () => {
    const viewer = { id: 7, role: { name: 'client' as const } };
    const raw = { idEst: 8, amount: '25', saleSubtotal: '100.60',
      estimate: { idUser: 7, taxRate: '0.075', taxAmount: '7.55', discountAmount: '0' } };
    expect(presentApiResponse(raw, viewer, true).orderMaterialAmounts).toMatchObject({
      customer: false, taxPercent: '7.50', taxAmount: '7.55', total: '108.15',
    });
    const discounted = { ...raw, saleSubtotal: '0', estimate: { ...raw.estimate,
      manualDiscountSummary: { material: { tax: '0', netDiscount: '100.60' } },
    } };
    const visible = presentApiResponse(discounted, viewer, true);
    expect(visible.orderMaterialAmounts).toMatchObject({ beforeDiscount: '100.60', taxAmount: '0.00', total: '0.00' });
    expect(visible).not.toHaveProperty('serviceEarnings');
    expect(presentApiResponse(visible)).not.toHaveProperty('orderMaterialAmounts');
    expect(presentApiResponse(raw, viewer)).not.toHaveProperty('orderMaterialAmounts');
    expect(presentApiResponse(raw, { id: 7, role: { name: 'technician' } }, true)).not.toHaveProperty('orderMaterialAmounts');
  });
});
