import { presentApiResponse } from '@/common/response-privacy.interceptor';
import { InstallationWorkflowController } from '@/installation/installation-workflow.controller';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import { EstimateCustomerChargesService } from './estimate-customer-charges.service';
import { EstimatesController } from './estimates.controller';
import { EstimatesService } from './estimates.service';

const operator = { id: 2, role: { name: 'operator' } } as const;
const req = { user: operator } as any;
const accepted = new Date('2026-12-01T12:00:00Z');
const approved = { status: 'APPROVED', approvalReason: 'DEALER_MEASUREMENTS', submittedAt: null,
  total: '450', lines: [], serviceMinimumsSnapshot: [] };

type Options = {
  payments?: Array<{ type: string; status: string; stripeSessionId?: string; _count?: { receipts: number } }>;
  acceptedAt?: Date;
  latest?: typeof approved;
  ownerId?: number;
};

function fixture(status: string | null, options: Options = {}) {
  const owner = options.ownerId ?? 7;
  const payments = options.payments ?? [];
  const estimate = {
    id: 1, idUser: owner, user: { id: owner, role: { name: 'dealer' }, dealerMode: 'EXTERNAL' },
    status: { name: 'Active' }, order: null, priceT: '800', totalPayable: '800', rateT: '600',
    customerCharges: [], pieces: [], payments, materialRevisions: [],
  };
  const job = status ? { id: 3, status, dealerMeasurementsAcceptedAt: options.acceptedAt ?? null,
    quotes: [approved], permit: null, _count: { quotes: options.latest ? 2 : 1 } } : null;
  const db: any = {
    estimate: { findUnique: jest.fn(async () => ({ ...estimate, installationJob: job })) },
    branding: { findFirst: jest.fn(async () => null) },
    installationJob: { findUnique: jest.fn(async () => job && {
      ...job, estimate, quotes: [options.latest ?? approved],
      payments: payments.filter(p => p.type === 'INSTALLATION_DEPOSIT'),
    }) },
  };
  const workflow = new InstallationWorkflowService(db, null, null, null, null, null);
  const charges = new EstimateCustomerChargesService(db);
  const service = new EstimatesService(db, null, null, null, null, null, workflow, charges, null, null);
  return { db, workflow, controller: new EstimatesController(service, null, workflow, charges) };
}

describe('Operator estimate installation summary', () => {
  it.each<[string | null, Options, boolean]>([
    [null, {}, true],
    ['CANCELED', { payments: [{ type: 'INSTALLATION_DEPOSIT', status: 'PAID' }] }, true],
    ['DEPOSIT_PAYMENT_PENDING', {}, true],
    ['DEPOSIT_PAYMENT_PENDING', { payments: [{ type: 'INSTALLATION_DEPOSIT', status: 'PENDING', stripeSessionId: 'open' }] }, false],
    ['DEPOSIT_PAYMENT_PENDING', { payments: [{ type: 'INSTALLATION_DEPOSIT', status: 'PAID' }] }, false],
    ['SCHEDULED', {}, false],
    ['MATERIAL_PAYMENT_PENDING', {}, false],
    ['MATERIAL_PAYMENT_PENDING', { acceptedAt: accepted }, true],
    ['MATERIAL_PAYMENT_PENDING', { acceptedAt: accepted, latest: { ...approved, submittedAt: accepted } }, false],
    ['PERMIT_PAYMENT_PENDING', { acceptedAt: accepted }, true],
    ['PERMIT_PAYMENT_PENDING', { acceptedAt: accepted, payments: [{ type: 'PERMIT', status: 'PENDING', stripeSessionId: 'open' }] }, false],
    ['MATERIAL_PAYMENT_PENDING', { acceptedAt: accepted, payments: [{ type: 'INSTALLMENT', status: 'CANCELED', _count: { receipts: 1 } }] }, false],
  ])('uses the installation edit guard for %s with %j', async (status, options, allowed) => {
    const { controller, workflow } = fixture(status, options);
    const detail = presentApiResponse(await controller.findOne(1, req), operator, true);
    const refresh = await controller.getDiscount(1, req);
    expect(detail.installationAllowsMaterialEdit).toBe(allowed);
    expect(refresh.installationAllowsMaterialEdit).toBe(allowed);
    expect(refresh.installationJob).toEqual(status ? { id: 3, status } : null);
    expect(refresh.installationSummary).toEqual(detail.installationSummary);
    if (!status || status === 'CANCELED') expect(detail.installationSummary).toBeNull();
    const check = workflow.assertEstimateEditAllowed(1, operator);
    if (allowed) await expect(check).resolves.toBeUndefined();
    else await expect(check).rejects.toThrow('locked');
  });

  it('preserves the independent material payment lock after installation cancellation', async () => {
    const { controller } = fixture('CANCELED', {
      payments: [{ type: 'INSTALLMENT', status: 'CANCELED', _count: { receipts: 1 } }],
    });
    expect(await controller.findOne(1, req)).toMatchObject({
      installationAllowsMaterialEdit: true, materialPaymentLocked: true, installationSummary: null,
    });
  });

  it('keeps the commercial total while a rejected latest quote blocks editing and the job stays private', async () => {
    const { controller, db, workflow } = fixture('MATERIAL_PAYMENT_PENDING', {
      acceptedAt: accepted, latest: { ...approved, status: 'REJECTED', total: '990' },
    });
    const refresh = await controller.getDiscount(1, req);
    expect(refresh.installationAllowsMaterialEdit).toBe(false);
    expect(refresh.installationSummary).toMatchObject({ quoteStatus: 'APPROVED', installationTotal: '450.00' });
    expect(db.installationJob.findUnique.mock.calls[0][0].select.quotes).toEqual({
      orderBy: { version: 'desc' }, take: 1, select: { status: true, approvalReason: true, submittedAt: true },
    });
    await expect(new InstallationWorkflowController(workflow).findByEstimate(1, req)).rejects.toThrow('not found');
  });

  it('keeps the existing responses for the owner, admin and owner operator', async () => {
    for (const user of [operator, { id: 1, role: { name: 'admin' } }, { id: 7, role: { name: 'dealer' } }]) {
      const { controller, db } = fixture('SCHEDULED', { ownerId: user === operator ? operator.id : 7 });
      const request = { user } as any;
      expect(await controller.findOne(1, request)).not.toHaveProperty('installationAllowsMaterialEdit');
      const refresh = await controller.getDiscount(1, request);
      for (const key of ['installationAllowsMaterialEdit', 'installationSummary', 'installationJob'])
        expect(refresh).not.toHaveProperty(key);
      expect(db.installationJob.findUnique).not.toHaveBeenCalled();
    }
  });
});
