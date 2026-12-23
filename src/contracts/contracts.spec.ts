import { agreementIssuerFooter, agreementQuoteReport, changeOrderHtml, ContractPdfService } from './contract-pdf.service';
import { PaymentsService } from '@/payments/payments.service';
import { PaymentType, Prisma } from '@prisma/client';
import { getAgreementPaymentRequirement, requireSignedAgreementForPayment } from './agreement-payment';
import { EstimatePdfHtmlBuilder } from '@/estimates/pdf/estimate-pdf-html.builder';
import { randomUUID } from 'crypto';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { PDFDocument } from 'pdf-lib';
import { ContractsService } from './contracts.service';
import { ContractStorageService } from './contract-storage.service';
import {
  agreementContent,
  agreementMatches,
  agreementScopes,
  canonicalJson,
  invalidateChangedAgreements,
  loadAgreementContent,
  sha256,
  withAgreementTransaction,
} from './agreement-content';
import { buildPublicEstimateData } from '@/estimates/public-share/public-estimate-data';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { defaultPlan } from '@/payment-plans/payment-plan';
import { installmentContext } from '@/payment-plans/payment-schedule';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { ContractsController, PublicContractsController } from './contracts.controller';
import { rememberCustomerDeposit } from './customer-change-reference';
import { ROLES_KEY } from '@/auth/roles.decorator';

jest.mock('@/estimates/reporting/estimate-piece-diagram-metadata', () => ({
  attachEstimatePieceDiagramMetadata: async (_db: unknown, pieces: unknown[]) =>
    pieces,
}));
const dealer = { id: 7, role: { name: 'dealer' as const } };
const token = 'f4318ac1-ae5f-4acd-b026-1420d033405c';
const strokes = [
  [
    { x: 0.1, y: 0.6 },
    { x: 0.2, y: 0.2 },
    { x: 0.3, y: 0.7 },
    { x: 0.4, y: 0.3 },
    { x: 0.5, y: 0.5 },
  ],
];

export function contractEstimateFixture(): any {
  return {
    id: 1,
    idUser: 7,
    number: '190001',
    name: 'Test project',
    date: new Date('2026-09-13T12:00:00Z'),
    expiresAt: new Date('2099-10-13T12:00:00Z'),
    publicToken: token,
    publicTotalToken: `total_${token}`,
    publicTokenEnabled: true,
    user: {
      id: 7,
      isActive: true,
      role: { name: 'dealer' },
      dealerMode: 'EXTERNAL',
    },
    status: { name: 'Active' },
    order: null,
    payments: [],
    dealerModeSnapshot: 'EXTERNAL',
    agreementRevision: 0,
    rateT: '600.00',
    priceT: '800.00',
    netProfit: '200.00',
    taxRate: '.07',
    taxAmount: '56.00',
    totalPayable: '856.00',
    customerPriceT: '1000.00',
    customerTaxRate: '.07',
    customerTaxAmount: '70.00',
    customerTotalPayable: '1070.00',
    customerFirstName: 'Jane',
    customerLastName: 'Rivera',
    customerEmail: 'jane@example.test',
    customerPhone: '+13055550111',
    customerStreet: '123 Example Street',
    customerCity: 'Miami',
    customerState: 'FL',
    customerPostalCode: '33101',
    installationJob: null,
    customerCharges: [],
    manualDiscount: null,
    pieces: [
      {
        id: 2,
        mark: 'W1',
        qty: 1,
        width: 48,
        height: 60,
        highBottom: false,
        screen: false,
        idProd: 1,
        idBrand: 1,
        idSyst: 1,
        idConf: 1,
        idFC: 1,
        idCryst: 1,
        idTint: 1,
        idCoat: 1,
        idPrivacy: 1,
        prod: { id: 1, name: 'Window' },
        bran: { id: 1, name: 'Example' },
        syst: { id: 1, name: 'Series A' },
        conf: { id: 1, conf: 'Fixed' },
        fColor: { id: 1, color: 'White' },
        cryst: { id: 1, glass: 'Clear laminated' },
        tin: { id: 1, color: 'Clear' },
        coat: { id: 1, name: 'None' },
        privacyOption: { id: 1, name: 'None' },
        activeOption: { id: 1, name: 'None' },
        preparationOption: { id: 1, name: 'None' },
        sillOption: { id: 1, name: 'Standard' },
        reinforcementOption: { id: 1, name: 'None' },
        rate: '600',
        price: '800',
        netProfit: '200',
        customerPrice: '1000.00',
        customerSubtotal: '1000.00',
        pieceMuntin: null,
      },
    ],
  };
}

function contentHash(estimate: any) {
  return sha256(
    canonicalJson(
      agreementContent(
        JSON.parse(
          JSON.stringify(
            buildPublicEstimateData(
              estimate,
              null,
              estimate.pieces,
              'detailed',
            ),
          ),
        ),
      ),
    ),
  );
}

describe('Contract content policy', () => {
  it.each(['detailed', 'total'] as const)('renders frozen external issuer in %s agreements without inferring a synthetic owner', (mode) => {
    const estimate = contractEstimateFixture();
    const snapshot = {
      ...buildPublicEstimateData(estimate, { type: 'COMPANY', name: 'Authentic Evolution', phone: 'company-phone', email: 'company@example.com' }, estimate.pieces, mode),
      externalDealerPresentation: { name: 'Pepe <Ernandez>', phone: 'owner-phone', email: 'owner@example.com' },
    };
    const report = agreementQuoteReport(snapshot);
    const view = mode === 'total' ? 'dealer_public_total' : 'dealer_public';
    const html = EstimatePdfHtmlBuilder.build(report, view, {}, undefined, undefined, true);
    const footer = EstimatePdfHtmlBuilder.buildFooterTemplate(report, view, true);
    expect(html).toContain('Pepe &lt;Ernandez&gt;');
    expect(html).toContain('owner-phone');
    expect(html).toContain('owner@example.com');
    expect(html).toContain('Generated with Authentic Evolution');
    expect(html).not.toContain('company-phone');
    expect(html).not.toContain('company@example.com');
    expect(footer).toContain('This estimate is issued by Pepe &lt;Ernandez&gt;');
    expect(footer).toContain('href="http://www.authenticevolutionco.com"');
    expect(agreementContent(snapshot)).toEqual(agreementContent({ ...snapshot, externalDealerPresentation: undefined }));
    expect(agreementScopes(snapshot)).toEqual(agreementScopes({ ...snapshot, externalDealerPresentation: undefined }));
  });

  it.each(['detailed', 'total'] as const)('keeps the %s quote breakdown on the version used for signing', mode => {
    const estimate = contractEstimateFixture();
    const snapshot = JSON.parse(JSON.stringify(buildPublicEstimateData(estimate, null, estimate.pieces, mode)));
    const before = JSON.stringify(snapshot);
    estimate.pieces.push({ ...estimate.pieces[0], id: 3, qty: 4, prod: { name: 'Mullion' } });
    const report = agreementQuoteReport(snapshot);
    const html = EstimatePdfHtmlBuilder.build(report, mode === 'total' ? 'dealer_public_total' : 'dealer_public');
    expect(report.units).toBe(1);
    expect(html).toContain('Window: 1');
    expect(html).not.toContain('Mullion: 4');
    expect(JSON.stringify(snapshot)).toBe(before);
  });

  it.each([undefined, null])('does not infer hybrid branding for a legacy/explicitly excluded agreement (%p)', (issuer) => {
    const estimate = contractEstimateFixture();
    const snapshot = {
      ...buildPublicEstimateData(estimate, { type: 'COMPANY', name: 'Historical Company' }, estimate.pieces, 'detailed'),
      externalDealerPresentation: issuer,
    };
    const report = agreementQuoteReport(snapshot);
    const html = EstimatePdfHtmlBuilder.build(report, 'dealer_public', {}, undefined, undefined, Boolean(issuer));
    expect(html).toContain('Historical Company');
    expect(html).not.toContain('Generated with Authentic Evolution');
    expect(html).not.toContain('Independent Distributor');
    expect(agreementIssuerFooter(snapshot)).toBe('');
  });

  it('uses the saved issuer for new change orders and acceptance receipts', async () => {
    const snapshot = {
      branding: { name: 'Platform Company', phone: 'company-phone', email: 'company@example.com' },
      number: '190001',
      externalDealerPresentation: { name: 'Pepe <Ernandez>', phone: 'owner-phone', email: 'owner@example.com' },
      changeOrder: { number: 2, baseRevision: 1, items: [], changedCharges: [], previousTotal: '100', newTotal: '120', difference: '20' },
    };
    const changeHtml = changeOrderHtml(snapshot);
    expect(changeHtml).toContain('Pepe &lt;Ernandez&gt;');
    expect(changeHtml).toContain('Independent Distributor');
    expect(changeHtml).not.toContain('Platform Company');
    expect(changeHtml).not.toContain('company-phone');
    const page = { setContent: jest.fn(), pdf: jest.fn().mockResolvedValue(Buffer.from('pdf')) };
    const service = new ContractPdfService();
    jest.spyOn(service as any, 'browser').mockImplementation(async (work: any) => work({ newPage: async () => page }));
    await service.receipt({ agreement: { snapshot, contract: { name: 'Dealer terms' }, pricingMode: 'detailed' }, signerName: 'Jane', strokes, signedAt: new Date() });
    const receiptHtml = page.setContent.mock.calls[0][0];
    expect(receiptHtml).toContain('Pepe &lt;Ernandez&gt;');
    expect(receiptHtml).not.toContain('Platform Company');
    expect(receiptHtml).not.toContain('company@example.com');
    expect(page.pdf).toHaveBeenCalledWith(expect.objectContaining({
      displayHeaderFooter: true,
      footerTemplate: expect.stringContaining('This estimate is issued by Pepe &lt;Ernandez&gt;'),
    }));
    page.pdf.mockClear();
    await service.changeOrder(snapshot);
    expect(page.pdf).toHaveBeenCalledWith(expect.objectContaining({
      footerTemplate: expect.stringContaining('href="http://www.authenticevolutionco.com"'),
    }));
  });

  it('detects changes to either simultaneous discount through the agreed amounts', () => {
    const estimate = contractEstimateFixture();
    estimate.dealerModeSnapshot = 'INTERNAL';
    estimate.user.dealerMode = 'INTERNAL';
    estimate.installationJob = {
      status: 'REQUESTED',
      quotes: [{ status: 'DRAFT', total: '500', baseAmount: '500', lines: [] }],
    };
    estimate.manualDiscount = {
      scope: 'MULTIPLE',
      material: { type: 'AMOUNT', value: '100' },
      installation: { type: 'AMOUNT', value: '50' },
    };
    const scopes = () => agreementScopes(buildPublicEstimateData(estimate, null, estimate.pieces, 'detailed'));
    const original = scopes();
    const saved = { materialHash: original.materialHash, chargesSnapshot: original.charges };
    const matches = () => agreementMatches(saved, { ...scopes(), legacyContentHash: '' });
    // The agreement follows the resulting prices, as it does for single discounts.
    estimate.manualDiscount.material = { type: 'PERCENTAGE', value: '10' };
    estimate.manualDiscount.installation = { type: 'PERCENTAGE', value: '10' };
    expect(matches()).toBe(true);
    estimate.manualDiscount.material.value = '20';
    expect(matches()).toBe(false);
    expect(scopes().materialHash).not.toBe(original.materialHash);
    estimate.manualDiscount.material.value = '10';
    estimate.manualDiscount.installation.value = '20';
    expect(matches()).toBe(false);
    expect(scopes().materialHash).toBe(original.materialHash);
    expect(scopes().charges.total).toBe('400.00');
  });

  it.each(['MATERIAL', 'INSTALLATION', 'PROJECT'])(
    'preserves the exact legacy %s discount agreement payload',
    scope => {
      const discount = {
        scope, type: 'AMOUNT', value: '20', base: '500.00', discount: '20.00',
        projectBefore: '1000.00', projectTotal: '980.00',
        material: { before: '500.00', discount: '0.00', total: '500.00' },
        installation: { before: '500.00', discount: '20.00', total: '480.00' },
        permit: { before: '0.00', discount: '0.00', total: '0.00' },
        city: { before: '0.00', discount: '0.00', total: '0.00' },
      };
      const actual = agreementContent({ manualDiscountSummary: discount }).discount;
      expect(actual).toEqual(discount);
      expect(actual).not.toHaveProperty('rules');
    },
  );

  it('shows company payment terms to internal dealer customers without exposing them to external dealer customers', () => {
    const e = contractEstimateFixture();
    e.paymentPlanSnapshot = {version:1, planId:1, name:'Material upfront', definition:defaultPlan};
    const external = buildPublicEstimateData(e, null, e.pieces, 'detailed');
    expect(external).not.toHaveProperty('paymentSchedule');
    expect(external).not.toHaveProperty('paymentPlanTerms');
    e.dealerModeSnapshot = 'INTERNAL';e.user.dealerMode = 'INTERNAL';
    const internal = buildPublicEstimateData(e, null, e.pieces, 'detailed');
    expect(internal.paymentSchedule?.total).toBe('1070.00');
    const html = EstimatePdfHtmlBuilder.build(agreementQuoteReport(internal), 'dealer_public');
    expect(html).toContain('Payment Schedule');expect(html).toContain('Place order');
    const signed = contentHash(e);
    e.payments = [{type:'INSTALLMENT', status:'PAID', sequence:1, baseAmount:'1070.00'}];
    e.order = {id:20, status:{name:'Ready to pick up'}};
    expect(contentHash(e)).toBe(signed);
    e.paymentPlanSnapshot = {...e.paymentPlanSnapshot, definition:{...defaultPlan,withoutInstallation:[{milestone:'ORDER',basis:'MATERIAL',percent:50},{milestone:'RELEASE',basis:'MATERIAL',percent:50}]}};
    expect(contentHash(e)).not.toBe(signed);
  });

  it('shows effective upfront terms without exposing the internal threshold and preserves the signed content at checkout', async () => {
    const e = contractEstimateFixture();
    e.units = 1;
    e.dealerModeSnapshot = 'INTERNAL'; e.user.dealerMode = 'INTERNAL';
    e.paymentPlanSnapshot = {
      version: 1, planId: 2, name: 'Material split',
      definition: { ...defaultPlan, withoutInstallation: [
        { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
      ] },
      materialOnlyUpfront: { version: 1, threshold: '1200.00' },
    };
    const before = buildPublicEstimateData(e, null, e.pieces, 'detailed');
    expect(before.paymentPlanTerms?.definition.withoutInstallation).toEqual([
      { milestone: 'ORDER', basis: 'MATERIAL', percent: 100 },
    ]);
    expect(before.paymentSchedule?.rows).toHaveLength(1);
    expect(before.paymentSchedule?.rows[0].amount).toBe('1070.00');
    expect(JSON.stringify(before)).not.toContain('materialOnlyUpfront');
    const signed = contentHash(e);
    const db: any = { globalParameter: { findUnique: async () => ({ value: new Prisma.Decimal(1200) }) }, estimate: {
      findUniqueOrThrow: async () => e,
      update: async ({ data }) => Object.assign(e, data),
    } };
    await installmentContext(db, e.id, 1);
    expect(contentHash(e)).toBe(signed);
    e.payments = [{ type: 'INSTALLMENT', status: 'PAID', sequence: 1, baseAmount: '1070.00' }];
    e.order = { id: 20, status: { name: 'Ready to pick up' } };
    expect(contentHash(e)).toBe(signed);
  });

  it.each(['detailed', 'total'] as const)(
    'renders the %s saved quote using only its public snapshot',
    (mode) => {
      const e = contractEstimateFixture();
      const snapshot = JSON.parse(
        JSON.stringify(
          buildPublicEstimateData(e, { name: 'Dealer Co.' }, e.pieces, mode),
        ),
      );
      const html = EstimatePdfHtmlBuilder.build(
        agreementQuoteReport(snapshot),
        mode === 'total' ? 'dealer_public_total' : 'dealer_public',
      );
      expect(html).toContain('$1,070.00');
      expect(html).not.toContain('$600.00');
      expect(html).not.toContain('$800.00');
      if (mode === 'total') expect(html).not.toContain('$1,000.00');
    },
  );

  it('keeps acceptance after a Mark edit, payment, status update, internal cost or profit change', () => {
    const estimate = contractEstimateFixture();
    const original = contentHash(estimate);
    estimate.pieces[0].mark = 'Changed identifier';
    estimate.pieces[0].rate = '1';
    estimate.rateT = '1';
    estimate.netProfit = '999';
    estimate.status = { name: 'Ordered' };
    estimate.order = { id: 100 };
    estimate.payments = [{ status: 'PAID' }];
    expect(contentHash(estimate)).toBe(original);
  });
  it.each([
    'width',
    'height',
    'heightLeft',
    'heightRight',
    'legHeight',
    'sashHeight',
    'windowHeight',
    'doorWidth',
    'doorHeight',
    'leftSideliteWidth',
    'rightSideliteWidth',
    'leftPanels',
    'rightPanels',
    'panelCount',
    'highBottomPercent',
    'dpPosPsf',
    'dpNegPsf',
    'qty',
    'idProd',
    'idBrand',
    'idSyst',
    'idConf',
    'idFC',
    'idCryst',
    'idTint',
    'idCoat',
    'idPrivacy',
  ])('requires a new acceptance for %s even at the same price', (key) => {
    const estimate = contractEstimateFixture();
    const original = contentHash(estimate);
    estimate.pieces[0][key] = 99;
    expect(contentHash(estimate)).not.toBe(original);
  });
  it.each([
    'activeOption',
    'preparationOption',
    'sillOption',
    'reinforcementOption',
  ])('tracks %s selections', (key) => {
    const estimate = contractEstimateFixture();
    const original = contentHash(estimate);
    estimate.pieces[0][key].id = 2;
    expect(contentHash(estimate)).not.toBe(original);
  });
  it('tracks screen, grid, horizontal divisions, prices, contact and expiration', () => {
    for (const change of [
      (e: any) => (e.pieces[0].screen = true),
      (e: any) => (e.pieces[0].horizontalHeights = [20, 40]),
      (e: any) => (e.pieces[0].customerPrice = '1001'),
      (e: any) => (e.customerEmail = 'other@example.test'),
      (e: any) => (e.expiresAt = new Date('2099-11-13')),
    ]) {
      const estimate = contractEstimateFixture();
      const original = contentHash(estimate);
      change(estimate);
      expect(contentHash(estimate)).not.toBe(original);
    }
  });
  it('ignores dealer cost changes hidden behind a fixed customer installation price', () => {
    const e = contractEstimateFixture();
    e.installationJob = {
      status: 'DEPOSIT_PAYMENT_PENDING',
      quotes: [
        {
          status: 'DRAFT',
          total: '2000',
          lines: [],
          serviceMinimumsSnapshot: [],
        },
      ],
      permit: null,
    };
    e.customerCharges = [
      {
        id: 1,
        origin: 'SYSTEM',
        source: 'INSTALLATION',
        sourceKey: 'INSTALLATION',
        sourceRefId: null,
        description: 'Installation',
        pricingMode: 'FINAL',
        pricingValue: '3000',
        usedInCustomerQuote: true,
        sortOrder: 10,
      },
    ];
    const original = contentHash(e);
    e.installationJob.quotes[0].total = '2100';
    expect(contentHash(e)).toBe(original);
    e.customerCharges[0].pricingValue = '3001';
    expect(contentHash(e)).not.toBe(original);
  });
  it('hides all customer price breakdown in the total snapshot and all dealer costs in both views', () => {
    const e = contractEstimateFixture();
    for (const mode of ['detailed', 'total'] as const) {
      const p = buildPublicEstimateData(e, null, e.pieces, mode);
      expect(p).not.toHaveProperty('rateT');
      expect(p.pieces[0]).not.toHaveProperty('rate');
      expect(p).not.toHaveProperty('netProfit');
      if (mode === 'total') {
        expect(p.customerPriceT).toBe(0);
        expect(p.pieces[0].customerPrice).toBe(0);
        expect(p.publicProjectTotal).toBe(1070);
      }
    }
  });
});

// Doble transaccional con rollback y exclusión mutua; las pruebas ejercitan el servicio completo sin una base de datos real.
function databaseFixture() {
  let state: any = {
    estimate: [contractEstimateFixture()],
    dealerContract: [],
    estimateAgreement: [],
    eventLog: [],
    branding: [],
  };
  function matches(row: any, where: any = {}): boolean {
    return Object.entries(where).every(([key, value]: [string, any]) => {
      if (key === 'OR')
        return value.some((clause: any) => matches(row, clause));
      if (value && typeof value === 'object' && !(value instanceof Date)) {
        if ('isNot' in value && value.isNot === null) return row[key] != null;
        if ('in' in value) return value.in.includes(row[key]);
        if ('not' in value) return row[key] !== value.not;
      }
      return row?.[key] === value;
    });
  }
  const db: any = { $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]) };
  db.installationJob = {
    findUnique: jest.fn(async () => {
      const { installationJob, payments } = state.estimate[0];
      return installationJob && { ...installationJob, payments: payments.filter(p => p.type === 'INSTALLATION_DEPOSIT') };
    }),
  };
  db.installationDepositReference = {
    createMany: jest.fn(async ({ data }) => { state.deposit ??= structuredClone(data[0]); }),
    findUnique: jest.fn(async () => structuredClone(state.deposit ?? null)),
  };
  for (const model of Object.keys(state)) {
    const rows = (args: any = {}) => {
      let found = state[model].filter((row: any) => matches(row, args.where));
      const order = args.orderBy;
      if (order && !Array.isArray(order)) {
        const key = Object.keys(order)[0];
        found = [...found].sort(
          (a: any, b: any) =>
            (a[key] > b[key] ? 1 : -1) * (order[key] === 'desc' ? -1 : 1),
        );
      }
      return found.map((row: any) => {
        const result = { ...row };
        if (args.include?.contract || args.select?.contract)
          result.contract = state.dealerContract.find(
            (c: any) => c.id === row.contractId,
          );
        // Respetar select permite detectar dependencias de campos que Prisma no devuelve.
        return structuredClone(
          args.select
            ? Object.fromEntries(
                Object.entries(args.select)
                  .filter(([, selected]) => selected)
                  .map(([key]) => [key, result[key]]),
              )
            : result,
        );
      });
    };
    const update = (row: any, data: any) => {
      for (const [key, value] of Object.entries(data))
        row[key] =
          value && typeof value === 'object' && 'increment' in value
            ? (row[key] ?? 0) + value.increment
            : value;
    };
    db[model] = {
      findUnique: jest.fn(async (args: any) => rows(args)[0] ?? null),
      findFirst: jest.fn(async (args: any) => rows(args)[0] ?? null),
      findMany: jest.fn(async (args: any) => rows(args)),
      create: jest.fn(async (args: any) => {
        const row = {
          isCurrent: true,
          signedAt: null,
          invalidatedAt: null,
          quoteFileKey: null,
          createdAt: new Date(),
          ...args.data,
        };
        state[model].push(row);
        return rows({
          where: { id: row.id },
          include: args.include,
          select: args.select,
        })[0];
      }),
      update: jest.fn(async (args: any) => {
        const row = state[model].find((r: any) => matches(r, args.where));
        update(row, args.data);
        return rows({
          where: args.where,
          include: args.include,
          select: args.select,
        })[0];
      }),
      updateMany: jest.fn(async (args: any) => {
        const found = state[model].filter((r: any) => matches(r, args.where));
        found.forEach((r: any) => update(r, args.data));
        return { count: found.length };
      }),
      deleteMany: jest.fn(async (args: any) => {
        state[model] = state[model].filter((r: any) => !matches(r, args.where));
      }),
    };
  }
  let tail = Promise.resolve();
  db.$transaction = jest.fn((work: any) => {
    const result = tail.then(async () => {
      const before = structuredClone(state);
      try {
        return await work(db);
      } catch (error) {
        state = before;
        throw error;
      }
    });
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  });
  return { db, state: () => state };
}

describe('Agreement acceptance, access and history', () => {
  let dir: string,
    f: ReturnType<typeof databaseFixture>,
    storage: ContractStorageService,
    service: ContractsService,
    pdf: any,
    quote: Buffer;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'contract-test-'));
    process.env.CONTRACT_STORAGE_DIR = dir;
    f = databaseFixture();
    storage = new ContractStorageService();
    const doc = await PDFDocument.create();
    doc.addPage();
    quote = Buffer.from(await doc.save());
    pdf = {
      quote: jest.fn(async () => quote),
      changeOrder: jest.fn(async () => quote),
      receipt: jest.fn(async () => quote),
    };
    service = new ContractsService(f.db, storage, pdf);
    await service.upload(dealer, {
      buffer: quote,
      originalname: 'Contract.pdf',
    } as any);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    delete process.env.CONTRACT_STORAGE_DIR;
  });
  async function ready(mode: 'detailed' | 'total' = 'detailed') {
    return (await service.prepare(1, mode, false, dealer)).current!;
  }
  const input = (a: any) => ({
    contentHash: a.contentHash,
    signerName: 'Jane Rivera',
    signature: strokes,
    accepted: true,
  });

  it.each(['detailed', 'total'] as const)('freezes the actual unbranded external owner in new %s agreement snapshots', async (mode) => {
    Object.assign(f.state().estimate[0].user, {
      firstName: 'Pepe', lastName: 'Ernandez', phone: 'owner-phone', email: 'owner@example.com',
      password: 'private-password',
    });
    f.state().branding.push({ id: 2, type: 'COMPANY', isActive: true, name: 'Authentic Evolution' });
    const first = await ready(mode);
    const row = f.state().estimateAgreement[0];
    expect(row.snapshot.externalDealerPresentation).toEqual({ name: 'Pepe Ernandez', phone: 'owner-phone', email: 'owner@example.com' });
    expect(row.snapshot).not.toHaveProperty('user');
    expect(JSON.stringify(row.snapshot)).not.toContain('private-password');
    const frozen = structuredClone(row.snapshot);
    const hash = row.contentHash;
    f.state().estimate[0].user.firstName = 'Changed';
    f.state().estimate[0].user.email = 'changed@example.com';
    f.state().branding.push({ id: 3, type: 'DEALER', userId: 7, isActive: true, name: 'New owner brand' });

    expect((await ready(mode)).id).toBe(first.id);
    expect(row.snapshot).toEqual(frozen);
    expect(row.contentHash).toBe(hash);
    expect(pdf.quote).toHaveBeenCalledTimes(1);
    expect(await service.publicSnapshot(mode === 'total' ? `total_${token}` : token, first.id)).toEqual(frozen);
  });

  it.each(['INTERNAL', 'EXTERNAL'])('keeps new %s agreements with active owner branding unchanged', async (mode) => {
    f.state().estimate[0].user.dealerMode = f.state().estimate[0].dealerModeSnapshot = mode;
    f.state().branding.push({ id: 3, type: 'DEALER', userId: 7, isActive: true, name: 'Owner brand' });
    await ready();
    const snapshot = f.state().estimateAgreement[0].snapshot;
    expect(snapshot.externalDealerPresentation).toBeNull();
    expect(snapshot.branding.name).toBe('Owner brand');
  });

  it('keeps internal agreements without branding unchanged', async () => {
    f.state().estimate[0].user.dealerMode = f.state().estimate[0].dealerModeSnapshot = 'INTERNAL';
    await ready();
    expect(f.state().estimateAgreement[0].snapshot.externalDealerPresentation).toBeNull();
  });

  it.each([false, true])('preserves legacy agreement snapshots and document hashes (signed: %s)', async (signed) => {
    const first = await ready();
    const row = f.state().estimateAgreement[0];
    delete row.snapshot.externalDealerPresentation;
    if (signed) await service.sign(token, first.id, input(first), {});
    const frozen = structuredClone(row);

    expect((await ready()).id).toBe(first.id);
    expect(row).toEqual(frozen);
    expect(await service.publicSnapshot(token, first.id)).not.toHaveProperty('externalDealerPresentation');
    expect(pdf.quote).toHaveBeenCalledTimes(1);
  });

  function dealerNetwork() {
    f.state().estimate[0].user.parentDealerId = 3;
    const parents = new Map([[7, 3], [3, 1], [8, 3], [9, 7]]);
    f.db.user = {
      findUnique: jest.fn(async ({ where: { id } }) => {
        const parentDealerId = parents.get(id) ?? null;
        return {
          parentDealerId,
          parentDealer: parentDealerId == null ? null : {
            parentDealerId: parents.get(parentDealerId) ?? null,
          },
        };
      }),
    };
  }

  it('permits admin and dealer preparation without widening contract management roles', () => {
    expect(Reflect.getMetadata(ROLES_KEY, ContractsController.prototype.prepare)).toEqual(['admin', 'dealer']);
    for (const method of ['upload', 'remove'] as const)
      expect(Reflect.getMetadata(ROLES_KEY, ContractsController.prototype[method])).toEqual(['dealer']);
  });

  describe.each(['detailed', 'total'] as const)('Sharing contracts (%s)', (mode) => {
    const actor = (id: number, name: NonNullable<AuthUser['role']>['name'] = 'dealer'): AuthUser => ({
      id, role: { name },
    });

    it.each([
      ['owner', actor(7)], ['parent', actor(3)],
      ['grandparent', actor(1)], ['admin', actor(99, 'admin')],
    ])('lets the %s prepare the owner contract and branding', async (_label, user) => {
      dealerNetwork();
      const ownerContract = f.state().dealerContract[0];
      if (user.id !== 7)
        f.state().dealerContract.push({
          ...ownerContract, id: randomUUID(), dealerId: user.id, version: 99,
          name: 'Actor contract.pdf',
        });
      f.state().branding.push(
        { id: 1, type: 'DEALER', userId: 7, isActive: true, name: 'Owner Windows' },
        { id: 2, type: 'DEALER', userId: user.id, isActive: true, name: 'Actor Windows' },
        { id: 3, type: 'COMPANY', isActive: true, name: 'Company Windows' },
      );
      const prepared = await service.prepare(1, mode, true, user);
      expect(prepared.current?.contract?.id).toBe(ownerContract.id);
      const saved = f.state().estimateAgreement[0];
      expect(saved.contractId).toBe(ownerContract.id);
      expect(saved.snapshot.branding.name).toBe('Owner Windows');
      expect(saved.snapshot.publicPricingMode).toBe(mode);
      expect(pdf.quote).toHaveBeenCalledWith(
        expect.objectContaining({ branding: expect.objectContaining({ name: 'Owner Windows' }) }),
        mode === 'total' ? `total_${token}` : token,
        saved.id,
      );
      expect((await service.prepare(1, mode, false, user)).current?.id).toBe(saved.id);
    });

    it.each([
      ['unrelated dealer', actor(99)], ['sibling', actor(8)],
      ['descendant', actor(9)], ['operator', actor(99, 'operator')],
      ['client', actor(7, 'client')], ['technician', actor(7, 'technician')],
    ])('denies the %s before preparing an agreement', async (_label, user) => {
      dealerNetwork();
      await expect(service.prepare(1, mode, false, user)).rejects.toThrow('not found');
      expect(f.state().estimateAgreement).toHaveLength(0);
      expect(pdf.quote).not.toHaveBeenCalled();
    });

    it('does not use an ancestor contract when the owner has no contract', async () => {
      dealerNetwork();
      f.state().dealerContract[0].dealerId = 3;
      await expect(service.prepare(1, mode, false, actor(3))).resolves.toEqual({ current: null });
      expect(f.state().estimateAgreement).toHaveLength(0);
      expect(pdf.quote).not.toHaveBeenCalled();
    });

    it('keeps disabled links disabled when an admin prepares a contract', async () => {
      f.state().estimate[0].publicTokenEnabled = false;
      await expect(service.prepare(1, mode, false, actor(99, 'admin'))).rejects.toThrow('enabled customer link');
      expect(f.state().estimate[0].publicTokenEnabled).toBe(false);
      expect(f.state().estimateAgreement).toHaveLength(0);
    });

    it('does not let an admin prepare a client-owned estimate', async () => {
      f.state().estimate[0].user.role.name = 'client';
      await expect(service.prepare(1, mode, false, actor(99, 'admin'))).rejects.toThrow('not found');
      expect(f.state().estimateAgreement).toHaveLength(0);
    });
  });

  it('keeps ancestor contract management scoped to their own uploaded contracts', async () => {
    dealerNetwork();
    const ownerContract = f.state().dealerContract[0];
    const parent = { id: 3, role: { name: 'dealer' as const } };
    await service.upload(parent, { buffer: quote, originalname: 'Parent.pdf' } as any);
    expect(f.state().dealerContract.find((row: any) => row.id === ownerContract.id).isCurrent).toBe(true);
    await service.removeDefault(parent);
    expect(f.state().dealerContract.find((row: any) => row.id === ownerContract.id).isCurrent).toBe(true);
    expect(f.state().dealerContract.find((row: any) => row.dealerId === parent.id).isCurrent).toBe(false);
    const admin = { id: 99, role: { name: 'admin' as const } };
    await expect(service.upload(admin, { buffer: quote, originalname: 'Admin.pdf' } as any)).rejects.toThrow('Only dealers');
    await expect(service.removeDefault(admin)).rejects.toThrow('Only dealers');
  });

  it('keeps canceled signed documents readable and byte-for-byte unchanged', async () => {
    const agreement = await ready();
    await service.sign(token, agreement.id, input(agreement), {});
    const signed = await service.publicDocument(token, agreement.id, 'signed');
    f.state().estimate[0].status = { name: 'Canceled' };
    const status = await service.publicInfo(token, agreement.id);
    expect(status.estimateCanceled).toBe(true);
    expect(status.current.state).toBe('SIGNED');
    expect((await service.estimateInfo(1, 'detailed', dealer)).estimateCanceled).toBe(true);
    expect(await service.publicDocument(token, agreement.id, 'signed')).toEqual(signed);
    await expect(service.prepare(1, 'detailed', false, dealer)).rejects.toThrow('Only active');
  });

  it('blocks signing from an already open link after cancellation', async () => {
    const agreement = await ready();
    f.state().estimate[0].status = { name: 'Canceled' };
    await expect(service.sign(token, agreement.id, input(agreement), {})).rejects.toThrow('Only active');
    expect(pdf.receipt).not.toHaveBeenCalled();
    expect((await service.publicInfo(token, agreement.id)).estimateCanceled).toBe(true);
  });

  it('renewing expiry requires a fresh signature even at the same price and keeps the previous PDF', async () => {
    const agreement = await ready();
    await service.sign(token, agreement.id, input(agreement), {});
    const signed = await service.publicDocument(token, agreement.id, 'signed');
    f.state().estimate[0].status = { name: 'Canceled' };
    await withAgreementTransaction(f.db, 1, async () => {
      f.state().estimate[0].status = { name: 'Active' };
      f.state().estimate[0].expiresAt = new Date('2099-12-01');
    }, { allowCanceled: true });
    const old = await service.publicInfo(token, agreement.id);
    expect(old.estimateCanceled).toBe(false);
    expect(old.current.state).toBe('REQUIRES_NEW_SIGNATURE');
    expect(await service.publicDocument(token, agreement.id, 'signed')).toEqual(signed);
    const next = await ready();
    expect(next.id).not.toBe(agreement.id);
    expect(next.state).toBe('AWAITING_SIGNATURE');
    await service.sign(token, next.id, input(next), {});
    expect((await service.estimateInfo(1, 'detailed', dealer)).history).toHaveLength(2);
  });

  function paymentHarness(type: PaymentType = PaymentType.MATERIAL, amount = 1370) {
    f.db.payment = {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: 42 }),
      update: jest.fn().mockResolvedValue({}),
    };
    const context = () => ({
      estimate: f.state().estimate[0],
      job: f.state().estimate[0].installationJob,
      paymentSequence: 1,
      description: 'Customer payment',
      baseAmount: new Prisma.Decimal(amount),
      surchargePercent: new Prisma.Decimal(0),
      surchargeAmount: new Prisma.Decimal(0),
      totalAmount: new Prisma.Decimal(amount),
    });
    const workflow = { getPaymentContext: jest.fn(async (..._args: unknown[]) => context()) };
    const payments = new PaymentsService(f.db, {
      get: (key: string) => key === 'STRIPE_SECRET_KEY' ? 'sk_test_local' : 'http://localhost:3000',
    } as any, workflow as any, {} as any);
    // Un contexto visto antes de la firma no puede decidir la autorización del POST.
    jest.spyOn(payments, 'getPublicPaymentContext').mockResolvedValue({
      enabled: true, payment: { type, sequence: 1 },
    } as any);
    const create = jest.fn().mockResolvedValue({ id: 'cs_test', url: 'https://checkout.stripe.com/test' });
    const retrieve = jest.fn().mockResolvedValue({
      id: 'cs_open', status: 'open', payment_status: 'unpaid', url: 'https://checkout.stripe.com/open',
    });
    (payments as any).stripe = { checkout: { sessions: { create, retrieve } } };
    return { payments, create, retrieve, workflow, context };
  }

  it('stores duplicate uploads once and reuses a prepared agreement', async () => {
    await service.upload(dealer, {
      buffer: quote,
      originalname: 'Same contract.pdf',
    } as any);
    expect(f.state().dealerContract).toHaveLength(1);
    const first = await ready();
    const second = await ready();
    expect(second.id).toBe(first.id);
    expect(pdf.quote).toHaveBeenCalledTimes(1);
  });
  it('notifies the internal dealer once when a signature unlocks an existing order installment', async () => {
    const estimate = f.state().estimate[0];
    estimate.units = 1;
    estimate.user.dealerMode = estimate.dealerModeSnapshot = 'INTERNAL';
    estimate.order = { id: 20, number: 'ORD-20', status: { name: 'Awaiting release' }, deliveries: [], extraCharges: [] };
    estimate.status = { name: 'Ordered' };
    estimate.paymentPlanSnapshot = {
      version: 1, planId: 4, name: 'Material split',
      definition: { ...defaultPlan, withoutInstallation: [
        { milestone: 'ORDER', basis: 'MATERIAL', percent: 50 },
        { milestone: 'RELEASE', basis: 'MATERIAL', percent: 50 },
      ] },
    };
    estimate.payments = [{ type: 'INSTALLMENT', status: 'PAID', sequence: 1, baseAmount: '535.00' }];
    const notifications = { createAndSend: jest.fn() };
    f.db.eventLog.createMany = jest.fn();
    service = new ContractsService(f.db, storage, pdf, undefined, notifications as never);
    const agreement = await ready();
    expect((await getAgreementPaymentRequirement(f.db, 1, token)).satisfied).toBe(false);
    await service.sign(token, agreement.id, input(agreement), {});
    await service.sign(token, agreement.id, input(agreement), {});
    expect((await getAgreementPaymentRequirement(f.db, 1, token)).satisfied).toBe(true);
    expect(notifications.createAndSend).toHaveBeenCalledTimes(1);
    const [notice, db] = notifications.createAndSend.mock.calls[0];
    expect(db).toBe(f.db);
    expect(notice.recipientId).toBe(dealer.id);
    expect(notice.actionUrl).toContain('/orders/20');
    expect(notice.message).toContain('$535.00');
    expect(notice.message).toContain('Share the payment link with your customer.');
  });

  it('records a direct signature and returns a combined estimate, contract and receipt', async () => {
    const a = await ready();
    const result = await service.sign(token, a.id, input(a), {
      ip: '127.0.0.1',
    });
    expect(result.current!.state).toBe('SIGNED');
    expect(
      (
        await PDFDocument.load(
          await service.publicDocument(token, a.id, 'signed'),
        )
      ).getPageCount(),
    ).toBe(3);
  });
  it('returns identical signed PDF bytes on later downloads', async () => {
    const agreement = await ready();
    await service.sign(token, agreement.id, input(agreement), {});
    const original = await service.publicDocument(
      token,
      agreement.id,
      'signed',
    );
    const signedAt = f.state().estimateAgreement[0].signedAt;
    try {
      jest.useFakeTimers({ now: new Date('2030-01-01T00:00:00Z') });
      const downloaded = await service.publicDocument(
        token,
        agreement.id,
        'signed',
      );
      expect(downloaded).toEqual(original);
      const document = await PDFDocument.load(downloaded, {
        updateMetadata: false,
      });
      expect(document.getCreationDate()?.getTime()).toBe(
        Math.floor(signedAt.getTime() / 1000) * 1000,
      );
    } finally {
      jest.useRealTimers();
    }
  });
  it.each(['detailed', 'total'] as const)(
    'prepares and signs a new %s revision after a service change without sorting saved JSON',
    async (mode) => {
      const publicToken = mode === 'total' ? `total_${token}` : token;
      const first = await ready(mode);
      const firstRow = f.state().estimateAgreement[0];
      // Representa un logo incorporado grande dentro de la copia histórica.
      firstRow.snapshot.branding = {
        logoUrl: `data:image/png;base64,${'A'.repeat(1024 * 1024)}`,
      };
      await service.sign(publicToken, first.id, input(first), {});
      const savedSnapshot = structuredClone(firstRow.snapshot);
      const receiptKey = firstRow.receiptFileKey;
      const receiptBytes = await storage.read(receiptKey);

      f.state().estimate[0].installationJob = {
        status: 'REQUESTED',
        quotes: [{ status: 'DRAFT', total: '1000.00', lines: [] }],
        permit: { permitFeeSnapshot: '1500.00', cityFee: null },
      };
      const next = (await service.prepare(1, mode, true, dealer)).current!;
      expect(next.id).not.toBe(first.id);
      expect(next.revision).toBe(first.revision + 1);
      expect(next.state).toBe('AWAITING_SIGNATURE');
      expect((await service.prepare(1, mode, true, dealer)).current!.id).toBe(
        next.id,
      );
      expect(pdf.quote).toHaveBeenCalledTimes(1);
      expect(pdf.changeOrder).toHaveBeenCalledTimes(1);
      expect(next.kind).toBe('CHANGE_ORDER');
      const snapshot = await service.publicSnapshot(publicToken, next.id);
      expect(snapshot).toHaveProperty(
        'customerChargesSummary.customerTotalIncomplete',
        true,
      );
      expect(snapshot).toHaveProperty('customerChargesSummary.lines.length', 3);
      if (mode === 'total')
        expect(snapshot).toHaveProperty('publicProjectTotal', 3570);
      else
        expect(snapshot).toHaveProperty(
          'customerChargesSummary.customerTotal',
          '2500.00',
        );

      const signed = await service.sign(publicToken, next.id, input(next), {});
      expect(signed.current!.state).toBe('SIGNED');
      const info = await service.estimateInfo(1, mode, dealer);
      expect(info.current!.id).toBe(next.id);
      expect(info.history.map((item) => item!.id)).toEqual([next.id, first.id]);
      expect(
        (await service.publicInfo(publicToken, first.id)).current!.state,
      ).toBe('REQUIRES_NEW_SIGNATURE');
      expect(
        (await service.publicInfo(publicToken, next.id)).current!.state,
      ).toBe('SIGNED');
      expect(await service.publicSnapshot(publicToken, first.id)).toEqual(
        savedSnapshot,
      );
      expect(firstRow.receiptFileKey).toBe(receiptKey);
      expect(await storage.read(receiptKey)).toEqual(receiptBytes);
      expect(
        (
          await PDFDocument.load(
            await service.publicDocument(publicToken, first.id, 'signed'),
          )
        ).getPageCount(),
      ).toBe(3);

      const orderedReads = [
        ...f.db.estimateAgreement.findFirst.mock.calls,
        ...f.db.estimateAgreement.findMany.mock.calls,
      ]
        .map(([args]) => args)
        .filter((args) => args.orderBy);
      expect(orderedReads.length).toBeGreaterThan(0);
      // Regresión del error MySQL 1038: ordenar metadatos no debe cargar las columnas JSON.
      for (const args of orderedReads) {
        expect(args.select).toBeDefined();
        expect(args.select).not.toHaveProperty('snapshot', true);
        expect(args.select).not.toHaveProperty('signature', true);
        expect(args.select).not.toHaveProperty('chargesSnapshot', true);
      }
    },
  );
  it.each(['detailed', 'total'] as const)(
    'requires complete customer details before preparing a %s contract link',
    async (mode) => {
      const e = f.state().estimate[0];
      e.customerEmail = null;
      e.customerPhone = null;
      e.customerStreet = '   ';
      await expect(ready(mode)).rejects.toThrow(
        'Complete the customer details in the estimate before sharing with a contract. Missing: Email, Phone, Street address.',
      );
      expect(f.state().estimateAgreement).toHaveLength(0);
      expect(pdf.quote).not.toHaveBeenCalled();
      // El doble transaccional restaura su estado al rechazar la preparación.
      const completed = f.state().estimate[0];
      completed.customerEmail = 'customer@example.test';
      completed.customerPhone = '+13055550111';
      completed.customerStreet = '123 Example Street';
      const a = await ready(mode);
      const publicToken = mode === 'total' ? `total_${token}` : token;
      await service.sign(publicToken, a.id, input(a), {});
      completed.customerLastName = 'Updated';
      expect((await service.publicInfo(publicToken, a.id)).current.state).toBe(
        'REQUIRES_NEW_SIGNATURE',
      );
    },
  );
  it('requires the agreement ID and keeps separate contract links pinned to their documents', async () => {
    const a = await ready();
    await service.sign(token, a.id, input(a), {});
    f.state().estimate[0].pieces[0].width = 50;
    const newer = await ready();
    expect((await service.publicInfo(token, a.id)).current!.id).toBe(a.id);
    expect((await service.publicInfo(token, newer.id)).current!.id).toBe(
      newer.id,
    );
    expect((await service.publicInfo(token, newer.id)).history).toEqual([]);
    await expect(service.publicInfo(token, '')).rejects.toThrow('not found');
    await expect(service.publicInfo(token, 'unknown')).rejects.toThrow(
      'not found',
    );
    await expect(service.publicInfo('total_' + token, a.id)).rejects.toThrow(
      'not found',
    );
  });
  it('does not accept stale content even when the customer loaded an older page', async () => {
    const a = await ready();
    f.state().estimate[0].pieces[0].width = 50;
    await expect(service.sign(token, a.id, input(a), {})).rejects.toThrow(
      'changed',
    );
    expect(pdf.receipt).not.toHaveBeenCalled();
  });
  it('keeps Mark edits signed, invalidates a configuration edit permanently and preserves the download', async () => {
    const a = await ready();
    await service.sign(token, a.id, input(a), {});
    f.state().estimate[0].pieces[0].mark = 'W99';
    await invalidateChangedAgreements(f.db, 1);
    expect(f.state().estimateAgreement[0].invalidatedAt).toBeNull();
    await withAgreementTransaction(f.db, 1, async () => {
      f.state().estimate[0].pieces[0].width = 50;
    });
    await withAgreementTransaction(f.db, 1, async () => {
      f.state().estimate[0].pieces[0].width = 48;
    });
    expect((await service.publicInfo(token, a.id)).current!.state).toBe(
      'REQUIRES_NEW_SIGNATURE',
    );
    expect(
      (
        await PDFDocument.load(
          await service.publicDocument(token, a.id, 'signed'),
        )
      ).getPageCount(),
    ).toBe(3);
  });
  it('serializes simultaneous submissions and records the acceptance only once', async () => {
    const a = await ready();
    const [first, second] = await Promise.all([
      service.sign(token, a.id, input(a), {}),
      service.sign(token, a.id, input(a), {}),
    ]);
    expect(first.current!.signedAt).toEqual(second.current!.signedAt);
    expect(pdf.receipt).toHaveBeenCalledTimes(1);
    expect(f.state().eventLog).toHaveLength(1);
    await service.sign(
      token,
      a.id,
      { ...input(a), signerName: 'Someone else' },
      {},
    );
    expect(f.state().estimateAgreement[0].signerName).toBe('Jane Rivera');
  });
  it('denies other estimates, other dealers, disabled links and cross-report downloads', async () => {
    const a = await ready();
    await expect(
      service.publicDocument('wrong-token', a.id, 'quote'),
    ).rejects.toThrow('not found');
    await expect(
      service.ownerDocument(1, a.id, 'quote', {
        id: 8,
        role: { name: 'dealer' },
      }),
    ).rejects.toThrow('not found');
    await expect(
      service.publicDocument(`total_${token}`, a.id, 'quote'),
    ).rejects.toThrow('not found');
    f.state().estimate[0].publicTokenEnabled = false;
    await expect(service.publicSnapshot(token, a.id)).rejects.toThrow(
      'not found',
    );
  });
  it('keeps the assigned contract after a branding replacement until the dealer explicitly applies it', async () => {
    const a = await ready();
    await service.sign(token, a.id, input(a), {});
    const newer = await PDFDocument.create();
    newer.addPage();
    newer.addPage();
    await service.upload(dealer, {
      buffer: Buffer.from(await newer.save()),
      originalname: 'New contract.pdf',
    } as any);
    expect((await ready()).contract!.version).toBe(1);
    const changed = await service.prepare(1, 'detailed', true, dealer);
    expect(changed.current!.contract!.version).toBe(2);
    expect(changed.current!.signedAt).toBeNull();
    expect(f.state().estimateAgreement[0].invalidatedAt).not.toBeNull();
    expect(
      (await service.estimateInfo(1, 'detailed', dealer)).history,
    ).toHaveLength(1);
  });
  it('never stores hidden dealer prices in a project-total snapshot', async () => {
    await ready('total');
    const snapshot = f.state().estimateAgreement[0].snapshot;
    expect(snapshot.customerPriceT).toBe(0);
    expect(snapshot.pieces[0].customerPrice).toBe(0);
    expect(snapshot.publicProjectTotal).toBe(1070);
    expect(snapshot).not.toHaveProperty('rateT');
  });
  it('rejects blank signatures and detects a corrupted saved document', async () => {
    const a = await ready();
    await expect(
      service.sign(
        token,
        a.id,
        { ...input(a), signature: [[{ x: 0, y: 0 }]] },
        {},
      ),
    ).rejects.toThrow('Draw your signature');
    f.state().estimateAgreement[0].quoteHash = '0'.repeat(64);
    await expect(service.sign(token, a.id, input(a), {})).rejects.toThrow(
      'verified',
    );
    expect(f.state().estimateAgreement[0].signedAt).toBeNull();
  });

  function installation(internal = true) {
    const e = f.state().estimate[0];
    if (internal) {
      e.dealerModeSnapshot = 'INTERNAL';
      e.user.dealerMode = 'INTERNAL';
    }
    e.installationJob = {
      id: 5,
      status: 'PERMIT_PROCESSING',
      quotes: [
        {
          status: 'APPROVED',
          total: '1000.00',
          lines: [],
          serviceMinimumsSnapshot: [],
        },
      ],
      permit: { permitFeeSnapshot: '1500.00', cityFee: null },
    };
    return e;
  }

  it('keeps the signed quote intact while hiding installation costs on the public contract', async () => {
    const e = installation();
    e.installationJob.quotes[0].total = '500.00';
    e.installationJob.permit = null;
    e.manualDiscount = { scope: 'MATERIAL', type: 'AMOUNT', value: '50' };
    e.customerCharges = [{
      id: 1, origin: 'SYSTEM', source: 'INSTALLATION', sourceKey: 'INSTALLATION',
      pricingMode: 'AMOUNT', pricingValue: '100', systemAmountSnapshot: '500.00', sortOrder: 10,
    }];
    const agreement = await ready();
    const row = f.state().estimateAgreement[0];
    const snapshot = structuredClone(row.snapshot);
    expect(snapshot.manualDiscountSummary.installation.before).toBe('500.00');
    const controller = new PublicContractsController(service);
    for (const signed of [false, true]) {
      if (signed) await service.sign(token, agreement.id, input(agreement), {});
      const response = presentApiResponse(await controller.snapshot(token, agreement.id, { set: jest.fn() } as any));
      expect(response.manualDiscountSummary.material).toMatchObject({ netDiscount: '50.00', tax: '66.50', total: '1016.50' });
      expect(response.reportAmounts).toMatchObject({ customerServiceCharges: 600, customerProjectTotal: 1616.50 });
      expect(JSON.stringify(response)).not.toMatch(/"(500|1570|1516)\.\d{2}"/);
      expect(row.snapshot).toEqual(snapshot);
      expect(row.contentHash).toBe(agreement.contentHash);
    }
    expect((await ready()).id).toBe(agreement.id);
    expect((await service.publicInfo(token, agreement.id)).current!.state).toBe('SIGNED');
    expect(pdf.quote).toHaveBeenCalledTimes(1);
  });

  describe('View changes on a public contract', () => {
    const info = async (agreement: any) => {
      const link = agreement.pricingMode === 'total' ? 'total_' + token : token;
      const res = { set: jest.fn() };
      const response = await new PublicContractsController(service).info(link, agreement.id, res as any);
      expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
      return response;
    };
    async function deposit(internal = true, fields = {}, jobFields = {}) {
      const e = installation(internal);
      Object.assign(e.installationJob, {
        status: 'DEPOSIT_PAYMENT_PENDING', depositAmountSnapshot: '250', ...jobFields,
      });
      const payment = {
        id: 82, idEst: e.id, installationJobId: 5, status: 'PAID', type: 'INSTALLATION_DEPOSIT',
        baseAmount: '250', paidAt: new Date(), payerType: 'CUSTOMER', ...fields,
      };
      e.payments = [payment];
      await rememberCustomerDeposit(f.db, { ...payment, estimate: e } as any);
      e.installationJob.status = 'MATERIAL_PAYMENT_PENDING';
      return e;
    }
    it.each(['detailed', 'total'] as const)('compares the customer deposit with all subsequent changes in %s', async mode => {
      const e = await deposit();
      const saved = structuredClone(f.state().deposit);
      expect(saved).toMatchObject({ jobId: 5, paymentId: 82, snapshot: { total: '3570.00' } });
      expect(JSON.stringify(saved)).not.toMatch(/email|Jane|Rivera|markup|netProfit|dealer|branding|paymentSchedule|example.test/i);
      expect((await info(await ready(mode))).customerChanges).toBeNull();
      e.pieces[0].width = 49;
      await ready(mode); // a revision prepared but never signed
      e.pieces[0].width = 50;
      e.installationJob.permit = null;
      e.pieces.push({ ...e.pieces[0], prod: { name: 'Mullion' }, id: 4, mark: null, width: 65,
        height: null, qty: 4, customerPrice: '100', customerSubtotal: '400' });
      e.customerTotalPayable = '1498';
      const next = await ready(mode);
      const changes = (await info(next)).customerChanges;
      expect(changes).toMatchObject({
        basis: 'DEPOSIT', previousTotal: '3570.00', newTotal: '2498.00', difference: '-1072.00',
        previousQty: 1, newQty: 5, previousIncomplete: true, newIncomplete: false,
        pieces: [
          { action: 'UPDATE', before: { specs: expect.arrayContaining(['Size: 48 × 60 in']) },
            after: { specs: expect.arrayContaining(['Size: 50 × 60 in']) } },
          { action: 'ADD', after: { qty: 4, specs: expect.arrayContaining(['Width: 65 in']) } },
        ],
      });
      expect(changes.charges).toContainEqual({
        description: 'Permit management', before: { amount: mode === 'total' ? null : '1500.00' }, after: null,
      });
      if (mode === 'total') expect(JSON.stringify(changes)).not.toMatch(/unitPrice|1500|1000|1070|1498/);
      else expect(changes.pieces[1].after.unitPrice).toBe('100.00');
      expect(f.state().deposit).toEqual(saved);
      expect(f.db.installationDepositReference.createMany).toHaveBeenCalledTimes(1);
      expect(await service.publicSnapshot(mode === 'total' ? 'total_' + token : token, next.id))
        .not.toHaveProperty('customerChanges');
    });

    it.each([
      ['external dealer', false, { payerType: 'ACCOUNT_OWNER' }, {}],
      ['external with inconsistent payer', false, {}, {}],
      ['account payment', true, { payerType: 'ACCOUNT_OWNER' }, {}],
      ['waived deposit', true, {}, { dealerMeasurementsAcceptedAt: new Date() }],
      ['zero required', true, {}, { depositAmountSnapshot: '0' }],
      ['zero confirmation', true, { baseAmount: '0' }, {}],
      ['refund review', true, { refundReviewPending: true }, {}],
      ['pending payment', true, { status: 'PENDING' }, {}],
      ['another installation', true, { installationJobId: 6 }, {}],
    ] as const)('does not use a %s as a customer reference', async (_label, internal, payment, job) => {
      const e = await deposit(internal, payment, job);
      e.pieces[0].width = 56;
      expect((await info(await ready())).customerChanges).toBeNull();
      expect(f.db.installationDepositReference.createMany).not.toHaveBeenCalled();
    });

    it.each(['legacy', 'waived', 'wrong payment', 'canceled', 'refund', 'network account', 'invalid reference'])(
      'rechecks eligibility without guessing a deposit baseline (%s)', async reason => {
        const e = await deposit();
        e.pieces[0].width = 55;
        if (reason === 'legacy') delete f.state().deposit;
        if (reason === 'waived') e.installationJob.dealerMeasurementsAcceptedAt = new Date();
        if (reason === 'wrong payment') f.state().deposit.paymentId++;
        if (reason === 'canceled') e.installationJob.status = 'CANCELED';
        if (reason === 'refund') e.payments[0].netPaidBaseAmount = '0';
        if (reason === 'invalid reference') delete f.state().deposit.snapshot.total;
        if (reason === 'network account') e.dealerNetworkSnapshot = {
          version: 1, payerType: 'ACCOUNT_OWNER', billingIndex: 1, billingAccountId: 7,
          nodes: [{ id: 3, mode: 'INTERNAL' }, { id: 7, mode: 'EXTERNAL' }], billingTaxRate: '.07',
        };
        expect((await info(await ready())).customerChanges).toBeNull();
      });

    it('does not turn editable drafts into a history for the first viewer', async () => {
      const e = f.state().estimate[0];
      for (const width of [48, 51, 52, 50]) {
        e.pieces[0].width = width;
        expect((await info(await ready())).customerChanges).toBeNull();
      }
    });

    it('keeps a draft remeasurement private until both approvals, including when just the permit changes', async () => {
      const e = await deposit();
      e.installationJob.permit = null;
      const updated = await ready();
      for (const status of ['MEASUREMENT_PENDING', 'QUOTE_DRAFT', 'ADMIN_APPROVAL_PENDING', 'CUSTOMER_APPROVAL_PENDING']) {
        e.installationJob.status = status;
        expect((await info(updated)).customerChanges).toBeNull();
      }
      e.installationJob.status = 'MATERIAL_PAYMENT_PENDING';
      expect((await info(updated)).customerChanges).toMatchObject({
        basis: 'DEPOSIT', difference: '-1500.00', pieces: [],
        charges: expect.arrayContaining([{ description: 'Permit management', before: { amount: '1500.00' }, after: null }]),
      });
      f.state().deposit.snapshot.lines = [];
      expect((await info(updated)).customerChanges).toBeNull();
    });

    it('does not invent surcharge changes when a permit adjustment switches the report layout', async () => {
      const e = installation();
      e.installationJob.quotes[0].installationSurcharge = '300';
      e.customerCharges = [{ id: 9, source: 'PERMIT', sourceKey: 'PERMIT', origin: 'SYSTEM',
        pricingMode: 'AMOUNT', pricingValue: '5', usedInCustomerQuote: true, sortOrder: 90 }];
      const first = await ready();
      await service.sign(token, first.id, input(first), {});
      e.installationJob.permit = null;
      e.customerCharges = [];
      e.pieces[0].width = 50;
      const changes = (await info(await ready())).customerChanges;
      expect(changes.difference).toBe('-1505.00');
      expect(changes.charges.map(c => c.description)).toEqual(['City Fee', 'Permit management']);
    });

    it('matches unchanged charges with the same label and keeps only the removed amount', async () => {
      const e = f.state().estimate[0];
      e.customerCharges = [100, 200].map(id => ({ id, origin: 'DEALER', source: 'CUSTOM',
        description: 'Labor', pricingMode: 'FINAL', pricingValue: String(id), sortOrder: id }));
      const first = await ready();
      await service.sign(token, first.id, input(first), {});
      e.customerCharges.shift();
      e.pieces[0].height = 63;
      const changes = (await info(await ready())).customerChanges;
      expect(changes.charges).toEqual([{ description: 'Labor', before: { amount: '100.00' }, after: null }]);
    });

    it('keeps an already re-signed contract valid, including PDF, payment authorization and receipt', async () => {
      const e = await deposit();
      const first = await ready();
      await service.sign(token, first.id, input(first), {});
      e.pieces[0].width = 49;
      const second = await ready();
      await service.sign(token, second.id, input(second), {});
      const pdfBefore = await service.publicDocument(token, second.id, 'signed');
      const records = structuredClone(f.state().estimateAgreement);
      const result = await info(second);
      expect(result).toMatchObject({ current: { state: 'SIGNED', id: second.id }, customerChanges: null });
      expect((await ready()).id).toBe(second.id);
      expect(await getAgreementPaymentRequirement(f.db, 1, token)).toMatchObject({ required: true, satisfied: true });
      expect(f.state().estimateAgreement).toEqual(records);
      expect(await service.publicDocument(token, second.id, 'signed')).toEqual(pdfBefore);
      e.pieces[0].width = 50;
      const latest = await ready();
      expect((await info(latest)).customerChanges).toMatchObject({
        basis: 'SIGNED', pieces: [{ before: { specs: expect.arrayContaining(['Size: 49 × 60 in']) } }],
      });
      expect((await info(second)).customerChanges).toBeNull();
      e.status.name = 'Canceled';
      expect((await info(latest)).customerChanges).toBeNull();
    });

    it.each([
      ['detailed', 'detailed'], ['total', 'total'], ['detailed', 'total'], ['total', 'detailed'],
    ] as const)('uses only customer terms for a signed external %s → %s materials-only quote', async (oldMode, mode) => {
      const e = f.state().estimate[0];
      const first = await ready(oldMode);
      await service.sign(oldMode === 'total' ? 'total_' + token : token, first.id, input(first), {});
      e.pieces[0].dealerMarkup = '0.4925';
      e.priceT = '793.88';
      e.manualDiscount = { scope: 'MATERIAL', type: 'AMOUNT', value: '81.16', materialDiscountBasis: 'BEFORE_TAX' };
      expect((await ready(oldMode)).id).toBe(first.id);
      e.pieces[0].width = 53;
      const next = await ready(mode);
      const changes = (await info(next)).customerChanges;
      expect(changes).toMatchObject({ basis: 'SIGNED', previousTotal: '1070.00', newTotal: '1070.00',
        difference: '0.00', charges: [], pieces: [{ action: 'UPDATE' }] });
      expect(JSON.stringify(changes)).not.toMatch(/markup|793\.88|81\.16|0\.4925|discount|payment|profit|dealer/i);
      if (oldMode === 'total' || mode === 'total') expect(JSON.stringify(changes)).not.toMatch(/unitPrice|1000\.00/);
      else expect(changes.pieces[0].before.unitPrice).toBe('1000.00');
      await expect(service.publicInfo(mode === 'total' ? token : 'total_' + token, next.id)).rejects.toThrow('not found');
    });

    it('compares the pending material proposal without applying it to the original estimate', async () => {
      const e = f.state().estimate[0];
      const first = await ready();
      await service.sign(token, first.id, input(first), {});
      const revision = {
        id: 9, estimateId: e.id, status: 'AWAITING_SIGNATURE', activeSlot: 1,
        proposal: { pieces: [{ ...e.pieces[0], width: 52 }], totals: {}, installation: null },
        originalSummary: { customerProjectTotal: '1070.00' },
        revisedSummary: { customerProjectTotal: '1070.00' },
      };
      e.materialRevisions = [revision];
      f.db.materialRevision = { findFirst: jest.fn(async () => revision) };

      const result = await info(await ready());
      expect(result.materialChange).toMatchObject({ difference: '0.00' });
      expect(result.customerChanges).toMatchObject({
        basis: 'SIGNED', difference: '0.00',
        pieces: [{
          action: 'UPDATE', before: { specs: expect.arrayContaining(['Size: 48 × 60 in']) },
          after: { specs: expect.arrayContaining(['Size: 52 × 60 in']) },
        }],
      });
      expect(Number(e.pieces[0].width)).toBe(48);
    });

    it('withholds comparisons when only private charges change, the recipient changes or history is incomplete', async () => {
      const e = installation(false);
      e.customerCharges = [{ id: 6, origin: 'SYSTEM', source: 'PERMIT', sourceKey: 'PERMIT',
        pricingMode: 'FINAL', pricingValue: '700', usedInCustomerQuote: false, sortOrder: 90 }];
      const first = await ready();
      await service.sign(token, first.id, input(first), {});
      e.installationJob.permit.permitFeeSnapshot = '3999.99';
      e.expiresAt = new Date('2099-11-01');
      expect((await info(await ready())).customerChanges).toBeNull();
      e.pieces[0].width = 51;
      const updated = (await info(await ready())).customerChanges;
      expect(updated.basis).toBe('SIGNED');
      expect(JSON.stringify(updated)).not.toMatch(/3999|1500|700\.00|Permit/);
      e.customerEmail = 'different@example.test';
      expect((await info(await ready())).customerChanges).toBeNull();
      e.customerEmail = 'jane@example.test';
      delete f.state().estimateAgreement[0].snapshot.customerTotalPayable;
      expect((await info(await ready())).customerChanges).toBeNull();
    });
  });

  describe('Agreement signatures after the original estimate deadline', () => {
    const deadline = new Date('2026-10-13T12:00:00Z');
    const deposit = {
      type: 'INSTALLATION_DEPOSIT', installationJobId: 5, status: 'PAID',
      baseAmount: '250.00', paidAt: new Date('2026-09-15T12:00:00Z'),
    };
    beforeEach(() => {
      f.state().estimate[0].expiresAt = new Date(deadline);
      jest.useFakeTimers({ now: new Date('2026-10-12T12:00:00Z') });
    });
    afterEach(() => { jest.useRealTimers(); });
    const passDeadline = () => jest.setSystemTime(new Date('2026-10-14T12:00:00Z'));

    function permitOnly(internal = true) {
      const e = installation(internal);
      e.paymentPlanSnapshot = null;
      e.installationJob.dealerMeasurementsAcceptedAt = new Date('2026-09-14T12:00:00Z');
      e.payments = [{
        type: 'PERMIT', installationJobId: 5, status: 'PAID', baseAmount: '1500.00',
        paidAt: new Date('2026-09-15T12:00:00Z'), payerType: internal ? 'CUSTOMER' : 'ACCOUNT_OWNER',
      }];
      return e;
    }

    describe.each(['detailed', 'total'] as const)('Legacy permit payment in %s mode', mode => {
      it.each([true, false])('signs the City Fee change after expiry (prepared before expiry: %s)', async preparedBefore => {
        const e = permitOnly();
        const link = mode === 'total' ? e.publicTotalToken : e.publicToken;
        const first = await ready(mode);
        await service.sign(link, first.id, input(first), {});
        const original = await service.publicDocument(link, first.id, 'signed');
        if (!preparedBefore) {
          passDeadline();
          expect(await ready(mode)).toMatchObject({ id: first.id, state: 'SIGNED' });
        }
        await withAgreementTransaction(f.db, 1, async () => {
          e.installationJob.permit.cityFee = '300.00';
          e.installationJob.status = 'MATERIAL_PAYMENT_PENDING';
        });
        const change = (await new ContractsController(service).prepare(
          1, { pricingMode: mode }, { user: dealer } as any,
        )).current!;
        expect(change).toMatchObject({ kind: 'CHANGE_ORDER', baseAgreementId: first.id, changeOrderNumber: 1 });
        if (preparedBefore) passDeadline();
        await expect(service.sign(link, first.id, input(first), {})).rejects.toThrow('changed');
        const { payments, create } = paymentHarness();
        const checkout = () => payments.createCheckoutSessionForPublicToken({ token: link, agreementId: change.id });
        await expect(checkout()).rejects.toThrow('Review and sign');
        expect(create).not.toHaveBeenCalled();
        await new PublicContractsController(service).sign(link, change.id, input(change), { get: jest.fn() } as any);
        await expect(checkout()).resolves.toEqual({ url: 'https://checkout.stripe.com/test' });
        expect(await ready(mode)).toMatchObject({ id: change.id, state: 'SIGNED' });
        expect(await service.publicDocument(link, first.id, 'signed')).toEqual(original);
        expect(f.state().estimate[0].expiresAt).toEqual(deadline);
      });
    });

    it.each([true, false])('allows the first signature after a permit payment without changing public payment access (internal: %s)', async internal => {
      permitOnly(internal);
      passDeadline();
      const agreement = await ready();
      expect(agreement.kind).toBe('AGREEMENT');
      expect(await service.publicInfo(token, agreement.id)).toMatchObject({
        paymentsEnabled: internal, customerChanges: null,
      });
      const result = await service.sign(token, agreement.id, input(agreement), {});
      expect(result.current.state).toBe('SIGNED');
      if (!internal) await expect(getAgreementPaymentRequirement(f.db, 1, token)).rejects.toThrow('link not found');
    });

    it.each(['Expired', 'Canceled', 'canceled installation', 'expired promotion'])('keeps a paid permit from overriding %s', async reason => {
      const e = permitOnly();
      const agreement = await ready();
      if (reason === 'canceled installation') e.installationJob.canceledAt = new Date();
      else if (reason === 'expired promotion') e.promotionExpiresAt = deadline;
      else e.status.name = reason;
      passDeadline();
      const message = e.status.name === 'Active' ? 'This estimate has expired' : 'Only active';
      await expect(ready()).rejects.toThrow(message);
      await expect(service.sign(token, agreement.id, input(agreement), {})).rejects.toThrow(message);
      expect(pdf.receipt).not.toHaveBeenCalled();
    });

    it.each(['detailed', 'total'] as const)(
      'allows an outstanding %s signature and a new agreement after remeasurement with a paid deposit',
      async mode => {
        const e = installation();
        e.installationJob.status = 'MEASUREMENT_SCHEDULED';
        e.installationJob.permit = null;
        e.payments = [{ ...deposit }];
        const link = mode === 'total' ? e.publicTotalToken : e.publicToken;
        const first = await ready(mode);
        passDeadline();
        await service.sign(link, first.id, input(first), {});
        const original = await service.publicDocument(link, first.id, 'signed');
        expect((await ready(mode)).id).toBe(first.id);

        await withAgreementTransaction(f.db, 1, async () => {
          e.pieces[0].width = 50;
        });
        expect((await service.publicInfo(link, first.id)).current.state).toBe('REQUIRES_NEW_SIGNATURE');
        expect((await getAgreementPaymentRequirement(f.db, 1, link)).satisfied).toBe(false);
        const revised = await ready(mode);
        expect(revised.id).not.toBe(first.id);
        await expect(service.sign(link, first.id, input(first), {})).rejects.toThrow('changed');
        await service.sign(link, revised.id, input(revised), {});
        expect((await getAgreementPaymentRequirement(f.db, 1, link)).satisfied).toBe(true);
        expect(await service.publicDocument(link, first.id, 'signed')).toEqual(original);
        expect(f.state().estimate[0].expiresAt).toEqual(deadline);
      },
    );

    it.each([
      { type: 'MATERIAL', status: 'PAID', baseAmount: '100' },
      { type: 'INSTALLMENT', status: 'PENDING', sequence: 1, netPaidBaseAmount: '100', stripeSessionId: 'retry' },
    ])('recognizes a prior $type contribution when preparing and signing', async payment => {
      f.state().estimate[0].payments = [payment];
      passDeadline();
      const agreement = await ready();
      const signed = await service.sign(token, agreement.id, input(agreement), {});
      expect(signed.current.state).toBe('SIGNED');
    });

    it.each([
      { name: 'no payment', payments: [] },
      { name: 'an open checkout', payments: [{ type: 'INSTALLMENT', status: 'PENDING', baseAmount: '100', stripeSessionId: 'open' }] },
      { name: 'a retained deposit', payments: [deposit], canceled: true },
      { name: 'a deposit for another job', payments: [{ ...deposit, installationJobId: 6 }] },
      { name: 'an incomplete deposit', payments: [{ ...deposit, originalBaseAmount: '250', netPaidBaseAmount: '100' }] },
      { name: 'a deposit and an expired unlocked promotion', payments: [deposit], promotionExpiresAt: deadline },
      { name: 'a fully refunded installment', payments: [{ type: 'INSTALLMENT', status: 'REFUNDED', netPaidBaseAmount: '0', refundedAmount: '100' }] },
      { name: 'a payment under refund review', payments: [{ type: 'MATERIAL', status: 'PAID', baseAmount: '100', refundReviewPending: true }] },
      { name: 'an unrelated charge', payments: [{ type: 'EXTRA', status: 'PAID', baseAmount: '250' }] },
      { name: 'a zero confirmation', payments: [{ type: 'INSTALLMENT', status: 'PAID', baseAmount: '0' }] },
    ])('blocks preparation and signature with only $name', async ({ payments, canceled, promotionExpiresAt }) => {
      const e = installation();
      if (canceled) e.installationJob.status = 'CANCELED';
      e.promotionExpiresAt = promotionExpiresAt;
      e.payments = payments;
      const agreement = await ready();
      passDeadline();
      await expect(ready()).rejects.toThrow('This estimate has expired');
      await expect(service.sign(token, agreement.id, input(agreement), {})).rejects.toThrow('This estimate has expired');
      expect(pdf.receipt).not.toHaveBeenCalled();
    });
  });

  describe.each(['detailed', 'total'] as const)('Permit responsibility on a signed %s estimate', mode => {
    it.each([
      { width: 48, pendingLink: false, kind: 'CHANGE_ORDER' },
      { width: 50, pendingLink: false, kind: 'AGREEMENT' },
      { width: 50, pendingLink: true, kind: 'AGREEMENT' },
    ])('requires one $kind after remeasurement to $width inches and removal of permit management (pending link: $pendingLink)', async ({
      width, pendingLink, kind,
    }) => {
      const e = installation();
      const link = mode === 'total' ? e.publicTotalToken : e.publicToken;
      e.units = 1;
      e.paymentPlanSnapshot = { version: 1, planId: 1, name: 'Default', definition: defaultPlan };
      e.installationJob.status = 'DEPOSIT_PAYMENT_PENDING';
      e.installationJob.quotes[0].status = 'DRAFT';
      const first = await ready(mode);
      await service.sign(link, first.id, input(first), {});
      const original = await service.publicDocument(link, first.id, 'signed');

      e.payments = [{ type: 'INSTALLATION_DEPOSIT', installationJobId: 5, status: 'PAID', baseAmount: '250.00' }];
      await withAgreementTransaction(f.db, 1, async () => {
        e.pieces[0].width = width;
        e.installationJob.status = 'MATERIAL_PAYMENT_PENDING';
        e.installationJob.quotes[0].status = 'APPROVED';
      });
      const unsigned = pendingLink ? await ready(mode) : null;
      await withAgreementTransaction(f.db, 1, async () => {
        e.installationJob.permit = null;
      });
      if (unsigned) {
        expect(unsigned.state).toBe('AWAITING_SIGNATURE');
        await expect(service.sign(link, unsigned.id, input(unsigned), {})).rejects.toThrow('changed');
      }
      expect((await service.estimateInfo(1, mode, dealer)).nextSignatureKind).toBe(kind);
      const updated = await ready(mode);
      expect(updated.id).not.toBe(unsigned?.id);
      expect(updated.kind).toBe(kind);
      expect(updated.baseAgreementId).toBe(kind === 'CHANGE_ORDER' ? first.id : null);
      expect(await service.publicSnapshot(link, updated.id)).toMatchObject({
        pieces: [{ width }],
        installationSummary: { permitIncluded: false, permitFee: null, cityFee: null },
        paymentSchedule: { total: '2070.00', depositPaid: '250.00', balance: '1820.00', cityFeePending: false },
      });
      const info = await service.publicInfo(link, updated.id);
      if (kind === 'CHANGE_ORDER') {
        expect(info.customerChanges).toBeNull();
        expect(info.changeOrder).toMatchObject({ difference: '-1500.00', newTotal: '2070.00', newIncomplete: false });
      } else {
        expect(info.changeOrder).toBeNull();
        expect(info.customerChanges).toMatchObject({ basis: 'SIGNED', difference: '-1500.00', pieces: [{ action: 'UPDATE' }] });
      }

      const { payments, create } = paymentHarness(PaymentType.INSTALLMENT, 820);
      const checkout = () => payments.createCheckoutSessionForPublicToken({ token: link, agreementId: updated.id });
      await expect(checkout()).rejects.toThrow('Review and sign');
      expect(create).not.toHaveBeenCalled();
      await service.sign(link, updated.id, input(updated), {});
      await expect(checkout()).resolves.toEqual({ url: 'https://checkout.stripe.com/test' });
      expect(create).toHaveBeenCalledTimes(1);
      expect((await service.estimateInfo(1, mode, dealer)).history.map(item => item!.id)).toEqual([updated.id, first.id]);
      expect(await service.publicDocument(link, first.id, 'signed')).toEqual(original);
    });
  });

  it.each(['detailed', 'total'] as const)(
    'creates a %s City Fee change order against the last signed charges',
    async (mode) => {
      const e = installation();
      const publicToken = mode === 'total' ? `total_${token}` : token;
      const first = await ready(mode);
      await service.sign(publicToken, first.id, input(first), {});
      const originalPdf = await service.publicDocument(
        publicToken,
        first.id,
        'signed',
      );
      e.installationJob.permit.cityFee = '300.00';
      expect(
        (await service.estimateInfo(1, mode, dealer)).nextSignatureKind,
      ).toBe('CHANGE_ORDER');
      const next = await ready(mode);
      expect(next.kind).toBe('CHANGE_ORDER');
      expect(next.baseAgreementId).toBe(first.id);
      const info = await service.publicInfo(publicToken, next.id);
      expect(info.paymentsEnabled).toBe(true);
      expect(info.history.map((row) => row.id)).toEqual([first.id]);
      expect(info.changeOrder).toMatchObject({
        previousTotal: '3570.00',
        newTotal: '3870.00',
        difference: '300.00',
        previousIncomplete: true,
        newIncomplete: false,
      });
      if (mode === 'detailed')
        expect(info.changeOrder.items).toEqual([
          {
            description: 'City Fee',
            before: {
              key: 'City Fee:1',
              description: 'City Fee',
              amount: null,
            },
            after: {
              key: 'City Fee:1',
              description: 'City Fee',
              amount: '300.00',
            },
          },
        ]);
      else expect(info.changeOrder.items).toEqual([]);
      const nextSnapshot: any = await service.publicSnapshot(
        publicToken,
        next.id,
      );
      const html = changeOrderHtml(nextSnapshot);
      expect(html).toContain('Change Order #1');
      expect(html).toContain('$3,870.00');
      if (mode === 'detailed') expect(html).toContain('Pending');
      else expect(html).not.toContain('$1,000.00');
      await service.sign(publicToken, next.id, input(next), {});
      expect(
        (
          await PDFDocument.load(
            await service.publicDocument(publicToken, next.id, 'signed'),
          )
        ).getPageCount(),
      ).toBe(2);
      expect(
        await service.publicDocument(publicToken, first.id, 'signed'),
      ).toEqual(originalPdf);
      e.installationJob.quotes[0].total = '1200.00';
      const third = await ready(mode);
      const thirdInfo = await service.publicInfo(publicToken, third.id);
      expect(third.changeOrderNumber).toBe(2);
      expect(third.baseAgreementId).toBe(next.id);
      expect(thirdInfo.changeOrder.difference).toBe('200.00');
      expect(thirdInfo.history.map((row) => row.id)).toEqual([
        next.id,
        first.id,
      ]);
    },
  );

  async function prepareTrimRemoval(mode: 'detailed' | 'total') {
    const estimate = f.state().estimate[0];
    estimate.customerCharges = ['100.00', '200.00'].map((pricingValue, index) => ({
      id: index + 1, origin: 'DEALER', source: 'CUSTOM', description: 'Trim',
      pricingMode: 'FINAL', pricingValue, sortOrder: index + 1,
    }));
    const publicToken = mode === 'total' ? estimate.publicTotalToken : token;
    const first = await ready(mode);
    await service.sign(publicToken, first.id, input(first), {});
    const signedPdf = await service.publicDocument(publicToken, first.id, 'signed');
    estimate.customerCharges.shift();
    const pending = await ready(mode);
    return { publicToken, first, signedPdf, pending };
  }

  it.each(['detailed', 'total'] as const)(
    'shows only the removed Trim charge in the %s Change Order and preserves the signed agreement',
    async (mode) => {
      const { publicToken, first, signedPdf, pending } = await prepareTrimRemoval(mode);
      expect(pending).toMatchObject({ kind: 'CHANGE_ORDER', baseAgreementId: first.id });
      const { changeOrder } = await service.publicInfo(publicToken, pending.id);
      expect(changeOrder).toMatchObject({
        changedCharges: ['Trim'],
        previousTotal: '1370.00', newTotal: '1270.00', difference: '-100.00',
      });
      const snapshot = await service.publicSnapshot(publicToken, pending.id);
      expect(pdf.changeOrder).toHaveBeenCalledWith(snapshot);
      const html = changeOrderHtml(snapshot);
      expect(html).toContain('$1,370.00');
      expect(html).toContain('$1,270.00');
      expect(html).toContain('-$100.00');
      expect(html).not.toContain('$200.00');
      if (mode === 'detailed') {
        expect(changeOrder.items).toMatchObject([
          { description: 'Trim', before: { amount: '100.00' }, after: null },
        ]);
        expect(html).toContain('<td>Trim</td><td>$100.00</td><td>Not included</td>');
      } else {
        expect(changeOrder.items).toEqual([]);
        expect(html).toContain('<p>Trim</p>');
        expect(html).not.toContain('<table>');
      }
      expect((await ready(mode)).id).toBe(pending.id);
      expect(pdf.changeOrder).toHaveBeenCalledTimes(1);
      expect(await service.publicDocument(publicToken, first.id, 'signed')).toEqual(signedPdf);
    },
  );

  it('keeps the saved comparison and PDF of a previously issued pending Change Order', async () => {
    const { pending } = await prepareTrimRemoval('detailed');
    const [original, issued] = f.state().estimateAgreement;
    const [removed, retained] = original.chargesSnapshot.lines;
    // Older documents paired equal names by position, even after removing a line.
    issued.snapshot.changeOrder.items = [
      { description: 'Trim', before: removed, after: issued.chargesSnapshot.lines[0] },
      { description: 'Trim', before: retained, after: null },
    ];
    const saved = structuredClone(issued);
    const savedPdf = await service.publicDocument(token, pending.id, 'quote');
    expect((await ready()).id).toBe(pending.id);
    expect((await service.publicInfo(token, pending.id)).changeOrder).toEqual(saved.snapshot.changeOrder);
    expect(issued).toEqual(saved);
    expect(pdf.changeOrder).toHaveBeenCalledTimes(1);
    expect(await service.publicDocument(token, pending.id, 'quote')).toEqual(savedPdf);
  });

  it.each(['ignored', 'fixed'] as const)(
    'ignores %s external-dealer City Fee cost changes and keeps payments private',
    async (kind) => {
      const e = installation(false);
      e.customerCharges = [
        {
          id: 9,
          origin: 'SYSTEM',
          source: 'CITY_FEE',
          sourceKey: 'CITY_FEE',
          description: 'City Fee',
          pricingMode: 'FINAL',
          pricingValue: '500.00',
          usedInCustomerQuote: kind === 'fixed',
          sortOrder: 910,
        },
      ];
      const first = await ready();
      await service.sign(token, first.id, input(first), {});
      e.installationJob.permit.cityFee = '300.00';
      expect((await service.publicInfo(token, first.id)).current.state).toBe(
        'SIGNED',
      );
      expect((await service.publicInfo(token, first.id)).paymentsEnabled).toBe(
        false,
      );
      expect((await ready()).id).toBe(first.id);
      e.customerCharges[0].usedInCustomerQuote = true;
      e.customerCharges[0].pricingValue = '550.00';
      expect((await ready()).kind).toBe('CHANGE_ORDER');
    },
  );

  it('supports dealer-created charges without a company permit or installation job', async () => {
    const first = await ready();
    await service.sign(token, first.id, input(first), {});
    f.state().estimate[0].customerCharges = [
      {
        id: 5,
        origin: 'DEALER',
        source: 'CUSTOM',
        description: 'Dealer permit processing',
        pricingMode: 'FINAL',
        pricingValue: '250.00',
        sortOrder: 1,
      },
    ];
    const next = await ready();
    const info = await service.publicInfo(token, next.id);
    expect(info.changeOrder.items[0]).toMatchObject({
      before: null,
      after: { amount: '250.00' },
    });
    expect(info.paymentsEnabled).toBe(false);
  });

  it.each(['width', 'qty', 'idConf', 'customerPrice'] as const)(
    'requires the complete agreement when material %s changes, including after a signed change order',
    async (field) => {
      const e = installation();
      const first = await ready();
      await service.sign(token, first.id, input(first), {});
      e.installationJob.permit.cityFee = '300.00';
      const change = await ready();
      await service.sign(token, change.id, input(change), {});
      e.pieces[0][field] = Number(e.pieces[0][field]) + 1;
      e.installationJob.quotes[0].total = '1400.00';
      expect(
        (await service.estimateInfo(1, 'detailed', dealer)).nextSignatureKind,
      ).toBe('AGREEMENT');
      const full = await ready();
      expect(full.kind).toBe('AGREEMENT');
      expect(full.baseAgreementId).toBeNull();
      expect((await service.publicInfo(token, full.id)).customerChanges).toMatchObject({
        basis: 'SIGNED', previousTotal: '3870.00', newTotal: '4270.00', difference: '400.00',
      });
      expect(pdf.quote).toHaveBeenCalledTimes(2);
      expect(await service.publicSnapshot(token, full.id)).toHaveProperty(
        'installationSummary.installationTotal',
        '1400.00',
      );
    },
  );

  it('requires a complete agreement for a replacement dealer contract even if only fees changed', async () => {
    const e = installation();
    const first = await ready();
    await service.sign(token, first.id, input(first), {});
    e.installationJob.permit.cityFee = '300.00';
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.addPage();
    await service.upload(dealer, {
      buffer: Buffer.from(await doc.save()),
      originalname: 'Updated.pdf',
    } as any);
    expect(
      (await service.prepare(1, 'detailed', true, dealer)).current.kind,
    ).toBe('AGREEMENT');
  });

  it('rejects a stale change order and groups further edits against the last acceptance', async () => {
    const e = installation();
    const first = await ready();
    await service.sign(token, first.id, input(first), {});
    e.installationJob.permit.cityFee = '300.00';
    const stale = await ready();
    e.installationJob.quotes[0].total = '1100.00';
    await expect(
      service.sign(token, stale.id, input(stale), {}),
    ).rejects.toThrow('changed');
    const next = await ready();
    const info = await service.publicInfo(token, next.id);
    expect(info.changeOrder.difference).toBe('400.00');
    expect(info.changeOrder.items).toHaveLength(2);
    expect(next.baseAgreementId).toBe(first.id);
    expect(
      f.state().estimateAgreement.find((row: any) => row.id === stale.id),
    ).toBeUndefined();
  });

  it('supports a prior detailed signed agreement without rewriting its original snapshot or hash', async () => {
    const e = installation();
    const first = await ready();
    const row = f.state().estimateAgreement[0];
    row.materialHash = null;
    row.chargesSnapshot = null;
    row.contentHash = contentHash(e);
    first.contentHash = row.contentHash;
    await service.sign(token, first.id, input(first), {});
    const original = structuredClone(row.snapshot);
    const digest = row.contentHash;
    e.installationJob.permit.cityFee = '300.00';
    const next = await ready();
    expect(next.kind).toBe('CHANGE_ORDER');
    expect(row.snapshot).toEqual(original);
    expect(row.contentHash).toBe(digest);
  });

  it('keeps a legacy total-only acceptance valid until it changes, then requests a complete signature', async () => {
    const e = installation();
    const first = await ready('total');
    const row = f.state().estimateAgreement[0];
    row.materialHash = null;
    row.chargesSnapshot = null;
    row.contentHash = contentHash(e);
    first.contentHash = row.contentHash;
    await service.sign(`total_${token}`, first.id, input(first), {});
    expect((await ready('total')).id).toBe(first.id);
    e.installationJob.permit.cityFee = '300.00';
    expect((await ready('total')).kind).toBe('AGREEMENT');
  });

  it('treats installation discounts as charges and material discounts as full-agreement changes', async () => {
    const e = installation();
    const first = await ready();
    await service.sign(token, first.id, input(first), {});
    e.manualDiscount = {
      scope: 'INSTALLATION',
      type: 'AMOUNT',
      value: '100',
      materialDiscountBasis: 'BEFORE_TAX',
    };
    const change = await ready();
    expect(change.kind).toBe('CHANGE_ORDER');
    expect(
      (await service.publicInfo(token, change.id)).changeOrder.difference,
    ).toBe('-100.00');
    await service.sign(token, change.id, input(change), {});
    e.manualDiscount = {
      scope: 'MATERIAL',
      type: 'AMOUNT',
      value: '100',
      materialDiscountBasis: 'BEFORE_TAX',
    };
    expect((await ready()).kind).toBe('AGREEMENT');
  });

  it('does not impose a signature just because the dealer uploaded a contract', async () => {
    installation();
    expect(f.state().dealerContract).toHaveLength(1);
    expect(await getAgreementPaymentRequirement(f.db, 1, token)).toEqual({
      required: false, satisfied: true, signingUrl: null,
    });
    const { payments, create } = paymentHarness();
    await payments.createCheckoutSessionForPublicToken({ token });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('requires the issued agreement when agreementId is omitted, and accepts the same request after signing', async () => {
    installation();
    const a = await ready();
    const { payments, create } = paymentHarness();
    await expect(payments.createCheckoutSessionForPublicToken({ token })).rejects.toThrow('Review and sign');
    expect(create).not.toHaveBeenCalled();
    await service.sign(token, a.id, input(a), {});
    await payments.createCheckoutSessionForPublicToken({ token });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each(['detailed', 'total'] as const)(
    'accepts a current %s signature from both payment links without signing the other document', async (signedMode) => {
      installation();
      const detailed = await ready('detailed');
      const total = await ready('total');
      const signed = signedMode === 'detailed' ? detailed : total;
      const other = signedMode === 'detailed' ? total : detailed;
      const signedToken = signedMode === 'detailed' ? token : `total_${token}`;
      const otherSnapshot = structuredClone(f.state().estimateAgreement.find(a => a.id === other.id).snapshot);
      await service.sign(signedToken, signed.id, input(signed), {});
      const originalPdf = await service.publicDocument(signedToken, signed.id, 'signed');
      const { payments, create } = paymentHarness();
      for (const [link, document] of [[token, detailed], [`total_${token}`, total]] as const) {
        expect(await getAgreementPaymentRequirement(f.db, 1, link)).toEqual({
          required: true, satisfied: true, signingUrl: null,
        });
        await payments.createCheckoutSessionForPublicToken({ token: link, agreementId: document.id });
        await payments.createCheckoutSessionForPublicToken({ token: link });
      }
      expect(create).toHaveBeenCalledTimes(4);
      const unsigned = f.state().estimateAgreement.find(a => a.id === other.id);
      expect(unsigned.signedAt).toBeNull();
      expect(unsigned.signature).toBeUndefined();
      expect(unsigned.snapshot).toEqual(otherSnapshot);
      expect(await service.publicDocument(signedToken, signed.id, 'signed')).toEqual(originalPdf);
      // Reconocer la firma no amplía el acceso al PDF detallado.
      await expect(service.publicDocument(`total_${token}`, detailed.id, 'quote')).rejects.toThrow('not found');
    },
  );

  it('only returns a signing link for the current token presentation', async () => {
    installation();
    const detailed = await ready();
    expect(await getAgreementPaymentRequirement(f.db, 1, `total_${token}`)).toEqual({
      required: true, satisfied: false, signingUrl: null,
    });
    const total = await ready('total');
    expect(await getAgreementPaymentRequirement(f.db, 1, `total_${token}`)).toEqual({
      required: true, satisfied: false,
      signingUrl: `/public/estimates/total_${token}/agreements/${total.id}`,
    });
    expect((await getAgreementPaymentRequirement(f.db, 1, token)).signingUrl).toContain(detailed.id);
  });

  it('rejects a supplied foreign or wrong-presentation agreement even when a valid signature exists', async () => {
    installation();
    const detailed = await ready();
    await service.sign(token, detailed.id, input(detailed), {});
    const foreign = { ...f.state().estimateAgreement[0], id: randomUUID(), estimateId: 2 };
    f.state().estimateAgreement.push(foreign);
    for (const id of [foreign.id, randomUUID()])
      await expect(requireSignedAgreementForPayment(f.db, 1, token, id)).rejects.toThrow('Review and sign');
    await expect(requireSignedAgreementForPayment(f.db, 1, `total_${token}`, detailed.id)).rejects.toThrow('Review and sign');
  });

  it('keeps a changed agreement required, accepts its signed Change Order across views, and rejects the stale document', async () => {
    const e = installation();
    const first = await ready();
    await service.sign(token, first.id, input(first), {});
    e.installationJob.permit.cityFee = '350.00';
    await expect(requireSignedAgreementForPayment(f.db, 1, token)).rejects.toThrow('Review and sign');
    const change = await ready();
    expect(change.kind).toBe('CHANGE_ORDER');
    await expect(requireSignedAgreementForPayment(f.db, 1, token)).rejects.toThrow('Review and sign');
    await service.sign(token, change.id, input(change), {});
    await expect(requireSignedAgreementForPayment(f.db, 1, `total_${token}`)).resolves.toBeUndefined();
    await expect(requireSignedAgreementForPayment(f.db, 1, token, first.id)).rejects.toThrow('Review and sign');
  });

  it('does not revive an invalidated signature after restoring the original content', async () => {
    const e = installation();
    const first = await ready();
    await service.sign(token, first.id, input(first), {});
    e.pieces[0].width = 49;
    await invalidateChangedAgreements(f.db, 1);
    e.pieces[0].width = 48;
    expect(await getAgreementPaymentRequirement(f.db, 1, token)).toEqual({
      required: true, satisfied: false, signingUrl: null,
    });
    await expect(requireSignedAgreementForPayment(f.db, 1, token)).rejects.toThrow('Review and sign');
  });

  it('requires the replacement contract but does not change acceptance on an unrelated upload', async () => {
    installation();
    const first = await ready();
    await service.sign(token, first.id, input(first), {});
    const replacement = await PDFDocument.create();
    replacement.addPage([400, 500]);
    await service.upload(dealer, { buffer: Buffer.from(await replacement.save()), originalname: 'New.pdf' } as any);
    await expect(requireSignedAgreementForPayment(f.db, 1, token)).resolves.toBeUndefined();
    const newer = (await service.prepare(1, 'total', true, dealer)).current!;
    await expect(requireSignedAgreementForPayment(f.db, 1, token)).rejects.toThrow('Review and sign');
    await service.sign(`total_${token}`, newer.id, input(newer), {});
    await expect(requireSignedAgreementForPayment(f.db, 1, token)).resolves.toBeUndefined();
  });

  it.each([250, 300])('keeps the installation deposit of %s payable without a contract signature', async amount => {
    installation();
    const first = await ready();
    const { payments, create, workflow } = paymentHarness(PaymentType.INSTALLATION_DEPOSIT, amount);
    await payments.createCheckoutSessionForPublicToken({
      token, agreementId: first.id, installationDepositTermsAccepted: true,
    });
    expect(workflow.getPaymentContext.mock.calls[0][3]).toBe(true);
    expect(create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(amount * 100);
    expect(f.state().estimateAgreement[0].signedAt).toBeNull();
  });

  it('does not exempt a non-deposit charge just because it is $250', async () => {
    installation();
    await ready();
    const { payments, create } = paymentHarness(PaymentType.MATERIAL, 250);
    await expect(payments.createCheckoutSessionForPublicToken({ token })).rejects.toThrow('Review and sign');
    expect(create).not.toHaveBeenCalled();
  });

  it('checks current acceptance before resuming an existing Stripe checkout', async () => {
    installation();
    await ready();
    const { payments, create, retrieve } = paymentHarness();
    f.db.payment.findUnique.mockResolvedValue({ id: 42, status: 'PENDING', stripeSessionId: 'cs_open' });
    await expect(payments.createCheckoutSessionForPublicToken({ token })).rejects.toThrow('Review and sign');
    expect(create).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
  });

  it.each([
    { sequences: [1] }, { sequences: [1, 2, 3] }, { payFullBalance: true, expectedBalance: 1370 },
    { items: [{ type: PaymentType.DELIVERY, sequence: 1 }, { type: PaymentType.EXTRA, sequence: 1 }], expectedBalance: 1370 },
    { items: [{ type: PaymentType.INSTALLATION_DEPOSIT, sequence: 1 }, { type: PaymentType.DELIVERY, sequence: 1 }], expectedBalance: 1370 },
  ])('checks acceptance for an installment selection or advance balance: %j', async selection => {
    installation();
    const first = await ready();
    const { payments, context } = paymentHarness(PaymentType.INSTALLMENT);
    jest.spyOn(payments as any, 'selectedPaymentContexts').mockImplementation(async (_tx, params: any) =>
      (params.items ?? (params.sequences ?? [1, 2, 3]).map((sequence: number) => ({ type: PaymentType.INSTALLMENT, sequence })))
        .map((item: any) => ({ ...context(), type: item.type, paymentSequence: item.sequence })),
    );
    const resume = jest.spyOn(payments as any, 'resumeOrCloseSelectedCheckouts').mockResolvedValue({ url: 'https://checkout.stripe.com/group' });
    await expect(payments.createCheckoutSessionForPublicToken({ token, ...selection })).rejects.toThrow('Review and sign');
    expect(resume).not.toHaveBeenCalled();
    await service.sign(token, first.id, input(first), {});
    await expect(payments.createCheckoutSessionForPublicToken({ token, ...selection })).resolves.toEqual({ url: 'https://checkout.stripe.com/group' });
  });

  it('lets an external dealer pay independently of the unsigned customer contract', async () => {
    installation(false);
    await ready();
    const { payments, create } = paymentHarness();
    await payments.createCheckoutSessionForEstimate({ estimateId: 1, type: PaymentType.MATERIAL, user: dealer });
    expect(create).toHaveBeenCalledTimes(1);
    expect(f.state().estimateAgreement[0].signedAt).toBeNull();
  });

  it('only opens an internal customer checkout for the signed current document and preserves its return link', async () => {
    const e = installation();
    e.installationJob.permit.cityFee = '300.00';
    const first = await ready();
    f.db.payment = {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: 42 }),
      update: jest.fn().mockResolvedValue({}),
    };
    const workflow = {
      getPaymentContext: jest.fn(async () => ({
        estimate: f.state().estimate[0],
        job: f.state().estimate[0].installationJob,
        paymentSequence: 1,
        description: 'Material and City Fee',
        baseAmount: new Prisma.Decimal(1370),
        surchargePercent: new Prisma.Decimal(0),
        surchargeAmount: new Prisma.Decimal(0),
        totalAmount: new Prisma.Decimal(1370),
      })),
    };
    const payments = new PaymentsService(
      f.db,
      {
        get: (key: string) =>
          key === 'STRIPE_SECRET_KEY'
            ? 'sk_test_local'
            : 'http://localhost:3000',
      } as any,
      workflow as any,
      {} as any,
    );
    jest.spyOn(payments, 'getPublicPaymentContext').mockResolvedValue({
      enabled: true,
      payment: { type: 'MATERIAL', sequence: 1 },
    } as any);
    const create = jest.fn().mockResolvedValue({
      id: 'cs_test',
      url: 'https://checkout.stripe.com/test',
    });
    (payments as any).stripe = { checkout: { sessions: { create } } };
    await expect(
      payments.createCheckoutSessionForPublicToken({
        token,
        agreementId: first.id,
      }),
    ).rejects.toThrow('Review and sign');
    expect(create).not.toHaveBeenCalled();
    await service.sign(token, first.id, input(first), {});
    expect(
      await payments.createCheckoutSessionForPublicToken({
        token,
        agreementId: first.id,
      }),
    ).toEqual({ url: 'https://checkout.stripe.com/test' });
    expect(create.mock.calls[0][0].success_url).toContain(
      `agreementId=${first.id}`,
    );
    expect(create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(
      137000,
    );
    f.state().estimate[0].installationJob.permit.cityFee = '350.00';
    await expect(
      payments.createCheckoutSessionForPublicToken({
        token,
        agreementId: first.id,
      }),
    ).rejects.toThrow('Review and sign');
    await expect(
      payments.createCheckoutSessionForPublicToken({
        token: `total_${token}`,
        agreementId: first.id,
      }),
    ).rejects.toThrow('Review and sign');
    f.state().estimate[0].dealerModeSnapshot = 'EXTERNAL';
    await expect(
      payments.createCheckoutSessionForPublicToken({
        token,
        agreementId: first.id,
      }),
    ).rejects.toThrow('not found');
    expect(create).toHaveBeenCalledTimes(1);
  });
});
