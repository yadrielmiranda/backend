import {
  BadRequestException, Controller, Get, Header, NotFoundException, Param, ParseUUIDPipe, PayloadTooLargeException,
  Post, Req, Res, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { PrismaService } from '@/prisma/prisma.service';
import { prepareNoteAttachment } from '@/estimates/estimate-note-attachment-file';

const maxPhotoBytes = 5_000_000;

@Controller('bulk-notifications/media')
@Roles('admin')
export class BulkMediaController {
  constructor(private readonly db: PrismaService) {}

  @Post()
  @Header('Cache-Control', 'private, no-store')
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(), limits: { fileSize: maxPhotoBytes + 1, files: 1, fields: 0, parts: 2 },
  }))
  async upload(@UploadedFile() file: Express.Multer.File | undefined, @Req() req: { user: AuthUser }) {
    if (!file?.buffer?.length || file.buffer.toString('latin1', 0, 5) === '%PDF-')
      throw new BadRequestException('Choose a still JPEG, PNG or WebP photo.');
    if (file.buffer.length > maxPhotoBytes) throw new PayloadTooLargeException('The photo must be 5 MB or smaller.');
    let bytes: Buffer;
    try {
      // The portal's decoder checks the signature, bounds pixels, rejects animated images
      // and re-encodes to JPEG without the original metadata or filename.
      bytes = (await prepareNoteAttachment({ originalname: 'photo', buffer: file.buffer })).buffer;
    } catch { throw new BadRequestException('Choose a valid, still JPEG, PNG or WebP photo.'); }
    if (bytes.length > maxPhotoBytes) throw new PayloadTooLargeException('Choose a smaller photo.');
    return this.db.bulkNotificationPhoto.create({
      data: { id: randomUUID(), createdById: req.user.id, bytes: new Uint8Array(bytes) }, select: { id: true },
    });
  }

  @Get(':id')
  async read(@Param('id', new ParseUUIDPipe({ version: '4' })) id: string, @Res() res: Response) {
    const photo = await this.db.bulkNotificationPhoto.findUnique({ where: { id }, select: { bytes: true } });
    if (!photo) throw new NotFoundException();
    res.set({
      'Content-Type': 'image/jpeg', 'Content-Disposition': 'inline; filename="notification.jpg"',
      'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    }).send(Buffer.from(photo.bytes));
  }
}
