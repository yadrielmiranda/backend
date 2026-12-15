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
  if (!state.eligible) return {};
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
