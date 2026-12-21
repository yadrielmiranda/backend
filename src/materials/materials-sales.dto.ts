import { Type, Transform } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, Equals, IsArray, IsBoolean, IsDateString,
  IsEmail, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max,
  Matches, MaxLength, Min, MinLength, ValidateIf, ValidateNested,
} from 'class-validator';
import { PaymentMethod } from '@prisma/client';

export const materialTaxRatePattern = /^(?:100(?:\.0{1,2})?|\d{1,2}(?:\.\d{1,2})?)$/;

class MaterialQuantityDto {
  @Type(() => Number) @IsInt() @Min(1) presentationId: number;
  @Type(() => Number) @IsInt() @Min(1) @Max(1000000) quantity: number;
}

class QuotedPresentationDto extends MaterialQuantityDto {
  // Only for comparing a changed catalog against the prices last displayed.
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(9999999999.99) shownUnitPrice: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(9999999999.99) previousUnitPrice?: number;
}

export class MaterialQuoteDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100)
  @ValidateNested({ each: true }) @Type(() => QuotedPresentationDto) lines: QuotedPresentationDto[];
  @Matches(materialTaxRatePattern) shownTaxRate: string;
  @IsOptional() @Matches(materialTaxRatePattern) previousTaxRate?: string;
}

export class MaterialSaleLineDto extends MaterialQuantityDto {
  @ValidateIf((_, value) => value !== undefined) @Transform(({ obj, key }) => obj[key])
  @IsInt() @Min(1) @Max(999999999999) expectedUnitPriceCents?: number;
}

export class CustomerMaterialOrderDto {
  @IsUUID() requestKey: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100)
  @ValidateNested({ each: true }) @Type(() => MaterialSaleLineDto) lines: MaterialSaleLineDto[];

  // Allow omitted expectations only so older requests can replay saved results.
  // The service requires them for new sales after the idempotency lookup.
  @ValidateIf((_, value) => value !== undefined) @Transform(({ obj, key }) => obj[key])
  @Matches(materialTaxRatePattern) expectedTaxRate?: string;
  @ValidateIf((_, value) => value !== undefined) @Transform(({ obj, key }) => obj[key])
  @IsInt() @Min(1) @Max(999999999999) expectedTotalCents?: number;
}

export class CreateMaterialSaleDto extends CustomerMaterialOrderDto {
  @Type(() => Number) @IsInt() @Min(1) storeId: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) customerUserId?: number;
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @ValidateIf(dto => dto.customerUserId == null || dto.customerName !== undefined)
  @IsString() @MinLength(1) @MaxLength(200) customerName?: string;
  @Transform(({ value }) => typeof value === 'string' ? value.trim().toLowerCase() : value)
  @IsOptional() @IsEmail() @MaxLength(200) customerEmail?: string;
  @IsOptional() @IsString() @MaxLength(40) customerPhone?: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

export class MaterialSaleActionDto {
  @IsUUID() requestKey: string;
}

export class MaterialRefundReviewDto {
  @IsIn(['KEEP_PRICE', 'REDUCE_PRICE']) decision: 'KEEP_PRICE' | 'REDUCE_PRICE';
  @IsString() @Matches(/^\d{1,10}\.\d{2}$/) expectedAmount: string;
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @MinLength(3) @MaxLength(1000) note: string;
}

export class MaterialManualPaymentDto extends MaterialSaleActionDto {
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) amount: number;
  @IsEnum(PaymentMethod) paymentMethod: PaymentMethod;
  @IsBoolean() @Equals(true) fundsVerified: true;
  @IsOptional() @IsString() @MaxLength(200) reference?: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @IsOptional() @IsDateString() paidAt?: string;
}
