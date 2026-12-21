// @/payments/dto/create-checkout-session.dto.ts
import { ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray, IsUUID, IsBoolean, IsNumber, IsEnum, IsInt, IsOptional, Matches, Min } from 'class-validator';
import { PaymentType } from '@prisma/client';

export class CreateCheckoutSessionDto {
  @IsOptional()
  @IsBoolean()
  applyAccountCredit?: boolean;

  @IsOptional()
  @Matches(/^[0-9a-f]{64}$/)
  confirmation?: string;

  @IsOptional()
  @IsUUID()
  fulfillmentRevision?: string;

  @IsInt()
  @Min(1)
  estimateId: number;

  @IsOptional()
  @IsEnum(PaymentType)
  type?: PaymentType;

  @IsOptional()
  @IsInt()
  @Min(1)
  sequence?: number;

  @IsOptional()
  @IsUUID()
  checkoutRef?: string;

  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  sequences?: number[];

  @IsOptional()
  @IsBoolean()
  payFullBalance?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  expectedBalance?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  customAmount?: number;

  @IsOptional()
  @IsBoolean()
  installationDepositTermsAccepted?: boolean;

  @IsOptional()
  @IsBoolean()
  cityFeeAccepted?: boolean;

  @IsOptional()
  @IsBoolean()
  materialAccepted?: boolean;
}

export class PreviewPaymentDto extends CreateCheckoutSessionDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  resumeSequence?: number;

  @IsOptional()
  @IsBoolean()
  manual?: boolean;
}
