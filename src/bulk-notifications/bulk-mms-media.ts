import { Controller, Get, Injectable, NotFoundException, Param, Query, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import { Public } from '@/auth/public.decorator';
import { PrismaService } from '@/prisma/prisma.service';
import type { BulkContent } from './bulk-content';

const lifetime = 96 * 60 * 60;
const signature = (key: string, draft: string, photo: string, exp: number) =>
  createHmac('sha256', Buffer.from(key, 'hex'))
    .update(['bulk-mms-v1', draft, photo, exp].join(':')).digest();

@Injectable()
export class BulkMmsMedia {
  constructor(private readonly config: ConfigService) {}

  origin() {
    try {
      const url = new URL(this.config.get<string>('BULK_MMS_PUBLIC_ORIGIN')?.trim() ?? '');
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
          url.pathname === '/' && !url.search && !url.hash &&
          /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname) &&
          !/\.(?:local|localhost|lan|internal|test|home|arpa|onion)$/i.test(url.hostname)) return url.origin;
    } catch { /* No public delivery URL is configured. */ }
    return null;
  }

  url(draft: string, photo: string, key: string, now = new Date()) {
    const origin = this.origin();
    if (!origin || !isUUID(draft, '4') || !isUUID(photo, '4') || !/^[a-f0-9]{64}$/.test(key)) return undefined;
    const exp = Math.floor(+now / 1000) + lifetime;
    return origin + '/api/bulk-mms-media/' + draft + '/' + photo + '?exp=' + exp + '&sig=' +
      signature(key, draft, photo, exp).toString('hex');
  }

  authorized(draft: string, photo: string, key: string, exp: number, sig: string) {
    return /^[a-f0-9]{64}$/.test(key) && /^[a-f0-9]{64}$/.test(sig) &&
      timingSafeEqual(signature(key, draft, photo, exp), Buffer.from(sig, 'hex'));
  }
}

// Twilio fetches only the signed JPEG belonging to a confirmed live MMS; the
// original preview/upload endpoints remain admin-only. Express also handles HEAD.
@Controller('bulk-mms-media')
export class BulkMmsMediaController {
  constructor(private readonly db: PrismaService, private readonly media: BulkMmsMedia) {}

  @Public()
  @Get(':draft/:photo')
  async read(@Param('draft') draft: string, @Param('photo') photo: string,
    @Query('exp') expiry: string, @Query('sig') sig: string, @Res() res: Response) {
    res.set('Cache-Control', 'private, no-store');
    const now = Math.floor(Date.now() / 1000), exp = Number(expiry);
    if (!isUUID(draft, '4') || !isUUID(photo, '4') || typeof expiry !== 'string' || !/^\d{10}$/.test(expiry) ||
        typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig) || exp <= now || exp > now + lifetime)
      throw new NotFoundException();
    const row = await this.db.bulkNotificationDraft.findFirst({
      where: { id: draft, confirmedAt: { not: null } },
      select: { content: true, review: { select: { tokenKey: true } } },
    });
    const content = row?.content as (BulkContent & { deliveryMode?: string }) | undefined;
    if (!row?.review || content?.deliveryMode !== 'LIVE' || !content.sms ||
        content.photoForPhone !== true || content.photoId !== photo ||
        !this.media.authorized(draft, photo, row.review.tokenKey, exp, sig)) throw new NotFoundException();
    const file = await this.db.bulkNotificationPhoto.findUnique({ where: { id: photo }, select: { bytes: true } });
    if (!file) throw new NotFoundException();
    res.set({
      'Content-Type': 'image/jpeg', 'Content-Disposition': 'inline; filename="notification.jpg"',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    }).send(Buffer.from(file.bytes));
  }
}
