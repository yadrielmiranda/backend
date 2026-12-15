import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { canAccessOwner } from '@/dealer-network/dealer-network';
import { assertNetworkEstimateCanProceed } from '@/dealer-network/network-access';
import { PrismaService } from '@/prisma/prisma.service';
import { DeliveryCoverageService } from './delivery-coverage.service';
import type { EstimateFulfillmentDto } from './dto/estimate-fulfillment.dto';
import { canViewEstimateFulfillment, fulfillmentChanged, fulfillmentInclude, fulfillmentState } from './estimate-fulfillment-policy';
import type { DeliveryRouteAddress } from './google-routes.service';
import { acceptedStandardQuote, deliveryAddressIdentity, type StandardDeliveryQuote } from './standard-delivery-quote';

@Injectable()
export class EstimateFulfillmentService {
  constructor(private readonly prisma: PrismaService, private readonly coverage: DeliveryCoverageService,
    private readonly config: ConfigService) {}

  private async load(db: Prisma.TransactionClient, id: number, actor: AuthUser, editing = false) {
    const estimate = await db.estimate.findUnique({
      where: { id },
      select: {
        ...fulfillmentInclude, idUser: true, dealerNetworkSnapshot: true,
        user: { select: { id: true, parentDealerId: true, isActive: true, deletedAt: true, networkSuspended: true } },
        status: { select: { name: true } }, order: { select: { id: true } },
        installationJob: { select: { status: true } },
      },
    });
    if (!estimate || !['admin', 'dealer', 'client'].includes(actor.role?.name ?? '') ||
      !(await canAccessOwner(db, estimate.idUser, actor)) ||
      !canViewEstimateFulfillment(estimate, actor)) {
      throw new NotFoundException('Estimate not found.');
    }
    const state = fulfillmentState(estimate);
    if (estimate.status.name !== 'Active') state.eligible = false;
    if (editing) {
      await assertNetworkEstimateCanProceed(db, estimate);
      if (!state.eligible || state.choice === 'INSTALLATION') throw fulfillmentChanged();
      if (state.locked) throw new ConflictException({ code: 'FULFILLMENT_CHECKOUT_ACTIVE',
        message: 'Finish or cancel the open checkout before changing this selection.' });
    }
    return { state, selection: estimate.fulfillment };
  }

  async get(id: number, actor: AuthUser) {
    return (await this.load(this.prisma, id, actor)).state;
  }

  private async quoteRevision(db: Prisma.TransactionClient, id: number, revision: string | null) {
    if (revision) return revision;
    // The permanent deletion event distinguishes an empty selection from its earlier
    // empty state, without tying a delivery quote to unrelated estimate header saves.
    const cleared = await db.eventLog.findFirst({
      where: { entityType: 'EstimateFulfillment', entityId: id, action: 'DELETE' },
      orderBy: { id: 'desc' }, select: { id: true },
    });
    return cleared ? `cleared:${cleared.id}` : null;
  }

  private key(id: number, actorId: number, revision: string | null, quote: StandardDeliveryQuote) {
    return createHmac('sha256', this.config.getOrThrow<string>('JWT_SECRET_KEY'))
      .update(JSON.stringify(['estimate-delivery-v1', id, actorId, revision, quote.revision,
        deliveryAddressIdentity(quote.destination), quote.distanceMeters, quote.pricing])).digest();
  }

  private async price(address: DeliveryRouteAddress, previous: unknown) {
    const accepted = acceptedStandardQuote(previous);
    if (accepted && JSON.stringify(deliveryAddressIdentity(address)) ===
      JSON.stringify(deliveryAddressIdentity(accepted.destination))) return accepted;
    return this.coverage.quoteStandardDelivery(address);
  }

  async quote(id: number, actor: AuthUser, address: DeliveryRouteAddress) {
    const { state, selection } = await this.load(this.prisma, id, actor, true);
    const quoteRevision = await this.quoteRevision(this.prisma, id, state.revision);
    const quote = await this.price(address, selection?.quote);
    return { destination: quote.destination, pricing: quote.pricing,
      quoteKey: this.key(id, actor.id, quoteRevision, quote).toString('hex') };
  }

  async save(id: number, actor: AuthUser, dto: EstimateFulfillmentDto) {
    // Validate the route outside the lock. Only the server's own price can be accepted.
    let quote: StandardDeliveryQuote | null = null;
    let quotedRevision: string | null = null;
    if (dto.choice === 'DELIVERY') {
      const { state, selection } = await this.load(this.prisma, id, actor, true);
      if (state.choice === 'PICKUP' || state.revision !== (dto.revision ?? null)) throw fulfillmentChanged();
      quotedRevision = await this.quoteRevision(this.prisma, id, state.revision);
      quote = await this.price(dto.address!, selection?.quote);
      const key = this.key(id, actor.id, quotedRevision, quote);
      const supplied = Buffer.from(dto.quoteKey ?? '', 'hex');
      if (supplied.length !== key.length || !timingSafeEqual(supplied, key)) throw fulfillmentChanged();
    }
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${id} FOR UPDATE`;
      const { state } = await this.load(tx, id, actor, true);
      if ((state.choice && state.choice !== dto.choice) || state.revision !== (dto.revision ?? null)) throw fulfillmentChanged();
      if (quote && quotedRevision !== await this.quoteRevision(tx, id, state.revision)) throw fulfillmentChanged();
      if (dto.choice === state.choice && (!quote || (state.destination &&
        JSON.stringify(deliveryAddressIdentity(state.destination)) === JSON.stringify(deliveryAddressIdentity(quote.destination))))) {
        return state;
      }
      if (quote) {
        const [settings] = await tx.$queryRaw<Array<{ revision: number }>>`
          SELECT revision FROM warehouse_delivery_settings WHERE id = 1 FOR SHARE`;
        if (settings?.revision !== quote.revision) throw fulfillmentChanged();
      }
      const data = { choice: dto.choice, revision: randomUUID(), acceptedById: actor.id,
        acceptedAt: new Date(), quote: quote ? quote as Prisma.InputJsonValue : Prisma.DbNull };
      const selection = await tx.estimateFulfillment.upsert({
        where: { estimateId: id }, create: { estimateId: id, ...data }, update: data,
      });
      return fulfillmentState({ fulfillment: selection, payments: [] });
    });
  }

  async clear(id: number, actor: AuthUser, revision: string) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${id} FOR UPDATE`;
      const { state, selection } = await this.load(tx, id, actor, true);
      if (!selection || selection.orderId !== null || state.revision !== revision ||
        (state.choice !== 'DELIVERY' && state.choice !== 'PICKUP')) throw fulfillmentChanged();
      const deleted = await tx.estimateFulfillment.deleteMany({ where: {
        estimateId: id, revision, choice: { in: ['DELIVERY', 'PICKUP'] }, orderId: null,
      } });
      if (deleted.count !== 1) throw fulfillmentChanged();
      await tx.eventLog.create({ data: {
        action: 'DELETE', entityType: 'EstimateFulfillment', entityId: id, userId: actor.id,
        message: 'Prepayment delivery or pickup selection cleared.',
      } });
      return { ...state, choice: null, revision: null, pricing: null, destination: null };
    });
  }
}
