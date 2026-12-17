import { ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { InstallationApprovalDto } from './dto/installation-workflow.dto';
import { presentInstallationPricing } from './installation-pricing.interceptor';
import { installationQuoteReviewToken } from './installation-quote-review';
import type { InstallationReviewJob } from './installation-workflow.service';

const owner: AuthUser = { id: 7, role: { name: 'dealer' } };
const admin: AuthUser = { id: 1, role: { name: 'admin' } };
const token = (job: InstallationReviewJob) => installationQuoteReviewToken(job, owner);

function proposal() {
  return {
    id: 40, estimateId: 35, status: 'CUSTOMER_APPROVAL_PENDING',
    estimate: { idUser: owner.id, dealerModeSnapshot: 'INTERNAL', status: { name: 'Active' },
      customerCharges: [{ id: 5, origin: 'DEALER', source: 'CUSTOM', pricingValue: '40', sortOrder: 1 }] },
    measurements: [{ id: 23, widthIn: new Prisma.Decimal(42), heightIn: new Prisma.Decimal(52) }],
    quotes: [{
      id: 13, version: 2, status: 'PENDING_CUSTOMER_APPROVAL', total: new Prisma.Decimal(300),
      profileNameSnapshot: 'Test', providerCostSnapshot: { cost: 100 },
      lines: [{ origin: 'AUTO', serviceId: 3, serviceNameSnapshot: 'Window', rate: 200, adjustedAmount: 300 }],
    }],
    revisions: [{
      id: 9, version: 2, quoteId: 13, status: 'PENDING_CUSTOMER_APPROVAL',
      items: [{ action: 'UPDATE', proposedPieceInput: { width: '42', idFC: 1 } }],
    }],
  } as unknown as InstallationReviewJob;
}

describe('Installation quote review identity', () => {
  it('reaches the owner through the pricing filter without exposing private costs', () => {
    const job = proposal();
    const response = presentInstallationPricing({ ...job, quoteReviewToken: token(job) }, owner);
    expect(response.quoteReviewToken).toMatch(/^[a-f0-9]{64}$/);
    expect(response.quotes[0]).not.toHaveProperty('providerCostSnapshot');
    expect(response.quotes[0].lines[0]).not.toHaveProperty('rate');
    expect(installationQuoteReviewToken(job, admin)).toBeNull();
    expect(installationQuoteReviewToken(job, { ...owner, id: 8 })).toBeNull();
    expect(installationQuoteReviewToken(job, { id: owner.id, role: { name: 'client' } })).toBe(token(job));
    job.quotes[0].status = 'PENDING_ADMIN_APPROVAL';
    expect(installationQuoteReviewToken(job, admin)).toBeNull();
    job.revisions[0].status = 'PENDING_ADMIN_APPROVAL';
    expect(token(job)).toBeNull();
    expect(installationQuoteReviewToken(job, admin)).toMatch(/^[a-f0-9]{64}$/);
    expect(installationQuoteReviewToken(job, { ...admin, id: 2 })).not.toBe(installationQuoteReviewToken(job, admin));
  });

  it('ignores key order, labels, operational status and timestamps but tracks specifications at the same price', () => {
    const job = proposal();
    const original = token(job);
    job.revisions[0].items[0].proposedPieceInput = { idFC: 1, width: '42' };
    job.measurements[0].label = 'W2';
    job.measurements[0].measuredAt = new Date();
    job.quotes[0].updatedAt = new Date();
    job.status = 'MATERIAL_PAID';
    expect(token(job)).toBe(original);
    job.revisions[0].items[0].proposedPieceInput = { idFC: 2, width: '42' };
    expect(token(job)).not.toBe(original);
    job.canceledAt = new Date();
    expect(token(job)).toBeNull();
  });

  it('tracks field dimensions, services and internal customer charges even with no material revision', () => {
    const job = proposal();
    job.revisions = [];
    const original = token(job);
    job.measurements[0].heightLeftIn = new Prisma.Decimal(51);
    expect(token(job)).not.toBe(original);
    const updated = token(job);
    job.quotes[0].lines[0].serviceId++;
    expect(token(job)).not.toBe(updated);
    const beforeCharge = token(job);
    job.estimate.customerCharges[0].pricingValue = new Prisma.Decimal(60);
    expect(token(job)).not.toBe(beforeCharge);
    job.estimate.status.name = 'Canceled';
    expect(token(job)).toBeNull();
  });

  it('keeps the token through HTTP validation and rejects malformed values before the decision', async () => {
    const pipe = new ValidationPipe({
      transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true },
    });
    const parse = (reviewToken: unknown) => pipe.transform(
      { decision: 'APPROVED', reviewToken }, { type: 'body', metatype: InstallationApprovalDto },
    );
    const current = token(proposal());
    await expect(parse(current)).resolves.toMatchObject({ reviewToken: current });
    await expect(parse([current])).rejects.toMatchObject({ status: 400 });
    await expect(parse('expired')).rejects.toMatchObject({ status: 400 });
  });
});
