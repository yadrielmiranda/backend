import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsInt, IsNumber, IsOptional,
  IsString, IsUUID, Matches, MaxLength, Min, ValidateNested,
} from 'class-validator';

export class TransferCreditDto {
  @Matches(/^[0-9a-f]{64}$/) version: string;
  @IsString() @Matches(/\S/) @MaxLength(500) reason: string;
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
