import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { EstimatesService } from './estimates.service';
import { EstimateCustomerChargesService } from './estimate-customer-charges.service';
import { EstimatePieceCalculatorService } from './calculation/estimate-piece-calculator.service';
import { EstimatesController } from './estimates.controller';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { scheduleAmounts } from '@/payment-plans/payment-schedule';
import { buildPublicEstimateData } from './public-share/public-estimate-data';
import { UpdateEstimateHeaderDto } from './dto/estimate-header.dto';
import { ValidationPipe } from '@nestjs/common';

const admin: any = { id: 1, role: { name: 'admin' } };
const dealer: any = { id: 7, role: { name: 'dealer' } };
const savedPlan = {
  version: 2, planId: 15, revision: 1, name: 'Original plan', basis: 'EXPECTED_PROFIT', percent: '25',
};

function fixture() {
  let estimate: any = {
    id: 1, number: '190001', idUser: 7, status: { id: 1, name: 'Active' },
    order: null, payments: [], materialRevisions: [], installationJob: null,
    pieces: [{ id: 2, qty: 1, mark: 'W1', dealerMarkup: '0' }],
    dealerModeSnapshot: null, dealerEarningsPlanSnapshot: null, dealerNetworkSnapshot: null,
    paymentPlanSnapshot: { version: 1, name: 'Previous terms', definition: {} },
    ownerMarkupSnapshot: '.755125', customerTaxRate: '.07', units: 1,
    rateT: '100', priceT: '175.51', netProfit: '75.51', customerPriceT: '175.51', netProfitD: '0',
    totalPayable: '187.80', customerTotalPayable: '187.80',
    user: { id: 7, username: 'converted-client', parentDealerId: null, isTaxExempt: false,
      markupOverride: null, dealerMode: 'INTERNAL', dealerEarningsPlanId: 15,
      role: { name: 'dealer', markup: new Prisma.Decimal('.15') } },
  };
  const activePlan = { id: 15, revision: 2, name: 'Current plan', basis: 'EXPECTED_PROFIT',
    percent: new Prisma.Decimal('30'), isActive: true };
  const tx: any = {
    $queryRaw: jest.fn(async strings => strings.join(' ').includes('FROM DealerEarningsPlan') ? [activePlan] : [{ id: 1 }]),
    estimate: {
      findUnique: jest.fn(async () => ({ ...estimate })),
      findMany: jest.fn(async () => [{ ...estimate }]),
      updateMany: jest.fn(),
      update: jest.fn(async ({ data }) => {
        Object.assign(estimate, data);
        if (data.dealerEarningsPlanSnapshot === Prisma.DbNull) estimate.dealerEarningsPlanSnapshot = null;
        if (data.status?.connect) estimate.status = { id: 1, name: 'Active' };
        return { ...estimate };
      }),
    },
    user: {
      findUnique: jest.fn(async () => estimate.user),
      findUniqueOrThrow: jest.fn(async () => estimate.user),
      findMany: jest.fn(async () => []),
    },
    estimateStatus: { findUnique: jest.fn(async () => ({ id: 1, name: 'Active' })) },
    globalParameter: { findUnique: jest.fn(async ({ where }) => ({ value: where.key === 'SALES_TAX' ? '.07' : '30' })) },
    piece: { update: jest.fn() },
    pieceMuntin: { deleteMany: jest.fn() },
    estimateAgreement: { findMany: jest.fn(async () => []) },
  };
  tx.$transaction = jest.fn(async work => {
    const before = { ...estimate };
    try { return await work(tx); }
    catch (error) { estimate = before; throw error; }
  });
  const calculator = new EstimatePieceCalculatorService({} as any, {} as any);
  const calculate = jest.spyOn(calculator, 'calculatePieceMetrics').mockImplementation(async (input, markup) => {
    const rate = new Decimal(100), price = rate.mul(markup.plus(1));
    return { ...input, rate, price, customerPrice: price, subtotal: price, customerSubtotal: price,
      markup, dealerMarkupDecimal: new Decimal(0), netProfit: price.minus(rate), netProfitD: new Decimal(0),
      dpPosPsf: new Decimal(0), dpNegPsf: new Decimal(0) } as any;
  });
  const logs = { log: jest.fn() };
  const workflow = { assertEstimateEditAllowed: jest.fn(), refreshUnpaidDealerMeasurements: jest.fn(), refreshAfterEstimateChange: jest.fn() };
  const service = new EstimatesService(tx, logs as any, {} as any, {} as any, calculator,
    {} as any, workflow as any, new EstimateCustomerChargesService(tx), { eligible: jest.fn(async () => []) } as any, {} as any);
  return { service, tx, estimate: () => estimate, activePlan, calculate, logs };
}

function taxFixture(mode = 'EXTERNAL') {
  const f = fixture();
  f.tx.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const sql = strings.join(' ');
    if (sql.includes('FROM DealerEarningsPlan')) return [f.activePlan];
    if (sql.includes('FROM User')) return [{ ...f.estimate().user, dealerMode: mode }];
    return [{ id: 1, dealerEarningsPlanSnapshot: f.estimate().dealerEarningsPlanSnapshot }];
  });
  f.tx.branding = { findFirst: jest.fn().mockResolvedValue(null) };
  f.tx.sysConf = { findMany: jest.fn().mockResolvedValue([]) };
  f.tx.estimate.findUniqueOrThrow = f.tx.estimate.findUnique;
  f.tx.piece.findMany = jest.fn(async () => f.estimate().pieces);
  Object.assign(f.estimate(), {
    paymentPlanSnapshot: null, customerCharges: [], dealerModeSnapshot: mode,
    dealerEarningsPlanSnapshot: mode === 'INTERNAL' ? savedPlan : null,
    taxRate: '.07', taxAmount: '58.80', customerTaxRate: '0',
    customerTaxAmount: '0', customerTotalPayable: '1025',
    priceT: '840', rateT: '700', totalPayable: '898.80', customerPriceT: '1025',
    pieces: [{ id: 1, idSyst: 1, idConf: 1, qty: 1, price: '840', rate: '700',
      customerPrice: '1025', customerSubtotal: '1025', dealerMarkup: '0.22' }],
  });
  const controller = new EstimatesController(f.service, null, null, null);
  const pipe = new ValidationPipe({ transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } });
  return {
    ...f,
    preview: (rate: string) => controller.getDiscount(1, { user: dealer } as any, rate),
    save: async (body: UpdateEstimateHeaderDto) => controller.updateEstimateHeader(1,
      await pipe.transform(body, { type: 'body', metatype: UpdateEstimateHeaderDto }), { user: dealer } as any),
  };
}

describe('Customer percentage in estimate preview and header autosave', () => {
  it.each(['EXTERNAL', 'INTERNAL'])('keeps half cents consistent through the customer report and %s payment basis', async mode => {
    const f = taxFixture(mode);
    const preview = await f.preview('7.14');
    expect(preview.editorAmounts.customer).toMatchObject({ taxAmount: 73.19, total: 1098.19 });
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
    const saved = await f.save({ customerTaxPercent: '7.14' });
    const view = presentApiResponse(saved, dealer, true);
    expect(view.customerTaxPercent).toBe('7.14');
    expect(view.editorAmounts.customer).toEqual(preview.editorAmounts.customer);
    expect(view.reportAmounts.customer).toMatchObject({ taxAmount: 73.19, total: 1098.19 });
    expect(Number(saved.totalPayable)).toBe(898.8);
    expect(scheduleAmounts(saved).material).toBe(mode === 'INTERNAL' ? '1098.19' : '898.80');
    const shared = buildPublicEstimateData(saved, null, saved.pieces, 'detailed');
    expect(Number(shared.customerTaxAmount)).toBe(73.19);
    expect(Number(shared.customerTotalPayable)).toBe(1098.19);
    expect(shared).not.toHaveProperty('customerTaxPercent');
    expect(shared.pieces[0]).not.toHaveProperty('dealerMarkup');
    expect(presentApiResponse(saved, { id: 7, role: { name: 'client' } })).not.toHaveProperty('customerTaxPercent');
  });

  it('normalizes old fractional inputs before multiplying and accepts an explicit zero', async () => {
    const f = taxFixture();
    const saved = await f.save({ customerTaxRate: 7.14 / 100 });
    expect(Number(saved.customerTaxRate)).toBe(0.0714);
    expect(Number(saved.customerTaxAmount)).toBe(73.19);
    expect(Number((await f.save({ customerTaxPercent: '0' })).customerTotalPayable)).toBe(1025);
    const preview = await f.preview('2.675');
    const rounded = await f.save({ customerTaxPercent: '2.675' });
    expect(Number(rounded.customerTaxRate)).toBe(0.0268);
    expect(preview.editorAmounts.customer.taxAmount).toBe(Number(rounded.customerTaxAmount));
  });

  it('preserves historical amounts on contact changes, omitted tax and equivalent rates', async () => {
    const f = taxFixture();
    Object.assign(f.estimate(), { customerTaxRate: '0.0714', customerTaxAmount: '73.18', customerTotalPayable: '1098.18' });
    expect((await f.preview('7.140')).editorAmounts.customer.total).toBe(1098.18);
    for (const input of [{}, { customerTaxRate: 7.14 / 100 }, { customerTaxPercent: '7.14' }]) {
      const updated = await f.save({ ...input, customerFirstName: 'Updated' });
      expect(updated.customerTotalPayable).toBe('1098.18');
    }
    expect(f.tx.piece.findMany).not.toHaveBeenCalled();
    expect(f.tx.estimate.update).toHaveBeenCalledTimes(3);
  });

  it('rejects ambiguous and invalid percentage edits without changing the estimate', async () => {
    const f = taxFixture();
    for (const input of [{ customerTaxRate: .07, customerTaxPercent: '7' }, { customerTaxPercent: '-2' },
      { customerTaxPercent: 'Infinity' }, { customerTaxPercent: '' }, { customerTaxPercent: '100000000' }]) {
      await expect(f.save(input)).rejects.toThrow('Invalid customer tax');
    }
    f.estimate().dealerModeSnapshot = null;
    await expect(f.save({ customerTaxPercent: '7' })).rejects.toThrow('Forbidden');
    f.estimate().dealerModeSnapshot = 'EXTERNAL';
    f.estimate().user.role.name = 'client';
    await expect(f.save({ customerTaxPercent: '7' })).rejects.toThrow('Forbidden');
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
  });
});

describe('Saved estimates when their owner changes role or dealer mode', () => {
  it('previews customer sales tax using the same saved pieces as header save, without changing terms', async () => {
    const f = fixture();
    f.tx.branding = { findFirst: jest.fn().mockResolvedValue(null) };
    f.tx.sysConf = { findMany: jest.fn().mockResolvedValue([]) };
    Object.assign(f.estimate(), {
      paymentPlanSnapshot: null, customerCharges: [], dealerModeSnapshot: 'EXTERNAL',
      taxRate: '0', customerTaxRate: '0', customerTaxAmount: '0', customerTotalPayable: '100.60',
      priceT: '80', rateT: '50', totalPayable: '80', customerPriceT: '100.60',
      pieces: [{ id: 1, idSyst: 1, idConf: 1, qty: 2, price: '40', rate: '25', customerPrice: '50.30', dealerMarkup: '0.2575' }],
    });
    const original = JSON.stringify(f.estimate());
    const controller = new EstimatesController(f.service, null, null, null);
    const preview = (actor: typeof dealer, rate: string) => controller.getDiscount(1, { user: actor } as any, rate);
    const result = await preview(dealer, '7.5');
    const shown = presentApiResponse(result, dealer, true);
    expect(shown.editorAmounts.customer).toMatchObject({ subtotal: 100.60, taxAmount: 7.55, total: 108.15 });
    expect(shown.editorAmounts.customerProjectTotal).toBe(108.15);
    expect(shown.materialPricing.at(-1).total).toBe('108.15');
    expect(presentApiResponse(result, admin, true)).not.toHaveProperty('editorAmounts');
    expect((await preview(admin, '0')).editorAmounts.customerProjectTotal).toBe(100.60);
    await expect(preview(dealer, '-2')).rejects.toThrow('Invalid customer tax');
    await expect(preview({ id: 7, role: { name: 'client' } }, '7')).rejects.toThrow('Forbidden');
    await expect(preview({ id: 44, role: { name: 'dealer' } }, '7')).rejects.toThrow('not found');
    expect(JSON.stringify(f.estimate())).toBe(original);
    expect(f.tx.$transaction).not.toHaveBeenCalled();
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
    expect(f.calculate).not.toHaveBeenCalled();
    f.estimate().order = { id: 4 };
    await expect(preview(dealer, '7')).rejects.toThrow('already has an order');
  });

  it('lets dealer and administrator list an old client estimate without changing its terms or amounts', async () => {
    const f = fixture(), original = JSON.stringify(f.estimate());
    for (const actor of [dealer, admin]) {
      const rows = await f.service.findAllForUser(actor);
      expect(rows[0]).toMatchObject({ dealerModeSnapshot: null, dealerEarningsPlanSnapshot: null, priceT: '175.51' });
      expect(rows[0].dealerEarnings).toBeNull();
    }
    expect(JSON.stringify(f.estimate())).toBe(original);
    expect(f.tx.estimate.updateMany).not.toHaveBeenCalled();
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
  });

  it('only exposes the saved fulfillment summary to authorized viewers of the estimate', async () => {
    const f = fixture();
    f.tx.branding = { findFirst: jest.fn().mockResolvedValue(null) };
    Object.assign(f.estimate(), { pieces: [], paymentPlanSnapshot: null, customerCharges: [],
      fulfillment: { choice: 'PICKUP', quote: null, revision: 'private' } });
    const load = (user: typeof dealer) => f.service.findOneForUser(1, user, { refreshDraftPlan: false });
    for (const viewer of [dealer, admin]) {
      const result = await load(viewer);
      expect(result.fulfillmentSummary).toEqual({ choice: 'PICKUP', deliveryTotal: null });
      expect(result).not.toHaveProperty('fulfillment');
    }
    const operator = await load({ id: 2, role: { name: 'operator' } });
    expect(operator).not.toHaveProperty('fulfillmentSummary');
    expect(operator).not.toHaveProperty('fulfillment');
    await expect(load({ id: 45, role: { name: 'client' } })).rejects.toThrow('not found');
  });

  it('does not synchronize or write terms when the dealer opens one estimate', async () => {
    const f = fixture(), original = JSON.stringify(f.estimate());
    jest.spyOn(f.service, 'estimate').mockResolvedValue(f.estimate());
    await f.service.findOneForUser(1, dealer);
    expect(JSON.stringify(f.estimate())).toBe(original);
    expect(f.tx.estimate.updateMany).not.toHaveBeenCalled();
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
  });

  it('keeps the complete administrator list available when an old conversion left one earnings plan missing', async () => {
    const f = fixture();
    const broken = { ...f.estimate(), dealerModeSnapshot: 'INTERNAL' };
    f.tx.estimate.findMany.mockResolvedValue([broken, { ...f.estimate(), id: 2, number: '190002' }]);
    const original = JSON.stringify(broken);
    const rows = await f.service.findAllForUser(admin);
    expect(rows.map(row => row.id)).toEqual([1, 2]);
    expect(rows[0]).toMatchObject({ priceT: '175.51', dealerEarnings: null, materialProfits: null,
      earningsReview: { status: 'PENDING_REVIEW', code: 'INVALID_SAVED_EARNINGS_PLAN' } });
    expect(rows[1]).not.toHaveProperty('earningsReview');
    expect(JSON.stringify(broken)).toBe(original);
    expect(f.tx.estimate.updateMany).not.toHaveBeenCalled();
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
  });

  it('captures internal mode, assigned earnings, owner markup and payment terms together only on recalculate', async () => {
    const f = fixture();
    await f.service.recalculateEstimate(1, admin);
    expect(f.estimate()).toMatchObject({ dealerModeSnapshot: 'INTERNAL', dealerEarningsPlanSnapshot: {
      version: 2, planId: 15, revision: 2, name: 'Current plan', percent: '30',
    } });
    expect(f.estimate().ownerMarkupSnapshot.toString()).toBe('0.15');
    expect(f.estimate().priceT.toString()).toBe('115');
    expect(f.estimate().paymentPlanSnapshot.name).toBe('Material upfront / installation before work');
    expect(f.tx.estimate.update).toHaveBeenCalledTimes(1);
    expect(f.tx.estimate.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      dealerModeSnapshot: 'INTERNAL', dealerEarningsPlanSnapshot: expect.objectContaining({ planId: 15 }),
      paymentPlanSnapshot: expect.objectContaining({ version: 1 }), ownerMarkupSnapshot: expect.any(Prisma.Decimal),
    }) }));
  });

  it('does not replace a valid saved internal arrangement when its catalog or assigned plan changes', async () => {
    const f = fixture();
    Object.assign(f.estimate(), { dealerModeSnapshot: 'INTERNAL', dealerEarningsPlanSnapshot: savedPlan });
    f.estimate().user.dealerEarningsPlanId = 99;
    await f.service.recalculateEstimate(1, admin);
    expect(f.estimate().dealerEarningsPlanSnapshot).toEqual(savedPlan);
    expect(f.estimate().paymentPlanSnapshot.name).toBe('Previous terms');
    expect(f.tx.$queryRaw.mock.calls.some(([strings]: any) => strings.join(' ').includes('FROM DealerEarningsPlan'))).toBe(false);
  });

  it('can capture a missing internal earnings plan during an explicit recalculate', async () => {
    const f = fixture();
    f.estimate().dealerModeSnapshot = 'INTERNAL';
    await f.service.recalculateEstimate(1, admin);
    expect(f.estimate().dealerEarningsPlanSnapshot).toMatchObject({ planId: 15, revision: 2 });
  });

  it('uses the new role payment terms when reactivating instead of restoring the previous role plan', async () => {
    const f = fixture();
    f.estimate().status.name = 'Canceled';
    f.estimate().paymentPlanSnapshot.locked = { at: 'old' };
    await f.service.reactivateEstimate(1, admin);
    expect(f.estimate().dealerModeSnapshot).toBe('INTERNAL');
    expect(f.estimate().dealerEarningsPlanSnapshot).toMatchObject({ planId: 15, revision: 2 });
    expect(f.estimate().paymentPlanSnapshot.name).toBe('Material upfront / installation before work');
    expect(f.estimate().paymentPlanSnapshot).not.toHaveProperty('locked');
  });

  it.each(['EXTERNAL', 'client'])('moves an old internal estimate to %s only during recalculate', async roleOrMode => {
    const f = fixture();
    Object.assign(f.estimate(), { dealerModeSnapshot: 'INTERNAL', dealerEarningsPlanSnapshot: savedPlan });
    if (roleOrMode === 'client') f.estimate().user.role.name = 'client';
    else f.estimate().user.dealerMode = roleOrMode;
    await f.service.recalculateEstimate(1, admin);
    expect(f.estimate().dealerModeSnapshot).toBe(roleOrMode === 'client' ? null : 'EXTERNAL');
    expect(f.estimate().dealerEarningsPlanSnapshot).toBeNull();
  });

  it('retains client mode when its stored user dealerMode is the default EXTERNAL', async () => {
    const f = fixture();
    Object.assign(f.estimate().user, { role: { name: 'client', markup: '.755125' }, dealerMode: 'EXTERNAL' });
    await f.service.recalculateEstimate(1, admin);
    expect(f.estimate().dealerModeSnapshot).toBeNull();
    expect(f.estimate().dealerEarningsPlanSnapshot).toBeNull();
  });

  it.each([null, 0])('rolls back conversion and prices when no usable earnings plan is assigned (%s)', async id => {
    const f = fixture();
    f.estimate().user.dealerEarningsPlanId = id;
    const before = JSON.stringify(f.estimate());
    await expect(f.service.recalculateEstimate(1, admin)).rejects.toThrow('Assign an earnings plan');
    expect(JSON.stringify(f.estimate())).toBe(before);
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
    expect(f.tx.piece.update).not.toHaveBeenCalled();
  });

  it('rejects a malformed saved arrangement before writing any recalculated prices', async () => {
    const f = fixture();
    Object.assign(f.estimate(), { dealerModeSnapshot: 'INTERNAL', dealerEarningsPlanSnapshot: { version: 2 } });
    const original = JSON.stringify(f.estimate());
    await expect(f.service.recalculateEstimate(1, admin)).rejects.toThrow();
    expect(JSON.stringify(f.estimate())).toBe(original);
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
    expect(f.tx.piece.update).not.toHaveBeenCalled();
  });

  it('leaves the original estimate untouched when the newly assigned plan is unavailable', async () => {
    const f = fixture(), original = JSON.stringify(f.estimate());
    f.activePlan.isActive = false;
    await expect(f.service.recalculateEstimate(1, admin)).rejects.toThrow('unavailable');
    expect(JSON.stringify(f.estimate())).toBe(original);
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
    expect(f.tx.piece.update).not.toHaveBeenCalled();
  });

  it.each([
    { order: { id: 8 } },
    { payments: [{ type: 'MATERIAL', status: 'PAID', stripeSessionId: null }] },
    { payments: [{ type: 'MATERIAL', status: 'PENDING', stripeSessionId: 'cs_1' }] },
    { status: { name: 'Ordered' } },
  ])('keeps existing recalculate restrictions for %j', async patch => {
    const f = fixture();
    Object.assign(f.estimate(), patch);
    const original = JSON.stringify(f.estimate());
    await expect(f.service.recalculateEstimate(1, admin)).rejects.toThrow();
    expect(JSON.stringify(f.estimate())).toBe(original);
    expect(f.tx.estimate.update).not.toHaveBeenCalled();
    expect(f.tx.piece.update).not.toHaveBeenCalled();
  });
});
