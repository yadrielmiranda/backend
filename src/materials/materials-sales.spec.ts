import { Prisma } from '@prisma/client';
import { MaterialsSalesService } from './materials-sales.service';
import { MaterialsInventoryService } from './materials-inventory.service';

const D = (value: string | number) => new Prisma.Decimal(value);
const admin = { id: 9, role: { name: 'admin' as const } };
const customer = { id: 7, role: { name: 'client' as const } };
const requestKey = '956fcf32-2cca-4cbf-8e50-cc68919c9ea9';

function fixture() {
  const payments: any[] = [];
  const operations = new Map<string, any>();
  const sale: any = {
    id: 1, code: 'MS-TEST', publicToken: 'a'.repeat(64), status: 'CONFIRMED', storeId: 1,
    store: { id: 1, name: 'Shelf A', isActive: true }, customerName: 'Customer', customerEmail: 'buyer@example.test', customerPhone: null,
    note: 'Staff only note', subtotal: D(100), discountAmount: D(0), taxRate: D(0), taxAmount: D(0), total: D(100), paidAmount: D(0),
    currency: 'usd', requireFullPayment: true, createdById: 9, customerUserId: null, version: 0, expiresAt: null,
    createdAt: new Date(), confirmedAt: new Date(), deliveredAt: null, canceledAt: null,
    lines: [{ id: 1, productId: 1, storeId: 1, presentationId: 1, productName: 'Caulking', productCode: 'MAT-1', presentationName: 'Tube', multiplier: 1, quantity: 4, unitPrice: D(25), lineTotal: D(100) }], payments,
  };
  const db: any = {
    $queryRaw: jest.fn(async () => [{ id: 1 }]),
    $transaction: jest.fn(async (work: any) => work(db)),
    materialSale: {
      findUnique: jest.fn(async ({ where }) => where.id === 1 || where.publicToken === sale.publicToken ? sale : null),
      findMany: jest.fn(async () => [sale]), count: jest.fn(async () => 0),
      update: jest.fn(async ({ data }) => { for (const [key, value] of Object.entries(data)) sale[key] = key === 'version' ? sale.version + 1 : value; return sale; }),
      create: jest.fn(async ({ data }) => {
        Object.assign(sale, data, { id: 1, lines: data.lines.create.map((line: any, i: number) => ({ id: i + 1, ...line })), payments });
        return sale;
      }),
    },
    materialPayment: {
      findUnique: jest.fn(async ({ where }) => payments.find(p => where.id ? p.id === where.id : p.requestKey === where.requestKey) || null),
      findUniqueOrThrow: jest.fn(async ({ where }) => payments.find(p => p.id === where.id)),
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async ({ where }) => payments.filter(p => p.saleId === where.saleId && p.status === where.status)),
      create: jest.fn(async ({ data }) => { const p = { id: payments.length + 11, createdAt: new Date(), status: 'PENDING', refundedAmount: D(0), refundReviews: [], currency: 'usd', stripeSessionId: null, ...data }; payments.push(p); return p; }),
      update: jest.fn(async ({ where, data }) => Object.assign(payments.find(p => p.id === where.id), data)),
      updateMany: jest.fn(async ({ where, data }) => { const p = payments.find(p => p.id === where.id && p.status === where.status && !p.stripeSessionId); if (p) Object.assign(p, data); return { count: p ? 1 : 0 }; }),
    },
    globalParameter: { findUnique: jest.fn(async () => ({ value: D('.07') })) },
    warehouseStore: { findUnique: jest.fn(async () => sale.store), findMany: jest.fn(async () => [sale.store]) },
    materialPresentation: { findMany: jest.fn(async () => []) },
    materialOperation: {
      findUnique: jest.fn(async ({ where }) => operations.get(where.requestKey) ?? null),
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }) => { operations.set(data.requestKey, data); return data; }),
    },
    materialProduct: { findMany: jest.fn(async () => []) },
    user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, username: 'buyer', firstName: 'Account', lastName: 'Buyer', email: 'ACCOUNT@example.test', phone: '555-0100', isActive: true, deletedAt: null, role: { name: 'client' } })), findMany: jest.fn(async () => []) },
    eventLog: { create: jest.fn(async () => ({})) },
  };
  const inventory: any = {
    operation: jest.fn(async (_key, _payload, _actor, _kind, work) => work(db)),
    lockProducts: jest.fn(async () => {}),
    lockStores: jest.fn(async () => {}),
    loadStock: jest.fn(async () => ({ basePresentationId: 1, packs: [{ id: 1, baseUnits: 1, quantity: 0 }, { id: 2, baseUnits: 20, quantity: 3 }], reservations: [] })),
    deliverSale: jest.fn(async () => []),
  };
  const stripe: any = {
    checkout: { sessions: { create: jest.fn(), retrieve: jest.fn(), expire: jest.fn(), list: jest.fn() } },
    charges: { retrieve: jest.fn() }, paymentIntents: { retrieve: jest.fn() }, refunds: { list: jest.fn() },
  };
  const notifications: any = { createAndSendToRoles: jest.fn(async () => []), createAndSend: jest.fn(async () => null) };
  const saleEmails: any = { enqueue: jest.fn(async () => {}) };
  const service = new MaterialsSalesService(db, { get: () => 'https://shop.example.test' } as any, inventory, notifications, saleEmails);
  (service as any).stripeClient = stripe;
  const pending = () => {
    const p = { id: 11, saleId: 1, requestKey, requestHash: 'hash', status: 'PENDING', source: 'STRIPE', amount: D(100), refundedAmount: D(0), refundReviews: [], currency: 'usd', paymentMethod: 'CARD', stripeSessionId: 'cs_test', stripePaymentIntentId: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 3600000) };
    payments.push(p); return p;
  };
  const session = (extra = {}) => ({ id: 'cs_test', mode: 'payment', metadata: { materialSaleId: '1', materialPaymentId: '11' }, amount_total: 10000, currency: 'usd', status: 'complete', payment_status: 'paid', payment_intent: 'pi_test', ...extra });
  return { service, db, inventory, stripe, sale, payments, pending, session, notifications, operations, saleEmails };
}

function cartFixture() {
  const f = fixture();
  const p = { id: 1, productId: 1, isBase: true, isActive: true, isSaleEnabled: true, multiplier: 1, name: 'Tube', salePrice: D(1), product: { id: 1, name: 'Caulking', code: 'MAT-1', isActive: true, isSaleEnabled: true, allowBaseUnitOperations: true } };
  f.db.materialPresentation.findMany.mockResolvedValue([p]);
  return { ...f, presentation: p, cart: { requestKey, lines: [{ presentationId: 1, quantity: 2, expectedUnitPriceCents: 100 }], expectedTaxRate: '7', expectedTotalCents: 214 } };
}

describe('Material cart quote', () => {
  const input = { shownTaxRate: '7', lines: [{ presentationId: 1, quantity: 2, shownUnitPrice: 1 }] };
  it('uses current prices, rounds once and performs no stock, reservation or checkout work', async () => {
    const f = cartFixture();
    f.presentation.salePrice = D('4.10');
    f.db.globalParameter.findUnique.mockResolvedValue({ value: D('.075') });
    expect(await f.service.quoteCart(input, customer)).toEqual({
      taxRate: '7.5', subtotalCents: 820, taxAmountCents: 62, totalCents: 882, previousTotal: '2.14', checkoutError: null,
      lines: [{ presentationId: 1, quantity: 2, unitPriceCents: 410, lineTotalCents: 820 }],
    });
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
    expect(f.inventory.loadStock).not.toHaveBeenCalled();
    expect(f.inventory.operation).not.toHaveBeenCalled();
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
  it('compares identical quantities after edits and uses the last price shown on a second increase', async () => {
    const f = cartFixture();
    f.presentation.salePrice = D(6);
    const cart = { ...input, previousTaxRate: '7', lines: [{ presentationId: 1, quantity: 3, shownUnitPrice: 6, previousUnitPrice: 5 }] };
    expect(await f.service.quoteCart(cart, admin)).toMatchObject({ previousTotal: '16.05', totalCents: 1926 });
    f.presentation.salePrice = D(7);
    expect(await f.service.quoteCart(cart, admin)).toMatchObject({ previousTotal: '19.26', totalCents: 2247 });
  });
  it('enforces catalog permissions and eligible package rules', async () => {
    const f = cartFixture();
    await expect(f.service.quoteCart(input, { id: 1, role: { name: 'technician' } })).rejects.toThrow(/authorized/);
    await expect(f.service.quoteCart({ ...input, lines: [...input.lines, ...input.lines] }, admin)).rejects.toThrow(/repeated/);
    f.presentation.product.allowBaseUnitOperations = false;
    await expect(f.service.quoteCart(input, customer)).rejects.toThrow(/complete packages/);
    f.presentation.isSaleEnabled = false;
    await expect(f.service.quoteCart(input, customer)).rejects.toThrow(/available/);
  });
});

function customerOrderFixture() {
  const f = fixture();
  f.sale.createdById = customer.id;
  f.sale.customerUserId = customer.id;
  f.sale.expiresAt = new Date(Date.now() + 30 * 60000);
  return f;
}

describe('Material price review before creating a sale', () => {
  it.each([['client', 120, 17, 257], ['dealer', 80, 11, 171], ['admin', 80, 11, 171], ['operator', 120, 17, 257]] as const)(
    'rejects a %s price change under the product lock, then accepts the revised cart', async (role, price, tax, total) => {
      const f = cartFixture();
      const save = (body: typeof f.cart) => role === 'client' || role === 'dealer'
        ? f.service.createCustomerOrder(body, { ...customer, role: { name: role } })
        : f.service.create({ ...body, storeId: 1, customerName: 'Buyer' }, { ...admin, role: { name: role } });
      f.inventory.lockProducts.mockImplementationOnce(async () => {
        f.db.materialPresentation.findMany.mockResolvedValue([{ ...f.presentation, salePrice: D(price).div(100) }]);
      });
      await expect(save(f.cart)).rejects.toMatchObject({
        status: 409, response: {
          code: 'MATERIAL_PRICES_CHANGED', message: expect.any(String), lines: [{ presentationId: 1, quantity: 2, unitPriceCents: price }],
          taxRate: '7', subtotalCents: 2 * price, taxAmountCents: tax, totalCents: total,
        },
      });
      expect(f.db.materialSale.create).not.toHaveBeenCalled();
      expect(f.db.materialPayment.create).not.toHaveBeenCalled();
      expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
      const result = await save({ ...f.cart, lines: [{ ...f.cart.lines[0], expectedUnitPriceCents: price }], expectedTotalCents: total });
      expect(result.total).toBe(D(total).div(100).toFixed(2));
      expect(f.db.materialSale.create).toHaveBeenCalledTimes(1);
    },
  );

  it('detects offsetting changes by presentation even when the total and tax are unchanged', async () => {
    const f = cartFixture();
    const box = { ...f.presentation, id: 2, isBase: false, multiplier: 20, name: 'Box', salePrice: D(20) };
    f.db.materialPresentation.findMany.mockResolvedValue([box, f.presentation]);
    const lines = [
      { presentationId: 1, quantity: 1, expectedUnitPriceCents: 90 },
      { presentationId: 2, quantity: 1, expectedUnitPriceCents: 2010 },
    ];
    await expect(f.service.createCustomerOrder({ ...f.cart, lines, expectedTotalCents: 2247 }, customer)).rejects.toMatchObject({
      status: 409, response: {
        code: 'MATERIAL_PRICES_CHANGED', totalCents: 2247,
        lines: [{ presentationId: 1, unitPriceCents: 100 }, { presentationId: 2, unitPriceCents: 2000 }],
      },
    });
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
  });

  it('detects a tax rate change even when rounding produces the same total', async () => {
    const f = cartFixture();
    f.db.globalParameter.findUnique.mockResolvedValue({ value: D('.0701') });
    await expect(f.service.createCustomerOrder(f.cart, customer)).rejects.toMatchObject({
      status: 409, response: { code: 'MATERIAL_PRICES_CHANGED', taxRate: '7.01', taxAmountCents: 14, totalCents: 214 },
    });
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
  });

  it('uses half-up rounding of the subtotal and accepts equivalent tax rate strings', async () => {
    const f = cartFixture();
    f.presentation.salePrice = D('4.10');
    f.db.globalParameter.findUnique.mockResolvedValue({ value: D('.075') });
    const body = { requestKey, lines: [{ presentationId: 1, quantity: 2, expectedUnitPriceCents: 410 }], expectedTaxRate: '7.50', expectedTotalCents: 882 };
    await expect(f.service.createCustomerOrder(body, customer)).resolves.toMatchObject({ subtotal: '8.20', taxAmount: '0.62', total: '8.82' });
  });

  it.each([{ expectedTaxRate: undefined }, { expectedTotalCents: undefined }, { lines: [{ presentationId: 1, quantity: 2 }] }])(
    'requires all displayed amounts on fresh orders and drafts (%j)', async missing => {
      const f = cartFixture();
      const body = { ...f.cart, ...missing };
      await expect(f.service.createCustomerOrder(body, customer)).rejects.toThrow('Reload the page');
      await expect(f.service.create({ ...body, storeId: 1, customerName: 'Buyer' }, admin)).rejects.toThrow('Reload the page');
      expect(f.db.materialSale.create).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])('replays a committed pre-upgrade request without new prices (staff=%s)', async staff => {
    const f = cartFixture();
    f.db.materialOperation.update = jest.fn(async ({ where, data }) => Object.assign(f.operations.get(where.requestKey), data));
    const inventory = new MaterialsInventoryService(f.db);
    f.inventory.operation.mockImplementation(inventory.operation.bind(inventory));
    const cart = { requestKey, lines: [{ presentationId: 1, quantity: 2 }] };
    const draft = { ...cart, storeId: 1, customerName: 'Buyer' };
    await inventory.operation(requestKey, staff ? draft : cart, staff ? admin.id : customer.id,
      staff ? 'SALE_CREATE' : 'CUSTOMER_SALE_CREATE', async () => ({ id: 10, total: '1.50' }));
    const replay = staff ? await f.service.create(draft, admin) : await f.service.createCustomerOrder(cart, customer);
    expect(replay).toEqual({ id: 10, total: '1.50', replayed: true });
    expect(f.db.materialPresentation.findMany).not.toHaveBeenCalled();
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
  });

  it('keeps a saved draft price at confirmation and when its public payment link opens', async () => {
    const f = cartFixture();
    f.sale.status = 'DRAFT';
    f.presentation.salePrice = D(50); // Saved sale is still 4 × $25 with no tax.
    await expect(f.service.confirm(1, admin)).resolves.toMatchObject({ status: 'CONFIRMED', total: '100.00', taxRate: '0' });
    f.stripe.checkout.sessions.create.mockResolvedValue(f.session({
      status: 'open', payment_status: 'unpaid', payment_intent: null, url: 'https://checkout.stripe.test/old',
    }));
    await expect(f.service.checkoutForPublic(f.sale.publicToken)).resolves.toMatchObject({ sessionId: 'cs_test' });
    expect(f.stripe.checkout.sessions.create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(10000);
    expect(f.db.globalParameter.findUnique).not.toHaveBeenCalled();
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
  });
});

describe('Material sales with a concurrently deleted presentation', () => {
  it.each([true, false])('rejects restricted single-unit staff, customer and draft sales (isBase=%s)', async isBase => {
    const f = cartFixture();
    f.presentation.product.allowBaseUnitOperations = false;
    f.presentation.isBase = isBase;
    await expect(f.service.create({ ...f.cart, storeId: 1, customerName: 'Buyer' }, admin)).rejects.toThrow('complete packages only');
    await expect(f.service.createCustomerOrder(f.cart, customer)).rejects.toThrow('complete packages only');
    f.sale.status = 'DRAFT';
    await expect(f.service.confirm(1, admin)).rejects.toThrow('complete packages only');
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
    expect(f.db.materialSale.update).not.toHaveBeenCalled();
    expect(f.inventory.loadStock).not.toHaveBeenCalled();
  });

  it('rechecks policy after the product lock when creating a stale staff draft', async () => {
    const f = cartFixture();
    f.inventory.lockProducts.mockImplementation(async () => { f.presentation.product.allowBaseUnitOperations = false; });
    await expect(f.service.create({ ...f.cart, storeId: 1, customerName: 'Buyer' }, admin)).rejects.toThrow('complete packages only');
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
  });

  it('allows a restricted whole-package customer purchase', async () => {
    const f = cartFixture();
    Object.assign(f.presentation, { id: 2, isBase: false, multiplier: 20, name: 'Box' });
    f.presentation.product.allowBaseUnitOperations = false;
    const result = await f.service.createCustomerOrder({ ...f.cart, lines: [{ presentationId: 2, quantity: 1, expectedUnitPriceCents: 100 }], expectedTotalCents: 107 }, customer);
    expect(result.status).toBe('CONFIRMED');
    expect(f.db.materialSale.create.mock.calls[0][0].data.lines.create[0]).toMatchObject({ multiplier: 20, quantity: 1 });
  });

  it('rejects a staff draft when the selected presentation disappears while acquiring the product lock', async () => {
    const f = cartFixture();
    f.inventory.lockProducts.mockImplementation(async () => {
      f.db.materialPresentation.findMany.mockResolvedValue([]);
    });

    await expect(f.service.create({ ...f.cart, storeId: 1, customerName: 'Walk-in Buyer' }, admin))
      .rejects.toMatchObject({ status: 409, message: 'A material presentation is no longer available. Reload the sale before saving.' });
    expect(f.inventory.lockProducts).toHaveBeenCalledWith(f.db, [1]);
    expect(f.db.materialPresentation.findMany).toHaveBeenCalledTimes(2);
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
    expect(f.inventory.loadStock).not.toHaveBeenCalled();
  });

  it('rejects an online checkout when the selected presentation disappears while acquiring the product lock', async () => {
    const f = cartFixture();
    f.inventory.lockProducts.mockImplementation(async () => {
      f.db.materialPresentation.findMany.mockResolvedValue([]);
    });

    await expect(f.service.createCustomerOrder(f.cart, customer))
      .rejects.toMatchObject({ status: 409, message: 'An item in your cart is no longer available.' });
    expect(f.inventory.lockProducts).toHaveBeenCalledWith(f.db, [1]);
    expect(f.db.materialPresentation.findMany).toHaveBeenCalledTimes(2);
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
    expect(f.inventory.loadStock).not.toHaveBeenCalled();
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
});

describe('Direct material sales customer identity', () => {
  it('snapshots a selected account while keeping the staff creator separate', async () => {
    const f = cartFixture();
    const result = await f.service.create({ ...f.cart, storeId: 1, customerUserId: customer.id }, admin);
    expect(result).toMatchObject({ customerUserId: customer.id, customerName: 'Account Buyer', customerEmail: 'account@example.test', customerPhone: '555-0100' });
    expect(f.db.materialSale.create.mock.calls[0][0].data).toMatchObject({ customerUserId: customer.id, createdById: admin.id });
    expect((await f.service.getCustomerOrder(1, customer)).canCancel).toBe(false);
    await expect(f.service.getCustomerOrder(1, admin)).rejects.toThrow('not found');
    await expect(f.service.cancelCustomerOrder(1, customer)).rejects.toThrow('cannot be canceled online');
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
    f.sale.status = 'DRAFT';
    await expect(f.service.getCustomerOrder(1, customer)).rejects.toThrow('not found');
    await expect(f.service.getPublic(f.sale.publicToken)).rejects.toThrow('not found');
  });

  it('keeps a manual customer unregistered even when their email matches an existing account', async () => {
    const f = cartFixture();
    const result = await f.service.create({ ...f.cart, storeId: 1, customerName: ' Walk-in Buyer ', customerEmail: ' ACCOUNT@example.test ', customerPhone: ' 555-0199 ' }, admin);
    expect(result).toMatchObject({ customerUserId: null, customerName: 'Walk-in Buyer', customerEmail: 'account@example.test', customerPhone: '555-0199' });
    expect(f.db.user.findUnique).not.toHaveBeenCalled();
    expect(f.db.user.findMany).not.toHaveBeenCalled();
    await expect(f.service.getCustomerOrder(1, admin)).rejects.toThrow('not found');
    await expect(f.service.getCustomerOrder(1, customer)).rejects.toThrow('not found');
  });

  it('allows a manual sale without optional contact details but requires a name', async () => {
    const f = cartFixture();
    await expect(f.service.create({ ...f.cart, storeId: 1 }, admin)).rejects.toThrow('customer name');
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
    await expect(f.service.create({ ...f.cart, storeId: 1, customerName: 'Walk-in Buyer' }, admin)).resolves.toMatchObject({ customerUserId: null, customerEmail: null, customerPhone: null });
  });

  it.each(['customerName', 'customerEmail', 'customerPhone'])('rejects a selected account mixed with %s', async field => {
    const f = cartFixture();
    await expect(f.service.create({ ...f.cart, storeId: 1, customerUserId: customer.id, [field]: 'spoofed' }, admin)).rejects.toThrow('not both');
    expect(f.db.user.findUnique).not.toHaveBeenCalled();
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
  });

  it.each([null, { isActive: false }, { deletedAt: new Date() }, { role: { name: 'technician' } }])('refuses an unavailable selected account', async patch => {
    const f = cartFixture();
    f.db.user.findUnique.mockResolvedValue(patch === null ? null : { isActive: true, deletedAt: null, role: { name: 'client' }, ...patch });
    await expect(f.service.create({ ...f.cart, storeId: 1, customerUserId: customer.id }, admin)).rejects.toThrow('active customer account');
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
  });

  it('replays the original selected customer snapshot and rejects changing its buyer on retry', async () => {
    const f = cartFixture();
    f.db.materialOperation.update = jest.fn(async ({ where, data }) => Object.assign(f.operations.get(where.requestKey), data));
    const inventory = new MaterialsInventoryService(f.db);
    f.inventory.operation.mockImplementation(inventory.operation.bind(inventory));
    const payload = { ...f.cart, storeId: 1, customerUserId: customer.id };
    const first = await f.service.create(payload, admin);
    f.presentation.salePrice = D(8);
    f.db.user.findUnique.mockResolvedValue({ id: customer.id, username: 'edited', firstName: 'New', lastName: 'Profile', email: 'new@example.test', phone: null, isActive: false, deletedAt: null, role: { name: 'client' } });
    await expect(f.service.create(payload, admin)).resolves.toEqual({ ...first, replayed: true });
    expect(f.db.user.findUnique).toHaveBeenCalledTimes(1);
    await expect(f.service.create({ ...payload, customerUserId: 8 }, admin)).rejects.toThrow('already used');
    await expect(f.service.create({ ...payload, expectedTotalCents: 1712 }, admin)).rejects.toThrow('already used');
    await expect(f.service.create({ ...f.cart, storeId: 1, customerName: 'Manual' }, admin)).rejects.toThrow('already used');
    expect(f.db.materialSale.create).toHaveBeenCalledTimes(1);
  });

  it('limits staff customer searches to active shopping accounts and returns only safe contact fields', async () => {
    const f = fixture();
    await expect(f.service.searchCustomers(customer, { q: 'Buyer' })).rejects.toThrow('warehouse staff');
    expect(await f.service.searchCustomers(admin, { q: ' ' })).toEqual([]);
    expect(await f.service.searchCustomers(admin, { q: 'A' })).toEqual([]);
    expect(f.db.user.findMany).not.toHaveBeenCalled();
    f.db.user.findMany.mockResolvedValue([{ id: 7, username: 'buyer', firstName: 'Account', lastName: 'Buyer', email: 'account@example.test', phone: '555-0100', password: 'not returned' }]);
    expect(await f.service.searchCustomers(admin, { q: ' Account Buyer ' })).toEqual([{ id: 7, name: 'Account Buyer', email: 'account@example.test', phone: '555-0100' }]);
    expect(f.db.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 20, where: expect.objectContaining({ isActive: true, deletedAt: null, role: { name: { in: ['admin', 'operator', 'client', 'dealer'] } }, AND: expect.any(Array) }), select: { id: true, username: true, firstName: true, lastName: true, email: true, phone: true } }));
    expect(f.db.user.findMany.mock.calls[0][0].where.AND).toHaveLength(2);
  });
});

describe('Material purchase notifications and customer order history', () => {
  it('queues all administrator alerts in the full-payment transaction, never for a partial payment', async () => {
    const f = fixture();
    const dto: any = { requestKey, amount: 40, paymentMethod: 'CASH', fundsVerified: true };
    await f.service.recordPayment(1, dto, admin);
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    const final = { ...dto, requestKey: 'final-payment', amount: 60 };
    await f.service.recordPayment(1, final, admin);
    await f.service.recordPayment(1, final, admin);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledWith(['admin'], expect.objectContaining({
      actorId: admin.id, notifyActor: true, dedupeKey: 'material-sale:1:paid',
      actionUrl: '/warehouse/materials/sales/1', message: expect.stringContaining('Material order #MS-TEST from Customer is fully paid (USD 100.00)'),
    }), { db: f.db });
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    expect(f.operations.get('material-sale-paid:1').kind).toBe('MATERIAL_SALE_PAID');
  });

  it('emails an online buyer with an invoice link once and excludes that account from duplicate administrator notices', async () => {
    const f = fixture(); f.pending();
    f.sale.customerUserId = admin.id;
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session());
    const event: any = { type: 'checkout.session.completed', data: { object: f.session() } };
    await f.service.handleVerifiedStripeEvent(event);
    await f.service.handleVerifiedStripeEvent(event);
    expect(f.notifications.createAndSend).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({
      recipientId: admin.id, actorId: admin.id, notifyActor: true, dedupeKey: 'material-sale:1:paid:customer',
      actionUrl: `/public/material-sales/${f.sale.publicToken}`, actionLabel: 'View order and invoice',
      message: expect.stringContaining('Your material order #MS-TEST is paid in full (USD 100.00)'),
    }), f.db);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledWith(['admin'], expect.any(Object), { db: f.db, excludeUserIds: [admin.id] });
  });

  it('notifies the selected buyer of a direct purchase, never the creator as the buyer', async () => {
    const f = fixture(); f.sale.customerUserId = customer.id;
    await f.service.recordPayment(1, { requestKey, amount: 100, paymentMethod: 'CASH', fundsVerified: true }, admin);
    expect(f.notifications.createAndSend).toHaveBeenCalledWith(expect.objectContaining({ recipientId: customer.id, actionLabel: 'View order and invoice' }), f.db);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledWith(['admin'], expect.any(Object), { db: f.db, excludeUserIds: [customer.id] });
    expect(f.saleEmails.enqueue).not.toHaveBeenCalled();
    expect(f.db.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: customer.id } }));
  });

  it('queues a guest invoice email in the same transaction once without matching any account', async () => {
    const f = fixture();
    const dto = { requestKey, amount: 100, paymentMethod: 'CASH' as const, fundsVerified: true as const };
    await f.service.recordPayment(1, dto, admin);
    await f.service.recordPayment(1, dto, admin);
    expect(f.saleEmails.enqueue).toHaveBeenCalledTimes(1);
    expect(f.saleEmails.enqueue).toHaveBeenCalledWith(f.sale, f.db);
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    expect(f.db.user.findUnique).not.toHaveBeenCalled();
  });

  it.each(['no email', 'inactive registered account'])('does not redirect a receipt for %s', async kind => {
    const f = fixture();
    if (kind === 'no email') f.sale.customerEmail = null;
    else { f.sale.customerUserId = customer.id; f.db.user.findUnique.mockResolvedValue({ id: customer.id, isActive: false, deletedAt: null }); }
    await f.service.recordPayment(1, { requestKey, amount: 100, paymentMethod: 'CASH', fundsVerified: true }, admin);
    expect(f.saleEmails.enqueue).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
  });

  it('does not announce another purchase after a refund and re-payment, even when bell notifications were dismissed', async () => {
    const f = fixture();
    await f.service.recordPayment(1, { requestKey, amount: 100, paymentMethod: 'CASH', fundsVerified: true } as any, admin);
    f.payments[0].refundedAmount = D(25); f.sale.paidAmount = D(75);
    await f.service.recordPayment(1, { requestKey: 'repayment', amount: 25, paymentMethod: 'CASH', fundsVerified: true } as any, admin);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(f.db.materialOperation.create).toHaveBeenCalledTimes(1);
  });

  it.each(['open', 'expired'])('does not announce an unpaid %s Stripe attempt', async status => {
    const f = fixture(); f.pending();
    const session = f.session({ status, payment_status: 'unpaid' });
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(session);
    await f.service.handleVerifiedStripeEvent({ type: 'checkout.session.completed', data: { object: session } } as any);
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
  });

  it('does not turn a historical charge/refund update into a new purchase announcement', async () => {
    const f = fixture(); const payment = f.pending(); payment.status = 'PAID'; payment.stripePaymentIntentId = 'pi_test'; f.sale.paidAmount = D(100);
    f.db.materialPayment.findFirst.mockResolvedValue(payment);
    f.stripe.charges.retrieve.mockResolvedValue({ id: 'ch_test', payment_intent: 'pi_test', currency: 'usd', amount: 10000 });
    f.stripe.refunds.list.mockResolvedValue({ data: [], has_more: false });
    await f.service.handleVerifiedStripeEvent({ type: 'charge.updated', data: { object: { object: 'charge', id: 'ch_test' } } } as any);
    expect(f.sale.paidAmount.toFixed(2)).toBe('100.00');
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    expect(f.db.materialOperation.create).not.toHaveBeenCalled();
  });

  it('requires a successful notification transaction before acknowledging a payment', async () => {
    const f = fixture();
    f.notifications.createAndSendToRoles.mockRejectedValue(new Error('outbox unavailable'));
    await expect(f.service.recordPayment(1, { requestKey, amount: 100, paymentMethod: 'CASH', fundsVerified: true } as any, admin)).rejects.toThrow('outbox unavailable');
  });

  it('paginates purchases owned by the authenticated buyer, excluding drafts and private fields', async () => {
    const f = customerOrderFixture();
    f.sale.expiresAt = null; f.sale.paidAmount = D(100);
    f.db.materialSale.count.mockResolvedValue(51);
    const result = await f.service.listCustomerOrders(customer, { page: '2', pageSize: '100' });
    expect(result).toMatchObject({ total: 51, page: 2, pageSize: 50, items: [{ id: 1, canCancel: false }] });
    expect(result.items[0]).not.toHaveProperty('note');
    expect(result.items[0]).not.toHaveProperty('publicToken');
    expect(result.items[0]).toHaveProperty('publicUrl');
    expect(f.db.materialSale.count).toHaveBeenCalledWith({ where: { customerUserId: customer.id, status: { not: 'DRAFT' } } });
    expect(f.db.materialSale.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { customerUserId: customer.id, status: { not: 'DRAFT' } }, take: 50, skip: 50 }));
  });

  it('validates pagination and searches warehouse order references before limiting results', async () => {
    const f = fixture();
    await expect(f.service.listCustomerOrders(customer, { page: '-1' })).rejects.toThrow('valid order page');
    await expect(f.service.listCustomerOrders({ id: 5, role: { name: 'technician' } } as any)).rejects.toThrow('authorized');
    await f.service.list(admin, { q: ' MS-OLD ' });
    expect(f.db.materialSale.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { OR: [{ code: { contains: 'MS-OLD' } }, { customerName: { contains: 'MS-OLD' } }, { customerEmail: { contains: 'MS-OLD' } }] }, take: 200 }));
  });
});

describe('Material sale payment actions', () => {
  const operator = { id: 10, role: { name: 'operator' as const } };
  it.each([['0.30', false], ['0.49', false], ['0.50', true], ['999999.99', true], ['1000000', false]] as const)(
    'shares card limits for %s across public and private views without restricting manual payment', async (balance, allowed) => {
      const f = customerOrderFixture();
      f.sale.total = D(balance).plus(1);
      f.sale.paidAmount = D(1);
      const publicSale = await f.service.getPublic(f.sale.publicToken);
      const owner = await f.service.getCustomerOrder(1, customer);
      for (const view of [publicSale, owner]) {
        expect(view).toMatchObject({ canPayByCard: allowed, paymentStatus: 'PARTIAL' });
        expect(view).not.toHaveProperty('canRecordPayment');
        expect(view).not.toHaveProperty('canDeliver');
        expect(view).not.toHaveProperty('canCancelSale');
      }
      expect(publicSale).not.toHaveProperty('canCancel');
      expect(owner.canCancel).toBe(false);
      expect(await f.service.get(1, admin)).toMatchObject({ canRecordPayment: true, canPayByCard: allowed, canDeliver: false, canCancelSale: false });
      expect(await f.service.get(1, operator)).toMatchObject({ canRecordPayment: false, canPayByCard: allowed });
      if (!allowed) {
        expect(publicSale.checkoutError).toMatch(/between \$0.50/);
        await expect(f.service.checkoutForPublic(f.sale.publicToken)).rejects.toThrow(publicSale.checkoutError!);
      }
      expect(f.db.materialPayment.create).not.toHaveBeenCalled();
      expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    },
  );
  it('checks the current quote without reserving materials or preventing staff from taking a manual payment', async () => {
    const f = cartFixture();
    f.presentation.salePrice = D('0.20');
    const quote = await f.service.quoteCart({ shownTaxRate: '7', lines: [{ presentationId: 1, quantity: 1, shownUnitPrice: 0.2 }] }, customer);
    expect(quote.checkoutError).toContain('between $0.50');
    expect(f.inventory.operation).not.toHaveBeenCalled();
    f.sale.total = D('0.30');
    const result = await f.service.recordPayment(1, { amount: 0.30, paymentMethod: 'CASH', fundsVerified: true, requestKey }, admin);
    expect(result).toMatchObject({ canDeliver: true, canPayByCard: false, canRecordPayment: false, canCancelSale: false });
  });
  it('keeps unpaid expiry, resumable checkout and an unresolved attempt separate', async () => {
    const f = customerOrderFixture();
    f.sale.expiresAt = new Date(0);
    expect(await f.service.get(1, admin)).toMatchObject({ canPayByCard: false, canRecordPayment: false, canCancelSale: true });
    f.sale.paidAmount = D(2);
    const p = f.pending();
    expect(await f.service.get(1, admin)).toMatchObject({ canPayByCard: true, canRecordPayment: false });
    Object.assign(p, { stripeSessionId: null, createdAt: new Date(0) });
    expect(await f.service.get(1, admin)).toMatchObject({ canPayByCard: false, canRecordPayment: false });
    expect(f.stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
  it('preserves the separate staff and customer cancellation rules after a full refund', async () => {
    const f = customerOrderFixture();
    Object.assign(f.pending(), { status: 'REFUNDED', refundedAmount: D(100) });
    expect((await f.service.get(1, operator)).canCancelSale).toBe(true);
    expect((await f.service.getCustomerOrder(1, customer)).canCancel).toBe(false);
    f.sale.status = 'DELIVERED';
    expect(await f.service.get(1, admin)).toMatchObject({ canPayByCard: false, canRecordPayment: false, canCancelSale: false, canDeliver: false });
  });
});

describe('Material refunds after physical delivery', () => {
  const operator = { id: 10, role: { name: 'operator' as const } };
  const received = { requestKey: 'cb887a17-9b76-454c-a98c-8a7e03efedca', amount: 25, paymentMethod: 'CASH', fundsVerified: true } as const;
  const reduce = { decision: 'REDUCE_PRICE', note: 'Agreed price adjustment', expectedAmount: '25.00' } as const;
  const keep = { decision: 'KEEP_PRICE', note: 'Customer will pay in cash', expectedAmount: '25.00' } as const;
  const refund = (id: string, amount: number, status = 'succeeded') => ({
    object: 'refund', id, charge: 'ch_test', amount, currency: 'usd', status, created: 1700000100,
  });

  function delivered() {
    const f = customerOrderFixture();
    const payment = Object.assign(f.pending(), {
      status: 'PAID', paidAt: new Date(1699999900000), stripePaymentIntentId: 'pi_test', stripeChargeId: 'ch_test',
    });
    Object.assign(f.sale, { status: 'DELIVERED', deliveredAt: new Date(1700000000000), paidAmount: D(100), expiresAt: null });
    f.operations.set('material-sale-paid:1', { result: { saleId: 1 } });
    const reviews: any[] = payment.refundReviews;
    f.db.materialRefundReview = {
      create: jest.fn(async ({ data }) => {
        if (data.paymentId !== payment.id || reviews.some(r => r.stripeRefundId === data.stripeRefundId)) throw new Error('Invalid or duplicate refund');
        const row = { id: reviews.length + 1, decision: null, reductionAmount: D(0), reviewedAt: null, reviewedById: null, note: null, ...data };
        reviews.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }) => Object.assign(reviews.find(r => r.id === where.id), data)),
    };
    f.db.materialPayment.findFirst.mockResolvedValue(payment);
    f.stripe.charges.retrieve.mockResolvedValue({ id: 'ch_test', payment_intent: 'pi_test', currency: 'usd', amount: 10000 });
    const snapshot = (...data: ReturnType<typeof refund>[]) => f.stripe.refunds.list.mockResolvedValue({ data, has_more: false });
    const webhook = () => f.service.handleVerifiedStripeEvent({ type: 'charge.refunded', data: { object: { object: 'charge', id: 'ch_test' } } } as any);
    return { ...f, payment, reviews, snapshot, webhook };
  }

  it('holds a partial refund once, keeps review details private and blocks every collection path', async () => {
    const f = delivered();
    f.snapshot(refund('re_partial', 2500), refund('re_pending', 1000, 'pending'), refund('re_failed', 500, 'failed'));
    await f.webhook();
    await f.service.handleVerifiedStripeEvent({ type: 'refund.updated', data: { object: refund('re_partial', 2500) } } as any);
    await f.webhook();
    const sale = await f.service.get(1, admin);
    expect(sale).toMatchObject({
      status: 'DELIVERED', total: '100.00', paidAmount: '75.00', balance: '0.00', paymentStatus: 'REVIEW',
      canRecordPayment: false, canPayByCard: false, canDeliver: false, canCancelSale: false,
      refundSummary: { grossPaidAmount: '100.00', refundedAmount: '25.00', pendingAmount: '25.00', reviewPending: true, canCollect: false },
      refundReviews: [expect.objectContaining({ amount: '25.00', receiptCode: 'MR-11', canReview: true, canReduce: true })],
    });
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles.mock.calls[0][0]).toEqual(['admin']);
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    for (const view of [await f.service.get(1, operator), await f.service.getCustomerOrder(1, customer), await f.service.getPublic(f.sale.publicToken)]) {
      expect(view).toMatchObject({ paymentStatus: 'REVIEW', balance: '0.00', canPayByCard: false });
      expect(view).not.toHaveProperty('refundReviews');
      expect(view).not.toHaveProperty('refundSyncRequired');
      expect(JSON.stringify(view)).not.toContain('re_partial');
    }
    await expect(f.service.getCustomerOrder(1, { ...customer, id: 8 })).rejects.toThrow();
    await expect(f.service.recordPayment(1, received, admin)).rejects.toThrow();
    await expect(f.service.checkoutForAdmin(1, operator)).rejects.toThrow();
    await expect(f.service.checkoutForPublic(f.sale.publicToken)).rejects.toThrow();
    await expect(f.service.reviewRefund(1, f.reviews[0].id, reduce, operator)).rejects.toThrow();
    await expect(f.service.reviewRefund(1, f.reviews[0].id, reduce, customer)).rejects.toThrow();
    await expect(f.service.reviewRefund(1, 999, reduce, admin)).rejects.toThrow();
    expect(f.db.materialRefundReview.update).not.toHaveBeenCalled();
    expect(f.db.materialPayment.create).not.toHaveBeenCalled();
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
  });

  it('reduces the full price once without canceling the delivery or exposing the review note', async () => {
    const f = delivered();
    f.snapshot(refund('re_full', 10000));
    await f.webhook();
    expect(await f.service.get(1, admin)).toMatchObject({ paidAmount: '0.00', balance: '0.00', paymentStatus: 'REVIEW' });
    const full = { ...reduce, expectedAmount: '100.00' };
    await f.service.reviewRefund(1, f.reviews[0].id, full, admin);
    await f.service.reviewRefund(1, f.reviews[0].id, full, admin);
    expect(f.db.materialRefundReview.update).toHaveBeenCalledTimes(1);
    await f.webhook();
    const sale = await f.service.get(1, admin);
    expect(sale).toMatchObject({
      status: 'DELIVERED', total: '100.00', paidAmount: '0.00', balance: '0.00', paymentStatus: 'PAID', canCancelSale: false, canDeliver: false,
      refundSummary: { reductionAmount: '100.00', adjustedTotal: '0.00', reviewPending: false, pendingAmount: '0.00' },
      refundReviews: [expect.objectContaining({ decision: 'REDUCE_PRICE', reviewedById: admin.id, note: reduce.note, canReview: false })],
    });
    await expect(f.service.reviewRefund(1, f.reviews[0].id, { ...keep, expectedAmount: '100.00' }, admin)).rejects.toThrow();
    expect(JSON.stringify(await f.service.getPublic(f.sale.publicToken))).not.toContain(reduce.note);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
  });

  it('rejects a refund attached to another charge before changing the sale', async () => {
    const f = delivered();
    f.snapshot({ ...refund('re_other', 2500), charge: 'ch_other' });
    await expect(f.webhook()).rejects.toThrow();
    expect(f.db.materialRefundReview.create).not.toHaveBeenCalled();
    expect(f.db.materialPayment.update).not.toHaveBeenCalled();
    expect(f.db.materialSale.update).not.toHaveBeenCalled();
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
  });

  it('collects only the retained portion once all decisions are made, without another purchase notification', async () => {
    const f = delivered();
    f.snapshot(refund('re_keep', 2500));
    await f.webhook();
    f.snapshot(refund('re_reduce', 1500), refund('re_keep', 2500));
    await f.webhook();
    f.snapshot(refund('re_keep', 2500));
    await f.webhook();
    expect(f.sale.paidAmount.eq(60)).toBe(true);
    f.snapshot(refund('re_reduce', 1500), refund('re_keep', 2500));
    const id = (key: string) => f.reviews.find(r => r.stripeRefundId === key).id;
    await f.service.reviewRefund(1, id('re_keep'), keep, admin);
    await expect(f.service.recordPayment(1, received, admin)).rejects.toThrow();
    await f.service.reviewRefund(1, id('re_reduce'), { ...reduce, expectedAmount: '15.00' }, admin);
    expect(await f.service.get(1, admin)).toMatchObject({
      paidAmount: '60.00', balance: '25.00', canRecordPayment: true, canPayByCard: true,
      refundSummary: { reductionAmount: '15.00', adjustedTotal: '85.00', reviewPending: false, canCollect: true },
    });
    await expect(f.service.recordPayment(1, { ...received, amount: 25.01 }, admin)).rejects.toThrow();
    await expect(f.service.recordPayment(1, received, operator)).rejects.toThrow();
    await f.service.recordPayment(1, received, admin);
    await f.service.recordPayment(1, received, admin);
    await f.webhook();
    expect(await f.service.get(1, admin)).toMatchObject({ status: 'DELIVERED', paidAmount: '85.00', balance: '0.00', paymentStatus: 'PAID' });
    expect(f.db.materialPayment.create).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(2);
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    expect(f.saleEmails.enqueue).not.toHaveBeenCalled();
  });

  it('honors an approved checkout once even if another refund arrives before payment confirmation', async () => {
    const f = delivered();
    f.snapshot(refund('re_collect', 2500));
    await f.webhook();
    await f.service.reviewRefund(1, f.reviews[0].id, keep, admin);
    const session = f.session({ id: 'cs_collect', metadata: { materialSaleId: '1', materialPaymentId: '12' }, amount_total: 2500,
      status: 'open', payment_status: 'unpaid', payment_intent: null, url: 'https://checkout.stripe.test/collect' });
    f.stripe.checkout.sessions.create.mockResolvedValue(session);
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(session);
    const publicCheckout = await f.service.checkoutForPublic(f.sale.publicToken);
    expect(await f.service.checkoutForAdmin(1, operator)).toEqual(publicCheckout);
    expect(f.stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
    await expect(f.service.cancel(1, operator)).rejects.toThrow('Delivered sales cannot be canceled');
    expect(f.stripe.checkout.sessions.expire).not.toHaveBeenCalled();
    await expect(f.service.recordPayment(1, received, admin)).rejects.toThrow();
    f.snapshot({ ...refund('re_new', 1500), created: 1700000300 }, refund('re_collect', 2500));
    await f.webhook();
    await expect(f.service.checkoutForPublic(f.sale.publicToken)).rejects.toThrow();
    const latest = f.reviews.find(r => r.stripeRefundId === 're_new');
    const adjustment = { ...reduce, expectedAmount: '15.00' };
    await expect(f.service.reviewRefund(1, latest.id, adjustment, admin)).rejects.toThrow('active checkout');
    f.stripe.checkout.sessions.retrieve.mockResolvedValue({ ...session, status: 'complete', payment_status: 'paid', payment_intent: 'pi_collect' });
    const event: any = { type: 'checkout.session.completed', data: { object: session } };
    await f.service.handleVerifiedStripeEvent(event);
    await f.service.handleVerifiedStripeEvent(event);
    expect(await f.service.getPublic(f.sale.publicToken)).toMatchObject({
      paymentStatus: 'REVIEW', paidAmount: '85.00', balance: '0.00', canPayByCard: false, refundSummary: { pendingAmount: '15.00' },
    });
    await f.service.reviewRefund(1, latest.id, adjustment, admin);
    expect(await f.service.getPublic(f.sale.publicToken)).toMatchObject({ paymentStatus: 'PAID', paidAmount: '85.00', balance: '0.00', canPayByCard: false });
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(2);
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
  });

  it('settles a guest replacement without announcing a new purchase even for a legacy receipt', async () => {
    const f = delivered();
    f.sale.customerUserId = null;
    f.operations.clear();
    f.snapshot(refund('re_guest', 2500));
    await f.webhook();
    await f.service.reviewRefund(1, f.reviews[0].id, keep, admin);
    await f.service.recordPayment(1, received, admin);
    expect(await f.service.getPublic(f.sale.publicToken)).toMatchObject({
      status: 'DELIVERED', paymentStatus: 'PAID', balance: '0.00', paidAmount: '100.00',
      refundSummary: { grossPaidAmount: '125.00', refundedAmount: '25.00', reductionAmount: '0.00' },
    });
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSend).not.toHaveBeenCalled();
    expect(f.saleEmails.enqueue).not.toHaveBeenCalled();
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
  });

  it('alerts once for a newer refund when an older repaid receipt is identified last', async () => {
    const f = delivered();
    f.payment.refundedAmount = D(25);
    f.sale.paidAmount = D(88);
    const newer = { id: 21, stripeRefundId: 're_newer', paymentId: 12, refundedAt: new Date(1700000300000),
      amount: D(12), reductionAmount: D(0), decision: null };
    f.payments.push({ id: 12, saleId: 1, status: 'PAID', source: 'STRIPE', amount: D(25), refundedAmount: D(12),
      paymentMethod: 'CARD', paidAt: new Date(1700000200000), refundReviews: [newer] });
    expect(await f.service.get(1, admin)).toMatchObject({ refundSyncRequired: true, canRecordPayment: false });
    f.snapshot(refund('re_first', 2500));
    await f.webhook();
    await f.webhook();
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    expect(f.notifications.createAndSendToRoles.mock.calls[0][1]).toMatchObject({ dedupeKey: 'material-sale:1:refund:21' });
    expect(await f.service.get(1, admin)).toMatchObject({
      refundSyncRequired: false, refundSummary: { pendingAmount: '12.00' },
      refundReviews: expect.arrayContaining([expect.objectContaining({ id: 21, canReview: true, reducibleAmount: '12.00' })]),
    });
  });

  it('holds an unmapped historical refund until sync and limits the reduction to the unpaid difference', async () => {
    const f = delivered();
    f.payment.refundedAmount = D(25);
    f.sale.paidAmount = D(85);
    f.payments.push({ id: 12, saleId: 1, status: 'PAID', source: 'MANUAL', amount: D(10), refundedAmount: D(0),
      paymentMethod: 'CASH', paidAt: new Date(1700000200000), refundReviews: [] });
    expect(await f.service.get(1, admin)).toMatchObject({
      paymentStatus: 'REVIEW', balance: '0.00', refundSyncRequired: true, canRecordPayment: false, canPayByCard: false,
    });
    expect(f.stripe.charges.retrieve).not.toHaveBeenCalled();
    f.snapshot(refund('re_old', 2500));
    const synced = await f.service.syncPaymentsForAdmin(1, admin);
    expect(synced).toMatchObject({
      refundSyncRequired: false, refundReviews: [expect.objectContaining({ amount: '25.00', reducibleAmount: '15.00', canReduce: true })],
    });
    await expect(f.service.reviewRefund(1, f.reviews[0].id, reduce, admin)).rejects.toThrow();
    expect(f.db.materialRefundReview.update).not.toHaveBeenCalled();
    await f.service.reviewRefund(1, f.reviews[0].id, { ...reduce, expectedAmount: '15.00' }, admin);
    expect(await f.service.get(1, admin)).toMatchObject({
      paymentStatus: 'PAID', paidAmount: '85.00', balance: '0.00', refundSummary: { adjustedTotal: '85.00', reductionAmount: '15.00' },
    });
  });

  it('does not reopen an already repaid refund when a later refund arrives', async () => {
    const f = delivered();
    f.payment.refundedAmount = D(25);
    f.payments.push({ id: 12, saleId: 1, status: 'PAID', source: 'MANUAL', amount: D(25), refundedAmount: D(0),
      paymentMethod: 'CASH', paidAt: new Date(1699999970000), refundReviews: [] });
    const prior = { ...refund('re_repaid', 2500), created: 1699999950 };
    f.snapshot(prior);
    await f.webhook();
    expect(await f.service.get(1, admin)).toMatchObject({ paymentStatus: 'PAID', balance: '0.00', canPayByCard: false });
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    f.snapshot({ ...refund('re_later', 1200), created: 1700000300 }, prior);
    await f.webhook();
    expect(await f.service.get(1, admin)).toMatchObject({
      paidAmount: '88.00', refundSummary: { pendingAmount: '12.00', reviewPending: true },
      refundReviews: expect.arrayContaining([
        expect.objectContaining({ amount: '25.00', canReview: false, reducibleAmount: '0.00' }),
        expect.objectContaining({ amount: '12.00', canReview: true, reducibleAmount: '12.00' }),
      ]),
    });
    expect(f.notifications.createAndSendToRoles).toHaveBeenCalledTimes(1);
    const later = f.reviews.find(r => r.stripeRefundId === 're_later');
    await f.service.reviewRefund(1, later.id, { ...reduce, expectedAmount: '12.00' }, admin);
    expect(await f.service.get(1, admin)).toMatchObject({
      paymentStatus: 'PAID', balance: '0.00', refundSummary: { adjustedTotal: '88.00', reviewPending: false, reductionAmount: '12.00' },
    });
  });
});

describe('Customer cancellation of material orders', () => {
  it('exposes a cancel action only for an owned, unpaid catalog reservation', async () => {
    const f = customerOrderFixture();
    const order = await f.service.getCustomerOrder(1, customer);
    expect(order.canCancel).toBe(true);
    expect(order).toMatchObject({ id: 1, publicUrl: `https://shop.example.test/public/material-sales/${f.sale.publicToken}` });
    expect(order).not.toHaveProperty('note');
    expect(order).not.toHaveProperty('publicToken');
    expect(order.lines[0]).not.toHaveProperty('storeId');
    f.sale.expiresAt = null;
    expect((await f.service.getCustomerOrder(1, customer)).canCancel).toBe(false);
    f.sale.paidAmount = D(100);
    expect((await f.service.getCustomerOrder(1, customer)).canCancel).toBe(false);
  });

  it('checks the authenticated owner before any Stripe call or reservation mutation', async () => {
    const f = customerOrderFixture(); f.pending();
    await expect(f.service.getCustomerOrder(1, { ...customer, id: 8 })).rejects.toThrow('not found');
    await expect(f.service.cancelCustomerOrder(1, { ...customer, id: 8 })).rejects.toThrow('not found');
    await expect(f.service.cancelCustomerOrder(1, admin)).rejects.toThrow('not found');
    await expect(f.service.cancelCustomerOrder(1, undefined as any)).rejects.toThrow('authorized account');
    expect(f.stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(f.stripe.checkout.sessions.expire).not.toHaveBeenCalled();
    expect(f.db.materialSale.update).not.toHaveBeenCalled();
  });

  it.each(['staff', 'draft', 'delivered', 'paid', 'refunded'])('does not allow a customer to cancel a %s order', async kind => {
    const f = customerOrderFixture();
    if (kind === 'staff') f.sale.expiresAt = null;
    if (kind === 'draft') f.sale.status = 'DRAFT';
    if (kind === 'delivered') f.sale.status = 'DELIVERED';
    if (kind === 'paid') f.sale.paidAmount = D(1);
    if (kind === 'refunded') { const payment = f.pending(); payment.status = 'PAID'; payment.refundedAmount = D(100); }
    if (kind === 'draft') await expect(f.service.getCustomerOrder(1, customer)).rejects.toThrow('not found');
    else expect((await f.service.getCustomerOrder(1, customer)).canCancel).toBe(false);
    await expect(f.service.cancelCustomerOrder(1, customer)).rejects.toThrow();
    expect(f.stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
    expect(f.db.materialSale.update).not.toHaveBeenCalled();
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
  });

  it('cancels a reservation without a checkout once, without deducting any physical stock', async () => {
    const f = customerOrderFixture();
    const result = await f.service.cancelCustomerOrder(1, customer);
    expect(result).toMatchObject({ status: 'CANCELED', canCancel: false });
    expect(await f.service.cancelCustomerOrder(1, customer)).toEqual(result);
    expect(f.inventory.lockProducts).toHaveBeenCalledWith(f.db, [1]);
    expect(f.db.materialSale.update).toHaveBeenCalledTimes(1);
    expect(f.db.eventLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ userId: customer.id }) }));
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    await expect(f.service.checkoutForPublic(f.sale.publicToken)).rejects.toThrow('not available for payment');
  });

  it('expires an open Stripe session before canceling and releases reservations idempotently', async () => {
    const f = customerOrderFixture(); f.pending();
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session({ status: 'open', payment_status: 'unpaid' }));
    f.stripe.checkout.sessions.expire.mockImplementation(async () => {
      expect(f.sale.status).toBe('CONFIRMED');
      expect(f.inventory.lockProducts).not.toHaveBeenCalled();
      return f.session({ status: 'expired', payment_status: 'unpaid' });
    });
    expect((await f.service.cancelCustomerOrder(1, customer)).status).toBe('CANCELED');
    expect((await f.service.cancelCustomerOrder(1, customer)).status).toBe('CANCELED');
    expect(f.payments[0].status).toBe('EXPIRED');
    expect(f.stripe.checkout.sessions.expire).toHaveBeenCalledTimes(1);
    expect(f.db.materialSale.update).toHaveBeenCalledTimes(1);
  });

  it('recovers an unlinked pending attempt with the same key and expires it before releasing stock', async () => {
    const f = customerOrderFixture(); const pending = f.pending(); pending.stripeSessionId = null;
    f.stripe.checkout.sessions.create.mockResolvedValue(f.session({ status: 'open', payment_status: 'unpaid', payment_intent: null, url: 'https://checkout.stripe.test/session' }));
    f.stripe.checkout.sessions.expire.mockResolvedValue(f.session({ status: 'expired', payment_status: 'unpaid', payment_intent: null }));
    expect((await f.service.cancelCustomerOrder(1, customer)).status).toBe('CANCELED');
    expect(f.stripe.checkout.sessions.create).toHaveBeenCalledWith(expect.anything(), { idempotencyKey: `materials:${requestKey}` });
    expect(f.db.materialPayment.create).not.toHaveBeenCalled();
    expect(f.stripe.checkout.sessions.expire).toHaveBeenCalledWith('cs_test');
  });

  it.each(['unknown', 'processing', 'unlinked'])('retains a reservation for an %s Stripe result', async kind => {
    const f = customerOrderFixture(); const pending = f.pending();
    if (kind === 'processing') f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session({ status: 'complete', payment_status: 'unpaid' }));
    else if (kind === 'unlinked') {
      pending.stripeSessionId = null;
      f.stripe.checkout.sessions.create.mockRejectedValue(new Error('network timeout'));
    } else f.stripe.checkout.sessions.retrieve.mockRejectedValue(new Error('provider unavailable'));
    await expect(f.service.cancelCustomerOrder(1, customer)).rejects.toThrow();
    expect(f.sale.status).toBe('CONFIRMED');
    expect(pending.status).toBe('PENDING');
    expect(f.db.materialSale.update).not.toHaveBeenCalled();
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
  });

  it('keeps an order reserved when Stripe payment succeeds during cancellation', async () => {
    const f = customerOrderFixture(); f.pending();
    f.stripe.checkout.sessions.retrieve.mockResolvedValueOnce(f.session({ status: 'open', payment_status: 'unpaid' })).mockResolvedValueOnce(f.session());
    f.stripe.checkout.sessions.expire.mockRejectedValue(new Error('Session already completed'));
    await expect(f.service.cancelCustomerOrder(1, customer)).rejects.toThrow('received a payment');
    expect(f.sale.status).toBe('CONFIRMED');
    expect(f.sale.paidAmount.toFixed(2)).toBe('100.00');
    expect(f.sale.expiresAt).toBeNull();
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
  });

  it('does not release inventory when another checkout starts after the provider snapshot', async () => {
    const f = customerOrderFixture(); const first = f.pending();
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session({ status: 'open', payment_status: 'unpaid' }));
    f.stripe.checkout.sessions.expire.mockImplementation(async () => {
      // Interleave a competing checkout after this attempt expires and before final cancellation.
      first.status = 'EXPIRED';
      f.stripe.checkout.sessions.create.mockResolvedValue(f.session({ id: 'cs_new', metadata: { materialSaleId: '1', materialPaymentId: '12' }, status: 'open', payment_status: 'unpaid', payment_intent: null, url: 'https://checkout.stripe.test/new' }));
      await f.service.checkoutForPublic(f.sale.publicToken);
      return f.session({ status: 'expired', payment_status: 'unpaid' });
    });
    await expect(f.service.cancelCustomerOrder(1, customer)).rejects.toThrow('still processing');
    expect(f.sale.status).toBe('CONFIRMED');
    expect(f.payments.map(payment => payment.status)).toEqual(['EXPIRED', 'PENDING']);
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
    expect(f.db.materialSale.update).not.toHaveBeenCalled();
  });
});

describe('Material sales and verified payments', () => {
  it('restricts sales operations to warehouse staff', async () => {
    const f = fixture();
    await expect(f.service.list({ id: 2, role: { name: 'client' } })).rejects.toThrow('Only warehouse staff');
    expect(f.db.materialSale.findMany).not.toHaveBeenCalled();
  });

  it('keeps staff metadata and internal locations out of public payment pages', async () => {
    const f = fixture();
    const result = await f.service.getPublic(f.sale.publicToken);
    expect(result).not.toHaveProperty('note');
    expect(result).not.toHaveProperty('publicToken');
    expect(result).not.toHaveProperty('store');
    expect(result.lines[0]).not.toHaveProperty('storeId');
    expect(result.total).toBe('100.00');
    await expect(f.service.getPublic('guess')).rejects.toThrow('not found');
  });

  it('reserves loose units contained in closed boxes without changing physical stock', async () => {
    const f = fixture(); f.sale.status = 'DRAFT';
    f.db.materialPresentation.findMany.mockResolvedValue([{ id: 1, multiplier: 1, isActive: true, isSaleEnabled: true, product: { isActive: true, isSaleEnabled: true } }]);
    const result = await f.service.confirm(1, admin);
    expect(result.status).toBe('CONFIRMED');
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
    expect(f.inventory.loadStock).toHaveBeenCalledWith(f.db, 1, 1, 1);
    expect(f.db.$transaction.mock.calls[0][1].isolationLevel).toBe('ReadCommitted');
  });

  it('rejects confirmation when other reservations leave insufficient units', async () => {
    const f = fixture(); f.sale.status = 'DRAFT';
    f.db.materialPresentation.findMany.mockResolvedValue([{ id: 1, multiplier: 1, isActive: true, isSaleEnabled: true, product: { isActive: true, isSaleEnabled: true } }]);
    f.inventory.loadStock.mockResolvedValue({ basePresentationId: 1, packs: [{ id: 1, baseUnits: 1, quantity: 0 }, { id: 2, baseUnits: 20, quantity: 3 }], reservations: [{ presentationId: 1, quantity: 58 }] });
    await expect(f.service.confirm(1, admin)).rejects.toThrow('Insufficient');
    expect(f.db.materialSale.update).not.toHaveBeenCalled();
  });

  it.each([1, 100])('rejects a first manual payment of $%i on an expired reservation even if backdated', async amount => {
    const f = customerOrderFixture();
    const expiresAt = new Date(Date.now() - 1000);
    f.sale.expiresAt = expiresAt;
    const sale = await f.service.get(1, admin);
    expect(sale).toMatchObject({ canRecordPayment: false, canPayByCard: false, canCancelSale: true });
    expect(sale.checkoutError).toMatch(/reservation has expired/);
    await expect(f.service.recordPayment(1, {
      requestKey, amount, paymentMethod: 'CASH', fundsVerified: true, paidAt: new Date(expiresAt.getTime() - 60000).toISOString(),
    }, admin)).rejects.toMatchObject({
      status: 409, response: { code: 'MATERIAL_RESERVATION_EXPIRED', message: sale.checkoutError },
    });
    expect(f.db.materialPayment.create).not.toHaveBeenCalled();
    expect(f.db.materialSale.update).not.toHaveBeenCalled();
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
    expect(f.db.eventLog.create).not.toHaveBeenCalled();
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    expect(f.saleEmails.enqueue).not.toHaveBeenCalled();
    expect(f.sale).toMatchObject({ status: 'CONFIRMED', expiresAt });
    await f.service.expireUnpaidOnlineOrders();
    expect(f.sale.status).toBe('CANCELED');
  });

  it('checks the deadline after waiting for the sale lock, even if the form was opened in time', async () => {
    const f = customerOrderFixture();
    const deadline = f.sale.expiresAt.getTime();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(deadline - 1);
    try {
      expect(await f.service.get(1, admin)).toMatchObject({ canRecordPayment: true, canPayByCard: true });
      f.db.$queryRaw.mockImplementationOnce(async () => { clock.mockReturnValue(deadline); return [{ id: 1 }]; });
      await expect(f.service.recordPayment(1, { requestKey, amount: 100, paymentMethod: 'ZELLE', fundsVerified: true }, admin))
        .rejects.toMatchObject({ status: 409, response: { code: 'MATERIAL_RESERVATION_EXPIRED' } });
      expect(await f.service.get(1, admin)).toMatchObject({ canRecordPayment: false, canPayByCard: false });
      expect(f.db.materialPayment.create).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });

  it('keeps a timely partial payment, its retry and the remaining manual balance valid past the original deadline', async () => {
    const f = customerOrderFixture();
    const deadline = f.sale.expiresAt.getTime();
    const dto = { requestKey, amount: 40, paymentMethod: 'CASH', fundsVerified: true } as const;
    expect(await f.service.recordPayment(1, dto, admin)).toMatchObject({ balance: '60.00', expiresAt: null });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(deadline + 1);
    try {
      expect(await f.service.recordPayment(1, dto, admin)).toMatchObject({ balance: '60.00', canRecordPayment: true });
      const final = await f.service.recordPayment(1, { ...dto, requestKey: 'cb887a17-9b76-454c-a98c-8a7e03efedca', amount: 60 }, admin);
      expect(final).toMatchObject({ paidAmount: '100.00', balance: '0.00', canDeliver: true });
      expect(f.db.materialPayment.create).toHaveBeenCalledTimes(2);
    } finally { clock.mockRestore(); }
  });

  it('keeps an earlier refunded payment distinct from a reservation that never received money', async () => {
    const f = customerOrderFixture();
    Object.assign(f.pending(), { status: 'PAID', paidAt: new Date(), refundedAmount: D(100) });
    f.sale.expiresAt = new Date(Date.now() - 1000);
    expect(await f.service.get(1, admin)).toMatchObject({ canRecordPayment: true });
    expect(await f.service.recordPayment(1, { requestKey: 'cb887a17-9b76-454c-a98c-8a7e03efedca', amount: 100, paymentMethod: 'CASH', fundsVerified: true }, admin))
      .toMatchObject({ balance: '0.00', paidAmount: '100.00' });
  });

  it('accepts a partial manual receipt idempotently and rejects changed retries', async () => {
    const f = fixture();
    const dto: any = { requestKey, amount: 40, paymentMethod: 'CASH', fundsVerified: true };
    expect((await f.service.recordPayment(1, dto, admin)).balance).toBe('60.00');
    expect((await f.service.recordPayment(1, dto, admin)).balance).toBe('60.00');
    expect(f.db.materialPayment.create).toHaveBeenCalledTimes(1);
    await expect(f.service.recordPayment(1, { ...dto, amount: 30 }, admin)).rejects.toThrow('different information');
  });

  it('does not accept overpayments, unverified funds, or manual card confirmations', async () => {
    const f = fixture();
    const dto: any = { requestKey, amount: 101, paymentMethod: 'CASH', fundsVerified: true };
    await expect(f.service.recordPayment(1, dto, admin)).rejects.toThrow('exceeds');
    await expect(f.service.recordPayment(1, { ...dto, amount: 20, fundsVerified: false }, admin)).rejects.toThrow('Verify');
    await expect(f.service.recordPayment(1, { ...dto, amount: 20, paymentMethod: 'CARD' }, admin)).rejects.toThrow('Stripe');
    expect(f.db.materialPayment.create).not.toHaveBeenCalled();
  });

  it('blocks competing manual receipt while a Stripe attempt may still collect money', async () => {
    const f = fixture(); f.pending();
    await expect(f.service.recordPayment(1, { requestKey: 'cb887a17-9b76-454c-a98c-8a7e03efedca', amount: 20, paymentMethod: 'CASH', fundsVerified: true }, admin)).rejects.toThrow('active Stripe');
  });

  it('confirms Stripe payments once and ignores duplicate or reordered failed events', async () => {
    const f = fixture(); f.pending(); f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session());
    const event: any = { type: 'checkout.session.completed', data: { object: f.session() } };
    await f.service.handleVerifiedStripeEvent(event);
    await f.service.handleVerifiedStripeEvent(event);
    await f.service.handleVerifiedStripeEvent({ ...event, type: 'checkout.session.async_payment_failed' });
    expect(f.sale.paidAmount.toFixed(2)).toBe('100.00');
    expect(f.payments[0].status).toBe('PAID');
    expect(f.db.materialPayment.update).toHaveBeenCalledTimes(1);
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
  });

  it.each([{ amount_total: 9900 }, { currency: 'eur' }, { metadata: { materialSaleId: '1', materialPaymentId: '12' } }])('rejects mismatched provider payment %#', async extra => {
    const f = fixture(); f.pending(); f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session(extra));
    await expect(f.service.handleVerifiedStripeEvent({ type: 'checkout.session.completed', data: { object: f.session() } } as any)).rejects.toThrow();
    expect(f.sale.paidAmount.eq(0)).toBe(true);
    expect(f.db.materialPayment.update).not.toHaveBeenCalled();
  });

  it('leaves preexisting estimate checkout events for PaymentsService', async () => {
    const f = fixture();
    expect(await f.service.handleVerifiedStripeEvent({ type: 'checkout.session.completed', data: { object: { metadata: { estimateId: '123' } } } } as any)).toBe(false);
    expect(f.stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
  });

  it('reuses a durable checkout request after an unknown Stripe API response', async () => {
    const f = fixture();
    f.stripe.checkout.sessions.create.mockRejectedValueOnce(new Error('network timeout')).mockResolvedValueOnce(f.session({ status: 'open', payment_status: 'unpaid', payment_intent: null, url: 'https://checkout.stripe.test/session' }));
    await expect(f.service.checkoutForAdmin(1, admin)).rejects.toThrow('network timeout');
    expect(f.payments).toHaveLength(1);
    expect(f.payments[0].status).toBe('PENDING');
    await f.service.checkoutForAdmin(1, admin);
    expect(f.payments).toHaveLength(1);
    expect(f.stripe.checkout.sessions.create.mock.calls[0][1]).toEqual(f.stripe.checkout.sessions.create.mock.calls[1][1]);
  });

  it('preserves the confirmed intent when the webhook wins the checkout creation response race', async () => {
    const f = fixture();
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session());
    f.stripe.checkout.sessions.create.mockImplementation(async () => {
      await f.service.handleVerifiedStripeEvent({ type: 'checkout.session.completed', data: { object: f.session() } } as any);
      return f.session({ status: 'open', payment_status: 'unpaid', payment_intent: null, url: 'https://checkout.stripe.test/session' });
    });
    await f.service.checkoutForAdmin(1, admin);
    expect(f.payments[0].status).toBe('PAID');
    expect(f.payments[0].stripePaymentIntentId).toBe('pi_test');
    expect(f.payments[0].checkoutUrl).toBeNull();
  });

  it('recovers an old unknown Stripe response by paginated metadata lookup without creating another session', async () => {
    const f = fixture(); const payment = f.pending(); payment.stripeSessionId = null; payment.createdAt = new Date(Date.now() - 24 * 3600000);
    f.stripe.checkout.sessions.list.mockResolvedValueOnce({ data: [{ id: 'cs_unrelated', metadata: { estimateId: '123' } }], has_more: true }).mockResolvedValueOnce({ data: [f.session()], has_more: false });
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session());
    const result = await f.service.syncPaymentsForAdmin(1, admin);
    expect(result.paymentStatus).toBe('PAID');
    expect(payment.stripeSessionId).toBe('cs_test');
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    const calls = f.stripe.checkout.sessions.list.mock.calls;
    expect(calls[1][0].starting_after).toBe('cs_unrelated');
    expect(calls[0][0].created.gte).toBe(Math.floor(payment.createdAt.getTime() / 1000) - 300);
    expect(calls[0][0].created.lte - calls[0][0].created.gte).toBeLessThanOrEqual(23 * 3600 + 601);
  });

  it('closes an old orphan only after a complete empty search and allows a separate new checkout', async () => {
    const f = fixture(); const payment = f.pending(); payment.stripeSessionId = null; payment.createdAt = new Date(Date.now() - 24 * 3600000);
    f.stripe.checkout.sessions.list.mockResolvedValue({ data: [], has_more: false });
    await f.service.syncPaymentsForAdmin(1, admin);
    expect(payment.status).toBe('FAILED');
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    f.stripe.checkout.sessions.create.mockResolvedValue(f.session({ id: 'cs_new', metadata: { materialSaleId: '1', materialPaymentId: '12' }, status: 'open', payment_status: 'unpaid', payment_intent: null, url: 'https://checkout.stripe.test/new' }));
    await f.service.checkoutForAdmin(1, admin);
    expect(f.payments).toHaveLength(2);
    expect(f.payments[1].requestKey).not.toBe(payment.requestKey);
    expect(f.stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it('keeps an orphan payment and reservation blocked when Stripe lookup fails', async () => {
    const f = fixture(); const payment = f.pending(); payment.stripeSessionId = null; payment.createdAt = new Date(Date.now() - 24 * 3600000);
    f.stripe.checkout.sessions.list.mockRejectedValue(new Error('provider unavailable'));
    await expect(f.service.syncPaymentsForAdmin(1, admin)).rejects.toThrow('provider unavailable');
    expect(payment.status).toBe('PENDING');
    expect(f.sale.status).toBe('CONFIRMED');
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it.each(['multiple', 'incomplete', 'mismatch'])('does not clear an orphan for an ambiguous %s lookup', async mode => {
    const f = fixture(); const payment = f.pending(); payment.stripeSessionId = null; payment.createdAt = new Date(Date.now() - 24 * 3600000);
    f.stripe.checkout.sessions.list.mockResolvedValue(mode === 'multiple' ? { data: [f.session(), f.session({ id: 'cs_other' })], has_more: false } : mode === 'incomplete' ? { data: [], has_more: true } : { data: [f.session()], has_more: false });
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session({ amount_total: 9999 }));
    await expect(f.service.syncPaymentsForAdmin(1, admin)).rejects.toThrow();
    expect(payment.status).toBe('PENDING');
    expect(payment.stripeSessionId).toBeNull();
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('does not allow operators to run payment recovery', async () => {
    const f = fixture();
    await expect(f.service.syncPaymentsForAdmin(1, { id: 3, role: { name: 'operator' } })).rejects.toThrow('Only administrators');
    expect(f.stripe.checkout.sessions.list).not.toHaveBeenCalled();
  });

  it('expires a checkout with Stripe before releasing its stock reservations', async () => {
    const f = fixture(); f.pending();
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session({ status: 'open', payment_status: 'unpaid' }));
    f.stripe.checkout.sessions.expire.mockResolvedValue(f.session({ status: 'expired', payment_status: 'unpaid' }));
    const result = await f.service.cancel(1, admin);
    expect(result.status).toBe('CANCELED');
    expect(f.payments[0].status).toBe('EXPIRED');
    expect(f.stripe.checkout.sessions.expire).toHaveBeenCalledWith('cs_test');
  });

  it('keeps the reservation when payment wins the cancellation race', async () => {
    const f = fixture(); f.pending();
    f.stripe.checkout.sessions.retrieve.mockResolvedValue(f.session());
    await expect(f.service.cancel(1, admin)).rejects.toThrow('Refund');
    expect(f.sale.status).toBe('CONFIRMED');
    expect(f.sale.paidAmount.toFixed(2)).toBe('100.00');
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
  });

  it('requires full payment and deducts stock only once on delivery', async () => {
    const f = fixture();
    await expect(f.service.deliver(1, requestKey, admin)).rejects.toThrow('Full payment');
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
    f.sale.paidAmount = D(100);
    await f.service.deliver(1, requestKey, admin);
    await f.service.deliver(1, requestKey, admin);
    expect(f.inventory.deliverSale).toHaveBeenCalledTimes(1);
    expect(f.sale.status).toBe('DELIVERED');
  });

  it('records dashboard refunds without restoring physical stock or double counting', async () => {
    const f = fixture(); const payment = f.pending(); payment.status = 'PAID'; payment.stripePaymentIntentId = 'pi_test'; f.sale.paidAmount = D(100);
    f.db.materialPayment.findFirst.mockResolvedValue(payment);
    f.stripe.charges.retrieve.mockResolvedValue({ id: 'ch_test', payment_intent: 'pi_test', currency: 'usd', amount: 10000, amount_refunded: 2500 });
    f.stripe.refunds.list.mockResolvedValue({ data: [{ id: 're_test', amount: 2500, currency: 'usd', status: 'succeeded', created: 1700000100 }, { id: 're_failed', amount: 1000, currency: 'usd', status: 'failed' }, { id: 're_pending', amount: 1000, currency: 'usd', status: 'pending' }], has_more: false });
    const event: any = { type: 'charge.refunded', data: { object: { object: 'charge', id: 'ch_test' } } };
    await f.service.handleVerifiedStripeEvent(event);
    await f.service.handleVerifiedStripeEvent(event);
    expect(f.sale.paidAmount.toFixed(2)).toBe('75.00');
    expect(await f.service.get(1, admin)).toMatchObject({
      status: 'CONFIRMED', paymentStatus: 'PARTIAL', balance: '25.00', canPayByCard: true, canRecordPayment: true, canDeliver: false,
    });
    expect(f.notifications.createAndSendToRoles).not.toHaveBeenCalled();
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
  });

  it('uses global tax and price snapshots for an online cart allocated across Stores', async () => {
    const f = fixture();
    const p = { id: 1, productId: 1, isBase: true, isActive: true, isSaleEnabled: true, multiplier: 1, name: 'Tube', salePrice: D(1), product: { id: 1, name: 'Caulking', code: 'MAT-1', isActive: true, isSaleEnabled: true } };
    f.db.materialPresentation.findMany.mockResolvedValue([p]);
    f.db.warehouseStore.findMany.mockResolvedValue([{ id: 1, isActive: true }, { id: 2, isActive: true }]);
    f.inventory.loadStock.mockImplementation(async (_tx, _product, storeId) => ({ basePresentationId: 1, packs: [{ id: 1, baseUnits: 1, quantity: storeId === 1 ? 2 : 3 }], reservations: [] }));
    const cart = { requestKey, lines: [{ presentationId: 1, quantity: 5, expectedUnitPriceCents: 100 }], expectedTaxRate: '7', expectedTotalCents: 535 };
    await expect(f.service.createCustomerOrder({ ...cart, expectedTotalCents: 500 }, customer)).rejects.toMatchObject({
      status: 409, response: { code: 'MATERIAL_PRICES_CHANGED', lines: [{ presentationId: 1, unitPriceCents: 100 }], totalCents: 535 },
    });
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
    const result = await f.service.createCustomerOrder(cart, customer);
    expect(result.total).toBe('5.35');
    expect(result.taxRate).toBe('7');
    expect(result.lines.map(l => l.quantity)).toEqual([2, 3]);
    expect(result.lines.every(l => !('storeId' in l))).toBe(true);
    expect(result.status).toBe('CONFIRMED');
    expect(f.inventory.deliverSale).not.toHaveBeenCalled();
    expect(f.db.materialSale.create.mock.calls[0][0].data.requireFullPayment).toBe(true);
  });

  it('does not release a paid account order during expiration cleanup', async () => {
    const f = fixture(); f.sale.expiresAt = new Date(0); f.sale.paidAmount = D(1);
    f.db.materialSale.findMany.mockResolvedValue([{ id: 1 }]);
    await f.service.expireUnpaidOnlineOrders();
    expect(f.sale.status).toBe('CONFIRMED');
    expect(f.db.materialSale.update).not.toHaveBeenCalled();
  });

  it.each([undefined, { id: 4, role: { name: 'technician' } }])('blocks unauthenticated or technician shopping before accessing inventory', async actor => {
    const f = cartFixture();
    await expect(f.service.customerCatalog(actor as any)).rejects.toThrow('authorized account');
    await expect(f.service.createCustomerOrder(f.cart, actor as any)).rejects.toThrow('authorized account');
    expect(f.db.$transaction).not.toHaveBeenCalled();
    expect(f.inventory.operation).not.toHaveBeenCalled();
  });

  it.each(['admin', 'operator'] as const)('blocks implicit %s checkout before looking up accounts or mutating stock', async role => {
    const f = cartFixture();
    await expect(f.service.createCustomerOrder(f.cart, { id: 9, role: { name: role } })).rejects.toThrow('select a customer');
    expect(f.db.user.findUnique).not.toHaveBeenCalled();
    expect(f.inventory.operation).not.toHaveBeenCalled();
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it.each(['client', 'dealer'] as const)('creates a %s account order using that buyer identity', async role => {
    const f = cartFixture();
    f.db.user.findUnique.mockResolvedValue({ id: customer.id, username: 'buyer', firstName: 'Account', lastName: 'Buyer', email: 'ACCOUNT@example.test', phone: null, isActive: true, deletedAt: null, role: { name: role } });
    await expect(f.service.createCustomerOrder(f.cart, { ...customer, role: { name: role } })).resolves.toMatchObject({ status: 'CONFIRMED', total: '2.14' });
    expect(f.db.materialSale.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ customerUserId: customer.id, createdById: customer.id }) }));
  });

  it('snapshots persisted account data and ignores spoofed names, contact details and account IDs', async () => {
    const f = cartFixture();
    const result = await f.service.createCustomerOrder({ ...f.cart, customerName: 'Spoof', customerEmail: 'spoof@example.test', customerPhone: 'wrong', createdById: 99, userId: 99 } as any, { ...customer, firstName: 'Stale', email: 'stale@example.test' });
    expect(result).toMatchObject({ customerName: 'Account Buyer', customerEmail: 'account@example.test', customerPhone: '555-0100' });
    expect(f.db.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: customer.id } }));
    expect(f.db.materialSale.create.mock.calls[0][0].data.createdById).toBe(customer.id);
    expect(f.db.materialSale.create.mock.calls[0][0].data.customerUserId).toBe(customer.id);
    expect(f.inventory.operation).toHaveBeenCalledWith(requestKey, f.cart, customer.id, 'CUSTOMER_SALE_CREATE', expect.any(Function));
    expect(f.db.materialSale.count).toHaveBeenCalledWith({ where: { customerUserId: customer.id, expiresAt: { not: null }, status: 'CONFIRMED', paidAmount: 0 } });
  });

  it('uses the account username when names are blank and permits accounts without email or phone', async () => {
    const f = cartFixture();
    f.db.user.findUnique.mockResolvedValue({ id: customer.id, username: 'buyer', firstName: ' ', lastName: '', email: null, phone: null, isActive: true, deletedAt: null, role: { name: 'client' } });
    await expect(f.service.createCustomerOrder(f.cart, customer)).resolves.toMatchObject({ customerName: 'buyer', customerEmail: null, customerPhone: null });
  });

  it('fits valid maximum-length account names into the sale snapshot', async () => {
    const f = cartFixture();
    f.db.user.findUnique.mockResolvedValue({ id: customer.id, username: 'buyer', firstName: 'A'.repeat(100), lastName: 'B'.repeat(100), email: null, phone: null, isActive: true, deletedAt: null, role: { name: 'client' } });
    const result = await f.service.createCustomerOrder(f.cart, customer);
    expect(result.customerName).toBe(`${'A'.repeat(100)} ${'B'.repeat(99)}`);
    expect(result.customerName).toHaveLength(200);
  });

  it.each([null, { isActive: false }, { deletedAt: new Date() }, { role: { name: 'technician' } }, { role: { name: 'admin' } }, { role: { name: 'operator' } }])('rejects unavailable or unauthorized persisted accounts', async patch => {
    const f = cartFixture();
    f.db.user.findUnique.mockResolvedValue(patch === null ? null : { isActive: true, deletedAt: null, role: { name: 'client' }, ...patch });
    await expect(f.service.createCustomerOrder(f.cart, customer)).rejects.toThrow('cannot place');
    expect(f.inventory.operation).not.toHaveBeenCalled();
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
    expect(f.db.materialOperation.create).not.toHaveBeenCalled();
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
  });

  it('enforces the pending-order limit for the account rather than a supplied email', async () => {
    const f = cartFixture(); f.db.materialSale.count.mockResolvedValue(5);
    await expect(f.service.createCustomerOrder(f.cart, customer)).rejects.toThrow('pending material orders');
    expect(f.db.materialSale.create).not.toHaveBeenCalled();
  });

  it('replays the original account order after profile edits and refuses the same key for another account', async () => {
    const f = cartFixture();
    const operations = new Map<string, any>();
    f.db.materialOperation = {
      findUnique: jest.fn(async ({ where }) => operations.get(where.requestKey)),
      create: jest.fn(async ({ data }) => { operations.set(data.requestKey, data); return data; }),
      update: jest.fn(async ({ where, data }) => Object.assign(operations.get(where.requestKey), data)),
    };
    const inventory = new MaterialsInventoryService(f.db);
    f.inventory.operation.mockImplementation(inventory.operation.bind(inventory));
    const first = await f.service.createCustomerOrder(f.cart, customer);
    f.presentation.salePrice = D(8);
    f.db.globalParameter.findUnique.mockResolvedValue({ value: D('.08') });
    f.db.user.findUnique.mockResolvedValue({ id: customer.id, username: 'edited', firstName: 'New', lastName: 'Profile', email: 'edited@example.test', phone: null, isActive: true, deletedAt: null, role: { name: 'client' } });
    const second = await f.service.createCustomerOrder(f.cart, customer);
    expect(second).toEqual({ ...first, replayed: true });
    expect(second.customerName).toBe('Account Buyer');
    expect(f.db.user.findUnique).toHaveBeenCalledTimes(2);
    expect(f.db.materialSale.create).toHaveBeenCalledTimes(1);
    expect(operations.get(requestKey).actorId).toBe(customer.id);
    await expect(f.service.createCustomerOrder(f.cart, { ...customer, id: 8 })).rejects.toThrow('already used');
    for (const changes of [{ expectedTaxRate: '8' }, { expectedTotalCents: 1728 }, { lines: [{ ...f.cart.lines[0], expectedUnitPriceCents: 800 }] }]) {
      await expect(f.service.createCustomerOrder({ ...f.cart, ...changes }, customer)).rejects.toThrow('already used');
    }
    expect(f.db.materialSale.create).toHaveBeenCalledTimes(1);
  });

  it('rechecks the persisted buyer role before replaying an existing customer checkout', async () => {
    const f = cartFixture();
    f.db.materialOperation.update = jest.fn(async ({ where, data }) => Object.assign(f.operations.get(where.requestKey), data));
    const inventory = new MaterialsInventoryService(f.db);
    f.inventory.operation.mockImplementation(inventory.operation.bind(inventory));
    await f.service.createCustomerOrder(f.cart, customer);
    f.db.user.findUnique.mockResolvedValue({ id: customer.id, isActive: true, deletedAt: null, role: { name: 'admin' } });
    await expect(f.service.createCustomerOrder(f.cart, customer)).rejects.toThrow('cannot place');
    expect(f.inventory.operation).toHaveBeenCalledTimes(1);
    expect(f.db.materialOperation.create).toHaveBeenCalledTimes(1);
    expect(f.db.materialSale.create).toHaveBeenCalledTimes(1);
  });

  it.each([customer.id, null])('expires unpaid online orders regardless of whether an account created them', async createdById => {
    const f = fixture(); f.sale.createdById = createdById; f.sale.expiresAt = new Date(0);
    await f.service.expireUnpaidOnlineOrders();
    expect(f.sale.status).toBe('CANCELED');
    expect(f.db.materialSale.findMany.mock.calls[0][0].where).not.toHaveProperty('createdById');
  });

  it('passes a full batch of uncertain reservations, including ties, then retries them on the next sweep', async () => {
    const f = fixture();
    const first = f.pending();
    const sales = Array.from({ length: 53 }, (_, index) => {
      const id = index + 1;
      const payment = id === 1 ? first : { ...first, id: id + 10, saleId: id, stripeSessionId: `cs_test_${id}` };
      return { ...f.sale, id, expiresAt: new Date(id === 53 ? 2000 : 1000), payments: id <= 50 ? [payment] : [] };
    });
    f.db.materialSale.findMany.mockImplementation(async ({ where, take }) => {
      return sales.filter(sale =>
        sale.status === where.status && sale.paidAmount.eq(where.paidAmount) && sale.expiresAt <= where.expiresAt.lte &&
        (!where.OR || where.OR.some(after => after.expiresAt.gt
          ? sale.expiresAt > after.expiresAt.gt
          : sale.expiresAt.getTime() === after.expiresAt.getTime() && sale.id > after.id.gt)),
      ).slice(0, take).map(({ id, expiresAt }) => ({ id, expiresAt }));
    });
    f.db.materialSale.findUnique.mockImplementation(async ({ where }) => sales[where.id - 1]);
    f.db.materialSale.update.mockImplementation(async ({ where, data }) => Object.assign(sales[where.id - 1], data));
    const sessions = f.stripe.checkout.sessions;
    sessions.retrieve.mockRejectedValue(new Error('Unavailable'));

    await f.service.expireUnpaidOnlineOrders();
    expect(sessions.retrieve).toHaveBeenCalledTimes(50);
    expect(f.db.materialSale.update).not.toHaveBeenCalled();

    await f.service.expireUnpaidOnlineOrders();
    expect(sessions.retrieve).toHaveBeenCalledTimes(50);
    expect(sales.slice(0, 50).every(sale => sale.status === 'CONFIRMED')).toBe(true);
    expect(sales.slice(50).map(sale => sale.status)).toEqual(['CANCELED', 'CANCELED', 'CANCELED']);
    expect(f.db.materialSale.findMany.mock.calls[0][0].orderBy).toEqual([{ expiresAt: 'asc' }, { id: 'asc' }]);

    sessions.retrieve.mockResolvedValueOnce(f.session({ status: 'expired', payment_status: 'unpaid' }));
    await f.service.expireUnpaidOnlineOrders();
    expect(first.status).toBe('EXPIRED');
    expect(sales[0].status).toBe('CANCELED');
    expect(sales.slice(1, 50).every(sale => sale.status === 'CONFIRMED')).toBe(true);
    expect(f.db.materialSale.update).toHaveBeenCalledTimes(4);
  });

  it('keeps a reservation when the checkout is paid during expiration', async () => {
    const f = fixture();
    f.sale.expiresAt = new Date(0);
    const payment = f.pending();
    f.stripe.checkout.sessions.retrieve.mockResolvedValueOnce(f.session({ status: 'open', payment_status: 'unpaid' })).mockResolvedValueOnce(f.session());
    f.stripe.checkout.sessions.expire.mockRejectedValue(new Error('Session already completed'));
    await f.service.expireUnpaidOnlineOrders();
    expect(payment.status).toBe('PAID');
    expect(f.sale.status).toBe('CONFIRMED');
    expect(f.sale.paidAmount.eq(100)).toBe(true);
    expect(f.sale.expiresAt).toBeNull();
    expect(f.inventory.lockProducts).not.toHaveBeenCalled();
  });

  it('preserves staff sales with no expiry and online orders whose Stripe status is uncertain', async () => {
    const staff = fixture();
    await staff.service.expireUnpaidOnlineOrders();
    expect(staff.sale.status).toBe('CONFIRMED');
    const online = fixture(); online.sale.expiresAt = new Date(0); online.pending();
    online.stripe.checkout.sessions.retrieve.mockRejectedValue(new Error('Unavailable'));
    await online.service.expireUnpaidOnlineOrders();
    expect(online.sale.status).toBe('CONFIRMED');
    expect(online.db.materialSale.update).not.toHaveBeenCalled();
  });

  it('prevents payment checkout after an account reservation expires', async () => {
    const f = fixture(); f.sale.expiresAt = new Date(0);
    await expect(f.service.checkoutForPublic(f.sale.publicToken)).rejects.toThrow('reservation has expired');
    expect(f.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(f.db.materialPayment.create).not.toHaveBeenCalled();
  });
});
