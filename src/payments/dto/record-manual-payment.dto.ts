import { ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray,
  Equals,
  IsBoolean, IsNumber,
  IsDateString,
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { PaymentMethod, PaymentType } from '@prisma/client';

// Keep the original JSON value even with enableImplicitConversion enabled.
const originalValue = ({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key];

export class ConfirmedManualPaymentItemDto {
  @Transform(originalValue)
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  sequence: number;

  @Transform(originalValue)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  amountCents: number;

  // A partial payment may cover only part of an accepted City Fee.
  @ValidateIf((_, value) => value !== undefined)
  @Transform(originalValue)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  cityFeeCents?: number;
}

export class RecordManualPaymentDto {
  @IsOptional()
  @IsUUID()
  fulfillmentRevision?: string;

  @IsInt()
  @Min(1)
  @Type(() => Number)
  estimateId: number;

  @IsEnum(PaymentType)
  type: PaymentType;

  @Transform(originalValue)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  confirmedAmountCents: number;

  @IsArray()
  @ArrayNotEmpty()
  @IsObject({ each: true })
  @ArrayUnique((item: ConfirmedManualPaymentItemDto) => item?.sequence)
  @ValidateNested({ each: true })
  @Type(() => ConfirmedManualPaymentItemDto)
  confirmedItems: ConfirmedManualPaymentItemDto[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  sequence?: number;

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

  @IsEnum(PaymentMethod)
  method: PaymentMethod;

  @Transform(originalValue)
  @IsBoolean()
  @Equals(true, {
    message: 'fundsVerified must confirm that the funds are already available.',
  })
  fundsVerified: true;

  @IsString()
  @MaxLength(150)
  @Transform(({ value }) => String(value ?? '').trim())
  reference: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Transform(({ value }) => String(value ?? '').trim())
  note?: string;

  @IsOptional()
  @IsDateString()
  paidAt?: string;

  @IsOptional()
  @IsBoolean()
  installationDepositTermsAccepted?: boolean;

  @IsOptional()
  @IsBoolean()
  cityFeeAccepted?: boolean;
}
