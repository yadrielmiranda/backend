import { Body, Controller, Delete, Get, Header, HttpCode, Module, Param, ParseIntPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { PrismaModule } from '@/prisma/prisma.module';
import { ConfigModule } from '@nestjs/config';
import { SmsConsentModule } from '@/sms/sms-consent.module';
import { BulkLiveTransport } from './bulk-live-transport';
import { BulkDeliveryQueue } from './bulk-delivery-queue';
import { BulkMmsMedia, BulkMmsMediaController } from './bulk-mms-media';
import { BulkMediaController } from './bulk-content-media.controller';
import { BulkNotificationsService } from './bulk-notifications.service';

type Request = { user: AuthUser };

@Controller('bulk-notifications')
@Roles('admin')
export class BulkNotificationsController {
  constructor(private readonly service: BulkNotificationsService) {}

  @Get('overview')
  @Header('Cache-Control', 'private, no-store')
  overview(@Req() req: Request, @Query('draftPage') drafts?: string, @Query('historyPage') history?: string) {
    return this.service.overview(req.user.id, drafts, history);
  }

  @Post('labels')
  createLabel(@Req() req: Request, @Body() body: unknown) { return this.service.createLabel(req.user.id, body); }

  @Patch('labels/:id')
  editLabel(@Req() req: Request, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    return this.service.editLabel(req.user.id, id, body);
  }

  @Post('users/search')
  search(@Body() body: unknown) { return this.service.search(body); }

  @Post('preview')
  preview(@Body() body: unknown) { return this.service.preview(body); }

  @Post('drafts')
  save(@Req() req: Request, @Body() body: unknown) { return this.service.save(req.user.id, body); }

  @Get('drafts/:id')
  @Header('Cache-Control', 'private, no-store')
  getDraft(@Param('id') id: string) { return this.service.getDraft(id); }

  @Delete('drafts/:id')
  @HttpCode(204)
  async deleteDraft(@Param('id') id: string, @Body() body: unknown) {
    await this.service.deleteDraft(id, body);
  }

  @Get('history/:id')
  @Header('Cache-Control', 'private, no-store')
  history(@Param('id') id: string) { return this.service.historicalContent(id); }

  @Post('drafts/:id/review')
  review(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.service.review(req.user.id, id, body);
  }

  @Post('drafts/:id/confirm')
  confirm(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.service.confirm(req.user.id, id, body);
  }

  @Post('test')
  test(@Req() req: Request, @Body() body: unknown) { return this.service.test(req.user.id, body); }
}

@Module({ imports: [PrismaModule, ConfigModule, SmsConsentModule],
  controllers: [BulkNotificationsController, BulkMediaController, BulkMmsMediaController],
  providers: [BulkNotificationsService, BulkLiveTransport, BulkDeliveryQueue, BulkMmsMedia] })
export class BulkNotificationsModule {}
