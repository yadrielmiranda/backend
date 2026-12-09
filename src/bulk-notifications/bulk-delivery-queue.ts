import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createHmac } from 'node:crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { SmsConsentService } from '@/sms/sms-consent.service';
import { bulkRoles, parseBulkAudience, resolveBulkAudience, type BulkAudience, type BulkChannel, type BulkPurpose, type BulkRecipient } from './bulk-audience';
import { BulkMmsMedia } from './bulk-mms-media';
import { normalizeBulkContent, type BulkContent } from './bulk-content';
import { BulkLiveTransport, bulkPromotionAddress, type BulkOutcome } from './bulk-live-transport';

export function destinationToken(key: string, recipient: BulkRecipient) {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(recipient.channel + '\0' + recipient.destination).digest('hex');
}
const age = 72 * 60 * 60_000;
const interval = 10_000;

@Injectable()
export class BulkDeliveryQueue {
  private readonly logger = new Logger(BulkDeliveryQueue.name);
  private processing = false;

  constructor(private readonly db: PrismaService, private readonly transport: BulkLiveTransport, private readonly consent: SmsConsentService, private readonly mms: BulkMmsMedia) {}

  @Interval(interval)
  async processPending() {
    if (!this.transport.production || this.processing) return;
    this.processing = true;
    try {
      const now = new Date();
      const queue = this.db.bulkNotificationDelivery;
      await queue.updateMany({ where: { status: 'SENDING', attemptedAt: { lt: new Date(+now - 10 * 60_000) } },
        data: { status: 'UNKNOWN', errorCode: 'INTERRUPTED_ATTEMPT' } });
      await queue.updateMany({ where: { status: 'PENDING', createdAt: { lt: new Date(+now - age) } },
        data: { status: 'SKIPPED', errorCode: 'EXPIRED' } });
      const results = await Promise.allSettled([
        this.processChannel('EMAIL', now),
        this.processChannel('SMS', now),
        this.pollSms(now),
      ]);
      if (results.some(result => result.status === 'rejected')) this.logger.error('Could not complete a bulk notification queue operation.');
    } catch { this.logger.error('Could not process the bulk notification queue.'); }
    finally { this.processing = false; }
  }

  private async processChannel(channel: BulkChannel, now: Date) {
    if (!this.transport.ready(channel)) return;
    const cap = channel === 'EMAIL' ? this.transport.emailLimit() : undefined;
    if (cap === 0) return;
    if (!await this.db.bulkNotificationDelivery.findFirst({ where: { channel, status: 'PENDING' }, select: { id: true } })) return;
    const entry = await this.db.$transaction(async tx => {
      // The durable slot serializes claims per channel across processes. Mail
      // gets a separate rolling budget and queue from operational notifications.
      const slot = await tx.bulkNotificationDispatchSlot.updateMany({ where: { channel, availableAt: { lte: now } },
        data: { availableAt: new Date(+now + (channel === 'EMAIL' ? 30_000 : interval)) } });
      if (!slot.count) return null;
      if (cap != null && await tx.bulkNotificationDelivery.count({
        where: { channel, attemptedAt: { gt: new Date(+now - 24 * 60 * 60_000) } },
      }) >= cap) return null;
      const next = await tx.bulkNotificationDelivery.findFirst({
        where: { channel, status: 'PENDING', draft: { confirmedAt: { not: null } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: { draft: { select: { purpose: true, content: true, audience: true, review: { select: { tokenKey: true } } } } },
      });
      if (!next) return null;
      const claim = await tx.bulkNotificationDelivery.updateMany({ where: { id: next.id, status: 'PENDING' },
        data: { status: 'SENDING', attemptedAt: now } });
      return claim.count ? next : null;
    }, { isolationLevel: 'ReadCommitted' });
    if (!entry) return;
    const finish = (result: BulkOutcome) => this.db.bulkNotificationDelivery.updateMany({
      where: { id: entry.id, status: 'SENDING' },
      data: { status: result.status, errorCode: result.errorCode ?? null, providerSid: result.providerSid ?? null,
        nextCheckAt: channel === 'SMS' && result.providerSid && ['ACCEPTED', 'UNKNOWN'].includes(result.status) ? new Date(Date.now() + 2 * 60_000) : null },
    });
    const purpose = entry.draft.purpose;
    const snapshot = entry.draft.review;
    if (!snapshot || (purpose !== 'SERVICE' && purpose !== 'PROMOTION')) {
      await finish({ status: 'SKIPPED', errorCode: 'UNAVAILABLE_SNAPSHOT' }); return;
    }
    const promotionAddress = channel === 'EMAIL' && purpose === 'PROMOTION' ? await bulkPromotionAddress(this.db) : null;
    if (channel === 'EMAIL' && purpose === 'PROMOTION' && !promotionAddress) {
      await finish({ status: 'SKIPPED', errorCode: 'PROMO_ADDRESS_REQUIRED' }); return;
    }
    let content: BulkContent, audience: BulkAudience;
    try {
      const { email, sms, photoId, photoForPhone, deliveryMode } = entry.draft.content as BulkContent & { deliveryMode?: string };
      if (deliveryMode !== "LIVE") throw new Error("Invalid delivery mode");
      content = normalizeBulkContent({ email, sms, photoId, photoForPhone }, true);
      audience = parseBulkAudience(entry.draft.audience);
    } catch {
      await finish({ status: 'SKIPPED', errorCode: 'UNAVAILABLE_CONTENT' }); return;
    }
    let photo: Buffer | undefined;
    if (channel === 'EMAIL' && content.photoId) {
      const file = await this.db.bulkNotificationPhoto.findUnique({ where: { id: content.photoId }, select: { bytes: true } });
      if (!file) { await finish({ status: 'SKIPPED', errorCode: 'PHOTO_UNAVAILABLE' }); return; }
      photo = Buffer.from(file.bytes);
    }
    // Never substitute another address or phone after review. Reload the selected
    // account and current consent just before calling the transport.
    const narrowed = Object.fromEntries(bulkRoles.map(role => {
      const selection = audience[role];
      return [role, selection.mode === 'ALL' || (selection.mode === 'SELECTED' && selection.userIds.includes(entry.userId))
        ? { mode: 'SELECTED', userIds: [entry.userId] } : { mode: 'NONE', userIds: [] }];
    })) as BulkAudience;
    const check = await resolveBulkAudience(this.db, narrowed, purpose as BulkPurpose, [channel],
      rec => destinationToken(snapshot.tokenKey, rec) === entry.destinationToken);
    const recipient = check.eligible[0];
    if (!recipient) {
      await finish({ status: 'SKIPPED', errorCode: Object.keys(check.summary.channels[channel]?.reasons ?? {})[0] ?? 'NO_LONGER_ELIGIBLE' });
      return;
    }
    const mediaUrl = channel === 'SMS' && content.photoForPhone && content.photoId
      ? this.mms.url(entry.draftId, content.photoId, snapshot.tokenKey, now) : undefined;
    if (channel === 'SMS' && content.photoForPhone && !mediaUrl) {
      await finish({ status: 'SKIPPED', errorCode: 'MMS_UNAVAILABLE' }); return;
    }
    const result = channel === 'EMAIL' && content.email ? await this.transport.email(recipient.destination, content.email, photo, promotionAddress ?? undefined)
      : channel === 'SMS' && content.sms ? await this.transport.sms(recipient.destination, content.sms, mediaUrl)
      : { status: 'SKIPPED' as const, errorCode: 'CHANNEL_MISMATCH' };
    await finish(result);
    if (channel === 'SMS' && result.errorCode === '21610') await this.consent.recordProviderChoice(recipient.destination, null, 'STOP');
  }

  private async pollSms(now: Date) {
    if (!this.transport.ready('SMS')) return;
    const q = this.db.bulkNotificationDelivery;
    const pending = await q.findMany({ where: { channel: 'SMS', status: { in: ['ACCEPTED', 'UNKNOWN'] }, nextCheckAt: { lte: now },
      providerSid: { not: null } }, take: 10, orderBy: { nextCheckAt: 'asc' },
      select: { id: true, attemptedAt: true, providerSid: true, status: true } });
    for (const next of pending) {
      const expired = +now - +(next.attemptedAt ?? now) > 48 * 60 * 60_000;
      const claimed = await q.updateMany({ where: { id: next.id, status: next.status, nextCheckAt: { lte: now } },
        data: { nextCheckAt: expired ? null : new Date(+now + 15 * 60_000) } });
      if (expired || !claimed.count) continue;
      const final = await this.transport.smsStatus(next.providerSid!);
      if (final) await q.updateMany({ where: { id: next.id, status: next.status },
        data: { status: final.status, errorCode: final.errorCode ?? null, nextCheckAt: null } });
    }
  }
}
