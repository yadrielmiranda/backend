import { Prisma } from '@prisma/client';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { piecePromotionTotals } from './estimate-display-amounts';

const admin: AuthUser = { id: 10, role: { name: 'admin' } };
const operator: AuthUser = { id: 20, role: { name: 'operator' } };
const dealer: AuthUser = { id: 1, role: { name: 'dealer' }, parentDealerId: null };
const client: AuthUser = { id: 4, role: { name: 'client' } };
const discount = {
  payer: 'ACCOUNT_OWNER',
  material: { netDiscount: '20.00', subtotal: '980.00', tax: '68.60' },
  installation: { total: '495.55' }, permit: { total: '801.94' }, city: { total: '30.98' },
};
const job = { installationTotal: '500.55', permitIncluded: true, permitFee: '875.19', cityFee: '33.23' };
const estimate = {
  id: 73, idUser: dealer.id, materialPaymentLocked: false,
  priceT: new Prisma.Decimal(1000), taxAmount: '70.00', netProfit: '100', netProfitD: '200',
  manualDiscountSummary: discount, installationSummary: job,
};

describe('amounts on filtered estimate and order lists', () => {
  it.each([admin, operator])('applies an owner discount only once for $role.name', viewer => {
    const totals = { material: '980.00', tax: '68.60', services: '1328.47' };
    const [row] = presentApiResponse([estimate], viewer);
    expect(row.listAmounts).toEqual({ ...totals, netProfit: '80.00', netProfitD: '220.00' });
    const [order] = presentApiResponse([{ idEst: estimate.id, paymentAnchor: null, estimate }], viewer);
    expect(order.estimate.listAmounts).toEqual(totals);
    expect(estimate).not.toHaveProperty('listAmounts');
  });

  it('keeps customer discounts out of the owner costs and preserves zero and pending amounts', () => {
    const [customer, pending, noPermit, zero, noInstallation] = presentApiResponse([
      { ...estimate, manualDiscountSummary: { ...discount, payer: 'CUSTOMER' } },
      { ...estimate, installationSummary: { ...job, cityFee: null } },
      { ...estimate, installationSummary: { ...job, permitIncluded: false } },
      { ...estimate, manualDiscountSummary: null, installationSummary: { installationTotal: '0' } },
      { ...estimate, installationSummary: null },
    ], dealer);
    expect(customer.listAmounts).toEqual({ material: '1000.00', tax: '70.00', services: '1408.97', netProfitD: '180.00' });
    expect(pending.listAmounts.services).toBe('1297.49');
    expect(noPermit.listAmounts.services).toBe('495.55');
    expect(zero.listAmounts.services).toBe('0.00');
    expect(noInstallation.listAmounts.services).toBeNull();
  });

  it('does not forward private profit fields to a client or add information to public links', () => {
    const [row] = presentApiResponse([{ ...estimate, listAmounts: { netProfit: '999.00' } }], client);
    expect(row.listAmounts).toEqual({ material: '980.00', tax: '68.60', services: '1328.47' });
    expect(presentApiResponse([estimate])[0]).not.toHaveProperty('listAmounts');
  });

  it('selects external profits and discounts only after the hierarchy has been projected', () => {
    const network = {
      version: 1, billingIndex: 0, billingAccountId: 1, payerType: 'ACCOUNT_OWNER',
      nodes: ['DEALER', 'SUBDEALER', 'DISTRIBUTOR'].map((level, index) =>
        ({ level, id: index + 1, mode: 'EXTERNAL' })),
    };
    const saved = {
      ...estimate, idUser: 3, dealerNetworkSnapshot: network,
      networkRootPriceT: '600', networkSubdealerPriceT: '850', customerPriceT: '1100',
      materialProfits: { expectedProfit: '91.12' },
    };
    const list = (viewer: AuthUser) => presentApiResponse([saved], viewer)[0].listAmounts;
    expect(list(admin).netProfit).toBe('91.12');
    expect(list(dealer)).toEqual({ material: '980.00', tax: '68.60', services: '1328.47', netProfitD: '270.00' });
    const visible = { material: '1000.00', tax: '70.00', services: '1408.97' };
    expect(list({ ...dealer, id: 2, parentDealerId: 1 })).toEqual({ ...visible, netProfitD: '150.00' });
    expect(list({ ...dealer, id: 3, parentDealerId: 2 })).toEqual({ ...visible, netProfitD: '100.00' });
    const [pending] = presentApiResponse([{ ...saved, dealerEarnings: { amount: null } }], dealer);
    expect(pending.listAmounts.netProfitD).toBeNull();
  });
});

describe('promotion line amounts', () => {
  const piece = {
    idProd: 3, qty: 3, price: '0.00', subtotal: '0.00', promotionSnapshot: { version: 1 },
    regularPrice: new Prisma.Decimal('14.19'), regularCustomerPrice: '19.99',
  };
  it('uses the saved regular unit prices on calculate and edit, without touching snapshots', () => {
    const totals = { regularSubtotal: '42.57', regularCustomerSubtotal: '59.97' };
    expect(presentApiResponse(piece, dealer)).toMatchObject(totals);
    const detail = presentApiResponse({ ...estimate, pieces: [piece], originalSnapshot: piece }, admin);
    expect(detail.pieces[0]).toMatchObject(totals);
    expect(detail.originalSnapshot).not.toHaveProperty('regularSubtotal');
    expect(piece).not.toHaveProperty('regularSubtotal');
    expect(presentApiResponse(piece, client)).not.toHaveProperty('regularCustomerSubtotal');
    expect(presentApiResponse(piece)).not.toHaveProperty('regularSubtotal');
  });
  it('does not derive one price from the other or treat an absent promotion as a discount', () => {
    expect(piecePromotionTotals({ ...piece, regularPrice: undefined }).regularSubtotal).toBeNull();
    expect(piecePromotionTotals({ ...piece, promotionSnapshot: null })).toEqual({
      regularSubtotal: null, regularCustomerSubtotal: null,
    });
  });
});
