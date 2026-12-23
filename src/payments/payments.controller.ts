import { ReviewRefundDto } from './dto/review-refund.dto';
import { TransferCreditDto, RefundCreditDto, ResolveCreditRefundDto } from './dto/order-credit.dto';
// @/payments/payments.controller.ts
import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseInterceptors,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { PaymentsService } from './payments.service';
import { CreateCheckoutSessionDto, PreviewPaymentDto } from './dto/create-checkout-session.dto';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { Public } from '@/auth/public.decorator';
import { Roles } from '@/auth/roles.decorator';
import { CreatePublicCheckoutSessionDto } from './dto/create-public-checkout-session.dto';
import { RecordManualPaymentDto } from './dto/record-manual-payment.dto';
import { InstallationPricingInterceptor } from '@/installation/installation-pricing.interceptor';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('account-credit')
  @Roles('client', 'dealer', 'admin')
  ownCredit(@Req() req: Request) {
    return this.payments.readCredit(req.user as AuthUser);
  }

  @Get('estimates/:estimateId/credit')
  @Roles('client', 'dealer', 'admin')
  estimateCredit(@Param('estimateId', ParseIntPipe) id: number, @Req() req: Request) {
    return this.payments.readCredit(req.user as AuthUser, id);
  }

  @Post('estimates/:estimateId/credit/transfer')
  @Roles('admin')
  transferCredit(@Param('estimateId', ParseIntPipe) id: number, @Body() dto: TransferCreditDto, @Req() req: Request) {
    return this.payments.transferCredit(req.user as AuthUser, id, dto);
  }

  @Post('estimates/:estimateId/credit/refund')
  @Roles('admin')
  refundCredit(@Param('estimateId', ParseIntPipe) id: number, @Body() dto: RefundCreditDto, @Req() req: Request) {
    return this.payments.refundCredit(req.user as AuthUser, id, dto);
  }

  @Post('estimates/:estimateId/credit/refunds/:requestId/check')
  @Roles('admin')
  checkCreditRefund(@Param('estimateId', ParseIntPipe) id: number,
    @Param('requestId', ParseUUIDPipe) requestId: string, @Req() req: Request) {
    return this.payments.reviewCreditRefund(req.user as AuthUser, id, requestId);
  }

  @Post('estimates/:estimateId/credit/refunds/:requestId/resolve')
  @Roles('admin')
  resolveCreditRefund(@Param('estimateId', ParseIntPipe) id: number,
    @Param('requestId', ParseUUIDPipe) requestId: string, @Body() dto: ResolveCreditRefundDto, @Req() req: Request) {
    return this.payments.reviewCreditRefund(req.user as AuthUser, id, requestId, dto);
  }

  @Roles('admin', 'dealer')
  @UseInterceptors(InstallationPricingInterceptor)
  @Post('installations/:jobId/accept-dealer-measurements')
  acceptDealerMeasurements(
    @Param('jobId', ParseIntPipe) jobId: number,
    @Req() req: Request,
  ) {
    return this.payments.acceptDealerMeasurements(jobId, req.user as AuthUser);
  }

  @Roles('admin')
  @Post('estimates/:estimateId/approve-order')
  approveOrder(@Param('estimateId', ParseIntPipe) estimateId: number, @Req() req: Request) {
    return this.payments.approveOrder(estimateId, req.user as AuthUser);
  }

  @Public()
  @Get('public/:token/context')
  getPublicPaymentContext(@Param('token') token: string) {
    return this.payments.getPublicPaymentContext(token);
  }

  @Public()
  @Post('public/:token/preview')
  previewPublicPayment(@Param('token') token: string, @Body() dto: CreatePublicCheckoutSessionDto) {
    return this.payments.previewPublicPayment({
      token, items: dto.items, customAmount: dto.customAmount, expectedBalance: dto.expectedBalance,
    });
  }

  @Public()
  @Post('public/:token/checkout-session')
  createPublicCheckoutSession(
    @Param('token') token: string,
    @Body() dto: CreatePublicCheckoutSessionDto,
  ) {
    return this.payments.createCheckoutSessionForPublicToken({
      token,
      confirmation: dto.confirmation,
      fulfillmentRevision: dto.fulfillmentRevision,
      type: dto.type,
      sequence: dto.sequence,
      items: dto.items,
      installationDepositTermsAccepted: dto.installationDepositTermsAccepted,
      cityFeeAccepted: dto.cityFeeAccepted,
      agreementId: dto.agreementId,
      sequences: dto.sequences,
      payFullBalance: dto.payFullBalance,
      expectedBalance: dto.expectedBalance,
      customAmount: dto.customAmount,
    });
  }

  @Public()
  @Post('public/:token/checkout-session/cancel')
  cancelPublicCheckoutSession(
    @Param('token') token: string,
    @Body() dto: CreatePublicCheckoutSessionDto,
  ) {
    return this.payments.cancelCheckoutSessionForPublicToken({
      token,
      type: dto.type,
      sequence: dto.sequence,
      checkoutRef: dto.checkoutRef,
    });
  }

  @Post('manual')
  @Roles('admin', 'dealer')
  recordManualPayment(
    @Body() dto: RecordManualPaymentDto,
    @Req() req: Request,
  ) {
    return this.payments.recordManualPayment({
      ...dto,
      actor: req.user as AuthUser,
    });
  }

  @Post('preview')
  previewPayment(@Body() dto: PreviewPaymentDto, @Req() req: Request) {
    return this.payments.previewPayment({
      estimateId: dto.estimateId, type: dto.type, sequence: dto.sequence, sequences: dto.sequences,
      payFullBalance: dto.payFullBalance, customAmount: dto.customAmount, expectedBalance: dto.expectedBalance,
      manual: dto.manual, resumeSequence: dto.resumeSequence, user: req.user as AuthUser,
      applyAccountCredit: dto.applyAccountCredit,
    });
  }

  // requiere login (guards globales ya aplican)
  @Post('checkout-session')
  async createCheckoutSession(
    @Body() dto: CreateCheckoutSessionDto,
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    return this.payments.createCheckoutSessionForEstimate({
      applyAccountCredit: dto.applyAccountCredit,
      estimateId: dto.estimateId,
      confirmation: dto.confirmation,
      fulfillmentRevision: dto.fulfillmentRevision,
      type: dto.type,
      sequence: dto.sequence,
      installationDepositTermsAccepted: dto.installationDepositTermsAccepted,
      cityFeeAccepted: dto.cityFeeAccepted,
      materialAccepted: dto.materialAccepted,
      sequences: dto.sequences,
      payFullBalance: dto.payFullBalance,
      expectedBalance: dto.expectedBalance,
      customAmount: dto.customAmount,
      user,
    });
  }

  @Post('checkout-session/cancel')
  async cancelCheckoutSession(
    @Body() dto: CreateCheckoutSessionDto,
    @Req() req: Request,
  ) {
    const user = req.user as AuthUser;

    return this.payments.cancelCheckoutSessionForEstimate({
      estimateId: dto.estimateId,
      type: dto.type,
      sequence: dto.sequence,
      checkoutRef: dto.checkoutRef,
      user,
    });
  }

  @Get('estimates/:estimateId/history')
  history(@Param('estimateId', ParseIntPipe) estimateId: number, @Req() req: Request) {
    return this.payments.getPaymentHistory(estimateId, req.user as AuthUser);
  }

  @Roles('admin')
  @Post('estimates/:estimateId/sync-stripe')
  syncStripe(@Param('estimateId', ParseIntPipe) estimateId: number, @Req() req: Request) {
    return this.payments.synchronizeEstimatePayments(estimateId, req.user as AuthUser);
  }

  @Roles('admin')
  @Post('estimates/:estimateId/refunds/:refundId/review')
  reviewRefund(@Param('estimateId', ParseIntPipe) estimateId: number, @Param('refundId') refundId: string,
    @Body() dto: ReviewRefundDto, @Req() req: Request) {
    return this.payments.reviewRefund(estimateId, refundId, dto, req.user as AuthUser);
  }

  // Webhook PUBLIC
  @Public()
  @Post('webhook')
  async webhook(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('stripe-signature') signature: string | undefined,
    @Res() res: Response,
  ) {
    const rawBody = (req as any).rawBody as Buffer | undefined;
    if (!rawBody) return res.status(400).send('Missing raw body');
    if (!signature) return res.status(400).send('Missing stripe-signature');

    await this.payments.handleStripeWebhook(rawBody, signature);

    return res.status(200).json({ received: true });
  }
}
