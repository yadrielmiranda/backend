import { createHash } from 'node:crypto';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { canonicalJson } from '@/contracts/agreement-content';
import { calculateEstimateDiscount } from '@/estimates/discounts/estimate-discount';
import { internalCustomerChargeAdditionsForEstimate } from '@/estimates/estimate-customer-charges.summary';
import { CANCELED_ESTIMATE } from '@/estimates/estimate-lifecycle-policy';
import { isInstallationCanceled, isInstallationCompleted } from './installation-flow-policy';
import { installationQuoteContent } from './installation-quote-comparison';
import { buildInstallationRevisionComparison } from './installation-revision-comparison';
import type { InstallationReviewJob } from './installation-workflow.service';

type ReviewAmounts = {
  revisionComparison: ReturnType<typeof buildInstallationRevisionComparison>;
  manualDiscountSummary: ReturnType<typeof calculateEstimateDiscount>;
};

// La versión identifica la cotización, pero el permiso y los importes que se
// comparan pueden cambiar sin generar otra versión. Excluir agenda y pagos.
export function installationQuoteReviewToken(
  job: InstallationReviewJob,
  user: AuthUser,
  amounts?: ReviewAmounts,
): string | null {
  const { estimate, permit } = job;
  const quote = job.quotes[0];
  if (!quote || isInstallationCanceled(job) || isInstallationCompleted(job) || estimate.status?.name === CANCELED_ESTIMATE) return null;
  const canReview = quote.status === 'PENDING_ADMIN_APPROVAL'
    ? user.role?.name === 'admin'
    : quote.status === 'PENDING_CUSTOMER_APPROVAL' && estimate.idUser === user.id;
  if (!canReview) return null;

  const revision = job.revisions.find(item => item.quoteId === quote.id);
  if (revision && revision.status !== quote.status) return null;
  const { revisionComparison, manualDiscountSummary } = amounts ?? {
    revisionComparison: buildInstallationRevisionComparison(job),
    manualDiscountSummary: calculateEstimateDiscount(estimate, job),
  };
  const content = {
    actorId: user.id,
    jobId: job.id,
    estimateId: job.estimateId,
    ownerId: estimate.idUser,
    quote: {
      id: quote.id, version: quote.version, status: quote.status,
      reason: quote.approvalReason, notes: quote.notes,
      services: installationQuoteContent(quote),
      minimums: quote.serviceMinimumsSnapshot,
      labels: quote.lines.map(line => [line.serviceNameSnapshot, line.componentLabel]),
    },
    measurements: job.measurements.map(m => ({
      id: m.id, pieceId: m.pieceId, unitIndex: m.unitIndex,
      width: m.widthIn, height: m.heightIn, length: m.lengthIn,
      heightLeft: m.heightLeftIn, heightRight: m.heightRightIn, legHeight: m.legHeightIn,
      sashHeight: m.sashHeightIn, windowHeight: m.windowHeightIn,
      doorWidth: m.doorWidthIn, doorHeight: m.doorHeightIn,
      leftSidelite: m.leftSideliteWidthIn, rightSidelite: m.rightSideliteWidthIn,
      panels: m.panelCount, leftPanels: m.leftPanels, rightPanels: m.rightPanels,
      horizontalHeights: m.horizontalHeights,
    })),
    revision: revision && {
      id: revision.id, version: revision.version, status: revision.status,
      originalTotals: revision.originalTotals, revisedTotals: revision.revisedTotals,
      items: revision.items.map(item => ({
        measurementId: item.measurementId, originalPieceId: item.originalPieceId,
        sourceUnitIndex: item.sourceUnitIndex, action: item.action,
        reason: item.reason, reasonNote: item.reasonNote, original: item.originalSnapshot,
        proposed: item.proposedPieceInput, calculated: item.calculatedSnapshot,
      })),
    },
    revisionComparison,
    // Los cambios en obra pueden no tener revisión de materiales ni comparación.
    permit: permit && { fee: permit.permitFeeSnapshot, city: permit.cityFee },
    additions: internalCustomerChargeAdditionsForEstimate(estimate, job),
    discount: manualDiscountSummary && {
      material: manualDiscountSummary.material, installation: manualDiscountSummary.installation,
      permit: manualDiscountSummary.permit, city: manualDiscountSummary.city,
    },
  };
  // Convertir los Decimal de Prisma a su representación JSON antes de ordenar las claves.
  return createHash('sha256').update(canonicalJson(JSON.parse(JSON.stringify(content)))).digest('hex');
}
