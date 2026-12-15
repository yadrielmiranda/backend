import { ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray,
  Equals,
  IsBoolean, IsNumber,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { PaymentMethod, PaymentType } from '@prisma/client';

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
