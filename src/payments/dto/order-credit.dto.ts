import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsInt, IsNumber, IsOptional,
  Equals, IsString, IsUUID, Length, Matches, MaxLength, Min, ValidateNested,
} from 'class-validator';

export class TransferCreditDto {
  @Matches(/^[0-9a-f]{64}$/) version: string;
  @IsString() @Matches(/\S/) @MaxLength(500) reason: string;
}

export class ResolveCreditRefundDto {
  @Matches(/^\d{13}\.[0-9a-f]{64}$/) verification: string;
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Length(3, 120) reason: unknown;
  // Do not let implicit Boolean conversion turn "false" into approval.
  @Equals(true) confirmed: unknown;
}

class CreditAllocation {
  @IsInt() @Min(1) receiptId: number;
  @IsUUID() @IsOptional() lotId?: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) amount: number;
}

export class RefundCreditDto extends TransferCreditDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100)
  @ValidateNested({ each: true }) @Type(() => CreditAllocation)
  allocations: CreditAllocation[];
  @IsOptional() @IsString() @MaxLength(500) manualReference?: string;
  @IsOptional() @IsBoolean() fundsReturned?: boolean;
}
