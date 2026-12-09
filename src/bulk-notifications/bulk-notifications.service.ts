import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { BulkNotificationDraft, Prisma } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PrismaService } from '@/prisma/prisma.service';
import { ownBulkTestDestination, resolveBulkAudience, searchBulkUsers } from './bulk-audience';
import { BulkContent, markBulkTest, normalizeBulkContent } from './bulk-content';
import { NotificationDraft, channels, displayChannels, draftInput, fields, integer, invalid, labelName, requiredPurpose, uuid } from './bulk-notification-input';

import { destinationToken } from './bulk-delivery-queue';
import { BulkMmsMedia } from './bulk-mms-media';
import { BulkLiveTransport, bulkPromotionAddress } from './bulk-live-transport';

type Tx = Prisma.TransactionClient;
const pageSize = 25;
// Untagged confirmed simulations retain their original shared-photo preview.
// New MMS deliveries require the explicit photoForPhone flag.
type ArchivedContent = BulkContent & { photoDelivery?: 'EMAIL_ONLY'; deliveryMode?: 'LIVE' };
const labelFields = { id: true, name: true, active: true } as const;
const listFields = { id: true, title: true, labelId: true, purpose: true, revision: true, updatedAt: true } as const;
const json = (data: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(data));
const conflict = (code: string) => new ConflictException({ code, message: code });
const prismaError = (e: unknown, code: string) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === code;

function offset(value: string | undefined) {
  if (value === undefined) return 0;
  if (!/^[1-9]\d{0,6}$/.test(value)) invalid('INVALID_PAGE');
  return (Number(value) - 1) * pageSize;
}

function fromRow(row: BulkNotificationDraft, complete = false) {
  return draftInput({ title: row.title, labelId: row.labelId, purpose: row.purpose, audience: row.audience, content: row.content }, complete);
}

async function draftResponse(db: Tx, row: BulkNotificationDraft) {
  const draft = fromRow(row);
  const ids = [...new Set(Object.values(draft.audience).flatMap(selection => selection.userIds))];
  const users = ids.length ? await db.user.findMany({ where: { id: { in: ids }, deletedAt: null,
    role: { name: { in: ['client', 'dealer'] } } }, orderBy: { id: 'asc' },
    select: { id: true, firstName: true, lastName: true, username: true } }) : [];
  return { id: row.id, revision: row.revision, draft, confirmedAt: row.confirmedAt, summary: row.confirmedSummary,
    selectedUsers: users.map(user => ({ id: user.id, username: user.username, name: [user.firstName, user.lastName].filter(Boolean).join(' ') })) };
}

async function requirePhoto(db: Tx, id: string | null) {
  if (id && !await db.bulkNotificationPhoto.findUnique({ where: { id }, select: { id: true } })) invalid('PHOTO_UNAVAILABLE');
}

async function references(db: Tx, draft: NotificationDraft, previousLabel?: number | null) {
  await requirePhoto(db, draft.content.photoId);
  if (draft.labelId !== null) {
    const label = await db.bulkNotificationLabel.findUnique({ where: { id: draft.labelId }, select: { active: true } });
    if (!label || (!label.active && draft.labelId !== previousLabel)) invalid('LABEL_UNAVAILABLE');
  }
}

async function lockedDraft(db: Tx, id: string) {
  const locked = await db.$queryRaw<{ id: string }[]>`SELECT id FROM bulk_notification_drafts WHERE id = ${id} FOR UPDATE`;
  if (!locked.length) throw new NotFoundException();
  return db.bulkNotificationDraft.findUniqueOrThrow({ where: { id } });
}

@Injectable()
export class BulkNotificationsService {
  constructor(private readonly db: PrismaService, private readonly transport: BulkLiveTransport, private readonly mms: BulkMmsMedia) {}

  private async ensureMmsPhoto(tx: Tx, content: BulkContent, live: boolean) {
    if (content.photoForPhone && content.photoId) {
      const photo = await tx.bulkNotificationPhoto.findUnique({ where: { id: content.photoId }, select: { bytes: true } });
      if (!photo) invalid('PHOTO_UNAVAILABLE');
      if (photo.bytes.byteLength + Buffer.byteLength(this.transport.messageForSms(content.sms!), 'utf8') > 5_000_000)
        invalid('BULK_MMS_TOO_LARGE');
      if (live && !this.mms.origin())
        throw new ServiceUnavailableException({ code: 'BULK_MMS_UNAVAILABLE', message: 'The public MMS media origin is not configured.' });
    }
  }

  private async ensureLiveChannels(tx: Tx, content: BulkContent, purpose: string | null) {
    await this.ensureMmsPhoto(tx, content, this.transport.production);
    if (!this.transport.production) return;
    if (content.sms && (!this.transport.ready('SMS')))
      throw new ServiceUnavailableException({ code: 'BULK_SMS_UNAVAILABLE', message: 'Bulk SMS is unavailable.' });
    if (content.email && purpose === 'PROMOTION' && !await bulkPromotionAddress(tx))
      throw new ServiceUnavailableException({ code: 'BULK_PROMO_ADDRESS_REQUIRED', message: 'The company postal address is required for promotional email.' });
    if (content.email && (!this.transport.ready('EMAIL') || !this.transport.emailLimit()))
      throw new ServiceUnavailableException({ code: 'BULK_EMAIL_UNAVAILABLE', message: 'Bulk email is unavailable.' });
    if (content.sms && this.transport.messageForSms(content.sms).length > 1600) invalid('BULK_SMS_TOO_LONG');
  }

  // Re-evaluate after a write conflict. No callback in these transactions calls a transport.
  private async atomic<T>(work: (tx: Tx) => Promise<T>, retryUnique = false): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.$transaction(work, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 15000, timeout: 120000,
        });
      } catch (e) {
        const rawDeadlock = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2010' &&
          ['1213', '1205'].includes(String(e.meta?.code));
        if (attempt >= 3 || !(prismaError(e, 'P2034') || rawDeadlock || (retryUnique && prismaError(e, 'P2002')))) throw e;
      }
    }
  }

  async overview(actorId: number, draftPage?: string, historyPage?: string) {
    const [labels, pending, sent, email, servicePhone, promotionPhone] = await Promise.all([
      this.db.bulkNotificationLabel.findMany({ select: labelFields, orderBy: { name: 'asc' } }),
      this.db.bulkNotificationDraft.findMany({ where: { confirmedAt: null }, select: listFields,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], skip: offset(draftPage), take: pageSize + 1 }),
      this.db.bulkNotificationDraft.findMany({ where: { confirmedAt: { not: null } },
        select: { ...listFields, confirmedAt: true, confirmedSummary: true, content: true },
        orderBy: [{ confirmedAt: 'desc' }, { id: 'desc' }], skip: offset(historyPage), take: pageSize + 1 }),
      ownBulkTestDestination(this.db, actorId, 'EMAIL'), ownBulkTestDestination(this.db, actorId, 'SMS', 'SERVICE'),
      ownBulkTestDestination(this.db, actorId, 'SMS', 'PROMOTION'),
    ]);
    return { simulation: !this.transport.production, labels, drafts: pending.slice(0, pageSize), hasMoreDrafts: pending.length > pageSize,
      history: sent.slice(0, pageSize).map(({ content, confirmedSummary, ...row }) => ({
        ...row, channels: displayChannels(content as ArchivedContent, (content as ArchivedContent).photoDelivery !== 'EMAIL_ONLY'), summary: confirmedSummary, simulated: (content as ArchivedContent).deliveryMode !== "LIVE",
      })), hasMoreHistory: sent.length > pageSize,
      self: { email, phone: servicePhone ?? promotionPhone, phoneAvailable: { SERVICE: !!servicePhone, PROMOTION: !!promotionPhone } } };
  }

  async createLabel(actorId: number, body: unknown) {
    const { name } = fields(body, ['name']);
    try {
      return await this.db.bulkNotificationLabel.create({
        data: { name: labelName(name), createdById: actorId, updatedById: actorId }, select: labelFields,
      });
    } catch (e) { if (prismaError(e, 'P2002')) throw conflict('LABEL_EXISTS'); throw e; }
  }

  async editLabel(actorId: number, id: number, body: unknown) {
    const input = fields(body, ['name', 'active']);
    if (!Object.keys(input).length || (input.active !== undefined && typeof input.active !== 'boolean')) invalid('INVALID_LABEL');
    try {
      return await this.db.bulkNotificationLabel.update({ where: { id: integer(id, 1) },
        data: { updatedById: actorId, name: input.name === undefined ? undefined : labelName(input.name), active: input.active as boolean | undefined },
        select: labelFields });
    } catch (e) {
      if (prismaError(e, 'P2025')) throw new NotFoundException();
      if (prismaError(e, 'P2002')) throw conflict('LABEL_EXISTS');
      throw e;
    }
  }

  search(body: unknown) {
    const { role, q, after } = fields(body, ['role', 'q', 'after']);
    return searchBulkUsers(this.db, role, q, after);
  }

  async preview(body: unknown) {
    const raw = fields(body, ['draft']);
    const draft = draftInput(raw.draft);
    const purpose = requiredPurpose(draft.purpose);
    const enabled = channels(draft.content);
    if (!enabled.length) invalid('CHANNEL_REQUIRED');
    await requirePhoto(this.db, draft.content.photoId);
    return (await resolveBulkAudience(this.db, draft.audience, purpose, enabled)).summary;
  }

  async getDraft(rawId: string) {
    const row = await this.db.bulkNotificationDraft.findFirst({ where: { id: uuid(rawId), confirmedAt: null } });
    if (!row) throw new NotFoundException();
    return draftResponse(this.db, row);
  }

  deleteDraft(rawId: string, body: unknown) {
    const id = uuid(rawId), revision = integer(fields(body, ['revision']).revision, 1);
    return this.atomic(async tx => {
      const row = await lockedDraft(tx, id);
      if (row.confirmedAt) throw conflict('ALREADY_CONFIRMED');
      if (row.revision !== revision) throw conflict('STALE_DRAFT');
      // The draft's pending review and recipient snapshot are removed by the existing foreign keys.
      await tx.bulkNotificationDraft.delete({ where: { id } });
    });
  }

  async historicalContent(rawId: string) {
    const id = uuid(rawId);
    const row = await this.db.bulkNotificationDraft.findFirst({
      where: { id, confirmedAt: { not: null } }, select: { content: true },
    });
    if (!row) throw new NotFoundException();
    const { email, sms, photoId, photoForPhone } = row.content as ArchivedContent;
    const content = { email, sms, photoId, ...(photoForPhone ? { photoForPhone } : {}) };
    if ((row.content as ArchivedContent).deliveryMode !== "LIVE") return { content };
    const byStatus = await this.db.bulkNotificationDelivery.groupBy({ where: { draftId: id },
      by: ['channel', 'status'], _count: { _all: true } });
    return { content, delivery: byStatus.map(item => ({ channel: item.channel, status: item.status, count: item._count._all })) };
  }

  save(actorId: number, body: unknown) {
    const raw = fields(body, ['id', 'revision', 'draft']);
    const id = uuid(raw.id), revision = integer(raw.revision, 0), draft = draftInput(raw.draft);
    const data = { title: draft.title, labelId: draft.labelId, purpose: draft.purpose,
      audience: json(draft.audience), content: json(draft.content), updatedById: actorId };
    return this.atomic(async tx => {
      const existing = revision === 0 ? await tx.bulkNotificationDraft.findUnique({ where: { id } }) : await lockedDraft(tx, id);
      if (existing?.confirmedAt) throw conflict('ALREADY_CONFIRMED');
      if (existing && isDeepStrictEqual(fromRow(existing), draft)) return draftResponse(tx, existing);
      if (existing && revision !== existing.revision) throw conflict('STALE_DRAFT');
      await references(tx, draft, existing?.labelId);
      if (!existing) {
        const created = await tx.bulkNotificationDraft.create({ data: { id, createdById: actorId, ...data } });
        return draftResponse(tx, created);
      }
      await tx.bulkNotificationReview.deleteMany({ where: { draftId: id } });
      const updated = await tx.bulkNotificationDraft.update({ where: { id }, data: { ...data, revision: { increment: 1 } } });
      return draftResponse(tx, updated);
    }, true);
  }

  review(actorId: number, rawId: string, body: unknown) {
    const id = uuid(rawId), revision = integer(fields(body, ['revision']).revision, 1);
    return this.atomic(async tx => {
      const row = await lockedDraft(tx, id);
      if (row.confirmedAt) throw conflict('ALREADY_CONFIRMED');
      if (row.revision !== revision) throw conflict('STALE_DRAFT');
      const draft = fromRow(row, true);
      await requirePhoto(tx, draft.content.photoId);
      await this.ensureLiveChannels(tx, draft.content, draft.purpose);
      const result = await resolveBulkAudience(tx, draft.audience, requiredPurpose(draft.purpose), channels(draft.content));
      const prior = await tx.bulkNotificationReview.findUnique({ where: { draftId: id },
        include: { recipients: { select: { destinationToken: true, userId: true } } } });
      if (prior && prior.revision === revision && isDeepStrictEqual(result.summary, prior.summary) &&
        prior.recipients.length === result.eligible.length) {
        const owners = new Map(prior.recipients.map(r => [r.destinationToken, r.userId]));
        if (result.eligible.every(r => owners.get(destinationToken(prior.tokenKey, r)) === r.userId))
          return { reviewId: prior.id, revision, summary: result.summary };
      }
      if (prior) await tx.bulkNotificationReview.delete({ where: { id: prior.id } });
      const reviewId = randomUUID(), tokenKey = randomBytes(32).toString('hex');
      await tx.bulkNotificationReview.create({ data: { id: reviewId, draftId: id, revision, reviewedById: actorId,
        tokenKey, summary: json(result.summary) } });
      for (let i = 0; i < result.eligible.length; i += 500) {
        await tx.bulkNotificationRecipient.createMany({ data: result.eligible.slice(i, i + 500).map(r => ({
          reviewId, channel: r.channel, destinationToken: destinationToken(tokenKey, r), userId: r.userId,
        })) });
      }
      return { reviewId, revision, summary: result.summary };
    });
  }

  confirm(actorId: number, rawId: string, body: unknown) {
    const raw = fields(body, ['reviewId', 'revision', 'confirmed', 'simulation']);
    if (raw.confirmed !== true) invalid('CONFIRMATION_REQUIRED');
    const id = uuid(rawId), reviewId = uuid(raw.reviewId), revision = integer(raw.revision, 1);
    return this.atomic(async tx => {
      const row = await lockedDraft(tx, id);
      const review = await tx.bulkNotificationReview.findUnique({ where: { draftId: id } });
      if (row.revision !== revision || review?.id !== reviewId || review.revision !== revision) throw conflict('STALE_REVIEW');
      if (row.confirmedAt) return { id, confirmedAt: row.confirmedAt, summary: row.confirmedSummary, simulated: (row.content as ArchivedContent).deliveryMode !== "LIVE" };
      const live = this.transport.production;
      if (live ? raw.simulation !== false : raw.simulation === false) throw conflict('DELIVERY_MODE_CHANGED');
      const draft = fromRow(row, true);
      await requirePhoto(tx, draft.content.photoId);
      const reviewed = await tx.bulkNotificationRecipient.findMany({ where: { reviewId },
        select: { destinationToken: true, userId: true } });
      const owners = new Map(reviewed.map(r => [r.destinationToken, r.userId]));
      const result = await resolveBulkAudience(tx, draft.audience, requiredPurpose(draft.purpose), channels(draft.content),
        r => owners.get(destinationToken(review.tokenKey, r)) === r.userId, owners.values());
      await this.ensureLiveChannels(tx, draft.content, draft.purpose);
      if (live && !result.eligible.length) throw conflict('BULK_NO_RECIPIENTS');
      const confirmedAt = new Date();
      if (live) {
        for (let i = 0; i < result.eligible.length; i += 500) {
          await tx.bulkNotificationDelivery.createMany({ data: result.eligible.slice(i, i + 500).map(r => ({
            id: randomUUID(), draftId: id, channel: r.channel, userId: r.userId,
            destinationToken: destinationToken(review.tokenKey, r),
          })) });
        }
      } else for (const channel of channels(draft.content)) {
        const tokens = result.eligible.filter(r => r.channel === channel).map(r => destinationToken(review.tokenKey, r));
        for (let i = 0; i < tokens.length; i += 500) {
          const chunk = tokens.slice(i, i + 500);
          const marked = await tx.bulkNotificationRecipient.updateMany({
            where: { reviewId, channel, simulatedAt: null, destinationToken: { in: chunk } }, data: { simulatedAt: confirmedAt },
          });
          if (marked.count !== chunk.length) throw conflict('STALE_REVIEW');
        }
      }
      await tx.bulkNotificationDraft.update({ where: { id },
        data: { confirmedAt, confirmedById: actorId, confirmedSummary: json(result.summary),
          content: json({ ...draft.content, photoDelivery: "EMAIL_ONLY", ...(live ? { deliveryMode: "LIVE" } : {}) }) } });
      return { id, confirmedAt, summary: result.summary, simulated: !live };
    });
  }

  test(actorId: number, body: unknown) {
    const raw = fields(body, ['requestKey', 'content', 'purpose', 'confirmed']);
    if (raw.confirmed !== true) invalid('CONFIRMATION_REQUIRED');
    const requestKey = uuid(raw.requestKey), purpose = requiredPurpose(raw.purpose);
    const content = normalizeBulkContent(raw.content, true);
    const fingerprint = createHash('sha256').update(JSON.stringify({ purpose, content })).digest('hex');
    const response = { simulated: true, content: markBulkTest(content), channels: displayChannels(content) };
    return this.atomic(async tx => {
      const prior = await tx.bulkNotificationSelfTest.findUnique({ where: { actorId_requestKey: { actorId, requestKey } } });
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw conflict('TEST_KEY_REUSED');
        return response;
      }
      await requirePhoto(tx, content.photoId);
      await this.ensureMmsPhoto(tx, content, false);
      for (const channel of channels(content)) {
        if (!await ownBulkTestDestination(tx, actorId, channel, purpose)) throw conflict('TEST_DESTINATION_UNAVAILABLE');
      }
      await tx.bulkNotificationSelfTest.create({ data: { actorId, requestKey, fingerprint } });
      return response;
    }, true);
  }
}
