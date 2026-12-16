import { ConflictException } from '@nestjs/common';
import type { EstimateFulfillment } from '@prisma/client';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { billingAccountId, networkSnapshot } from '@/dealer-network/dealer-network';
import { hasEstimatePaymentHistory } from '@/estimates/estimate-lifecycle-policy';
import { acceptedStandardQuote } from './standard-delivery-quote';

type History = Parameters<typeof hasEstimatePaymentHistory>[0][number];
type FulfillmentEstimate = {
  order?: unknown;
  payments: Array<History & { stripeSessionId?: string | null }>;
  installationJob?: { status: string } | null;
  fulfillment?: Pick<EstimateFulfillment, 'choice' | 'revision' | 'quote'> | null;
};

export const fulfillmentInclude = {
  fulfillment: true,
  payments: { include: { receipts: { select: { id: true }, take: 1 } } },
} as const;

// The caller must also verify current access to the estimate or order.
export function canViewEstimateFulfillment(estimate: { idUser: number; dealerNetworkSnapshot?: unknown }, actor: AuthUser) {
  return actor.role?.name === 'admin' || actor.id === estimate.idUser || actor.id === billingAccountId(estimate) ||
    Boolean(networkSnapshot(estimate)?.nodes.some(node => node.id === actor.id && node.mode === 'INTERNAL'));
}

// A partial payment locks the choice, but the accepted price still belongs on the estimate.
// Once linked to an order, the same row can change with operational delivery decisions.
export function reportFulfillmentSummary(estimate: {
  order?: unknown;
  installationJob?: { status: string } | null;
  fulfillment?: Pick<EstimateFulfillment, 'choice' | 'quote'> | null;
}): { choice: EstimateFulfillment['choice']; deliveryTotal: string | null } | null {
  const selection = estimate.fulfillment;
  if (estimate.order || !selection) return null;
  if (estimate.installationJob && estimate.installationJob.status !== 'CANCELED')
    return { choice: 'INSTALLATION', deliveryTotal: null };
  if (selection.choice === 'PICKUP') return { choice: 'PICKUP', deliveryTotal: null };
  if (selection.choice !== 'DELIVERY') return null;
  const quote = acceptedStandardQuote(selection.quote);
  return quote ? { choice: 'DELIVERY', deliveryTotal: quote.pricing.total } : null;
}

export function fulfillmentState(estimate: FulfillmentEstimate) {
  const eligible = !estimate.order && !hasEstimatePaymentHistory(estimate.payments);
  const locked = eligible && estimate.payments.some(p => p.status === 'PENDING' && p.stripeSessionId);
  const installation = eligible && estimate.installationJob && estimate.installationJob.status !== 'CANCELED';
  const selection = eligible ? estimate.fulfillment : null;
  const choice = installation ? 'INSTALLATION' : selection?.choice === 'INSTALLATION' ? null : selection?.choice ?? null;
  const quote = choice === 'DELIVERY' ? acceptedStandardQuote(selection?.quote) : null;
  if (choice === 'DELIVERY' && !quote) throw fulfillmentChanged();
  return { eligible, locked, choice, revision: selection?.revision ?? null,
    pricing: quote?.pricing ?? null, destination: quote?.destination ?? null };
}

export function fulfillmentChanged() {
  return new ConflictException({ code: 'FULFILLMENT_CHANGED',
    message: 'The fulfillment selection changed. Refresh the estimate before continuing.' });
}

// Previously issued links keep their payment rights. They never grant address or edit access.
const legacyLink = (token?: string) => Boolean(token && !/^(?:total_)?v2_/i.test(token.trim()));

export function publicFulfillment(estimate: FulfillmentEstimate, token: string) {
  const state = fulfillmentState(estimate);
  if (!state.eligible) {
    const summary = reportFulfillmentSummary(estimate);
    return summary ? { fulfillmentRequired: false, fulfillment: { ...summary, revision: null } } : {};
  }
  return {
    fulfillmentRequired: !state.choice && !state.locked && !legacyLink(token),
    fulfillment: state.choice ? { choice: state.choice, deliveryTotal: state.pricing?.total ?? null,
      revision: state.revision } : null,
  };
}

export function assertCheckoutFulfillment(estimate: FulfillmentEstimate,
  request: { publicToken?: string; fulfillmentRevision?: string }, resuming = false) {
  const state = fulfillmentState(estimate);
  if (!state.eligible) return;
  if (request.fulfillmentRevision && request.fulfillmentRevision !== state.revision) throw fulfillmentChanged();
  if (state.choice === 'INSTALLATION') return;
  if (!state.choice) {
    if (legacyLink(request.publicToken) || (resuming && state.locked)) return;
    throw new ConflictException({ code: 'FULFILLMENT_REQUIRED',
      message: 'Choose installation, standard delivery or pickup before the first payment.' });
  }
  if (!request.fulfillmentRevision) throw fulfillmentChanged();
}
