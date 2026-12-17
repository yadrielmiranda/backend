import { Logger } from '@nestjs/common';
import type { Estimate, EstimateAgreement, Payment, Prisma } from '@prisma/client';
import { networkSnapshot } from '@/dealer-network/dealer-network';
import { buildPublicEstimateData } from '@/estimates/public-share/public-estimate-data';
import { hasRetainedInstallationDeposit } from '@/payment-plans/payment-plan';
import { paidPrincipal, paymentIsCovered } from '@/payments/payment-accounting';
import type { PaymentWithEstimate } from '@/payments/estimate-order';
import { agreementEstimateInclude } from './agreement-content';
import {
  compareCustomerReferences, compareCustomerSnapshots, customerReference,
  type CustomerChanges, type CustomerReference,
} from './customer-changes';

const logger = new Logger('CustomerChanges');
type Project = Pick<Estimate, 'id' | 'dealerModeSnapshot' | 'dealerNetworkSnapshot' | 'paymentPlanSnapshot'>;
type Document = Pick<EstimateAgreement, 'id' | 'revision' | 'pricingMode' | 'quoteFileKey' |
  'signedAt' | 'invalidatedAt' | 'baseAgreementId'>;

function customerPays(estimate: Project) {
  const network = networkSnapshot(estimate);
  return estimate.dealerModeSnapshot === 'INTERNAL' &&
    (!network || network.payerType === 'CUSTOMER') && !hasRetainedInstallationDeposit(estimate);
}

const depositSelect = {
  id: true, idEst: true, installationJobId: true, type: true, payerType: true,
  status: true, paidAt: true, baseAmount: true, originalBaseAmount: true, netPaidBaseAmount: true,
  refundReviewPending: true, refundCreditAmount: true, refundedAmount: true,
} satisfies Prisma.PaymentSelect;

function confirmedDeposit(payment: Pick<Payment, keyof typeof depositSelect>, estimateId: number, jobId: number) {
  return payment?.type === 'INSTALLATION_DEPOSIT' && payment.status === 'PAID' &&
    payment.payerType === 'CUSTOMER' && payment.idEst === estimateId && payment.installationJobId === jobId &&
    !!payment.paidAt && paymentIsCovered(payment) && paidPrincipal(payment).gt(0);
}

// Called under the payment's estimate lock, only on the first transition to
// remeasurement. Never recreate a historical quote on a retry, edit or share.
export async function rememberCustomerDeposit(db: Prisma.TransactionClient, payment: PaymentWithEstimate) {
  try {
    const estimate = payment.estimate;
    const job = estimate.installationJob;
    if (estimate.user.role.name !== 'dealer' || !customerPays(estimate) ||
        !job || job.status !== 'DEPOSIT_PAYMENT_PENDING' || job.canceledAt ||
        job.dealerMeasurementsAcceptedAt || !(Number(job.depositAmountSnapshot) > 0) ||
        !confirmedDeposit(payment, estimate.id, job.id)) return;
    const signed = await db.estimateAgreement.findFirst({
      where: { estimateId: estimate.id, signedAt: { not: null } }, select: { id: true },
    });
    if (signed) return;
    const source = await db.estimate.findUnique({
      where: { id: estimate.id }, include: agreementEstimateInclude,
    });
    if (source?.installationJob?.id !== job.id || !source.installationJob.quotes.length) return;
    const quote = buildPublicEstimateData(source, null, source.pieces, 'detailed');
    const reference = customerReference(quote);
    if (!reference) return;
    await db.installationDepositReference.createMany({
      data: [{ jobId: job.id, paymentId: payment.id, snapshot: JSON.parse(JSON.stringify(reference)) }],
      skipDuplicates: true,
    });
  } catch {
    // A missing historical reference disables only the optional comparison.
    logger.warn(`Could not preserve the customer quote for deposit #${payment.id}.`);
  }
}

async function depositReference(db: Prisma.TransactionClient, estimate: Project) {
  if (!customerPays(estimate)) return null;
  const job = await db.installationJob.findUnique({
    where: { estimateId: estimate.id },
    select: {
      id: true, status: true, canceledAt: true, dealerMeasurementsAcceptedAt: true, depositAmountSnapshot: true,
      payments: { where: { type: 'INSTALLATION_DEPOSIT' }, select: depositSelect },
    },
  });
  if (!job || job.canceledAt || job.status === 'CANCELED' || job.dealerMeasurementsAcceptedAt ||
      !(Number(job.depositAmountSnapshot) > 0) || job.payments.length !== 1 ||
      !confirmedDeposit(job.payments[0], estimate.id, job.id)) return null;
  const saved = await db.installationDepositReference.findUnique({ where: { jobId: job.id } });
  if (saved?.paymentId !== job.payments[0].id) return null;
  return saved.snapshot as unknown as CustomerReference;
}

// Called only for an authorized token/estimate/agreement combination. Read
// immutable snapshots by ID, keeping large JSON out of the ordered query.
export async function publicCustomerChanges(
  db: Prisma.TransactionClient, estimate: Project, selected: Document,
): Promise<CustomerChanges | null> {
  if (selected.baseAgreementId || selected.signedAt || selected.invalidatedAt || !selected.quoteFileKey) return null;
  try {
    const signed = await db.estimateAgreement.findFirst({
      where: { estimateId: estimate.id, signedAt: { not: null } },
      orderBy: { signedAt: 'desc' },
      select: { id: true, revision: true, pricingMode: true, quoteFileKey: true },
    });
    // A later signature (including in the other pricing mode) cannot be the
    // original for an older link. Never fall back to a deposit after a signature.
    if (signed && (!signed.quoteFileKey || signed.revision >= selected.revision)) return null;
    const deposit = signed ? null : await depositReference(db, estimate);
    if (!signed && !deposit) return null;
    const read = async (document: Pick<Document, 'id' | 'pricingMode'>) => {
      const row = await db.estimateAgreement.findUnique({
        where: { id: document.id }, select: { snapshot: true },
      });
      const quote = row?.snapshot as Prisma.JsonObject;
      return quote?.id === estimate.id && quote.publicPricingMode === document.pricingMode ? quote : null;
    };
    const current = await read(selected);
    if (!current) return null;
    const detailed = selected.pricingMode === 'detailed';
    if (signed) return compareCustomerSnapshots(await read(signed), current, 'SIGNED', detailed);
    return compareCustomerReferences(deposit, customerReference(current), 'DEPOSIT', detailed);
  } catch {
    logger.warn(`Customer comparison unavailable for agreement #${selected.id}.`);
    return null;
  }
}
