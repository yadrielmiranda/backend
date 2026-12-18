import { Transform, Type } from "class-transformer";
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";

export const MAX_EXTRA_CHARGE_QUANTITY = 99_999_999.9999;
export const MAX_EXTRA_CHARGE_AMOUNT = 9_999_999_999.99;

// Inspect the raw input before implicit number conversion loses precision or turns true into 1.
function amountInput(places: number) {
  return Transform(({ obj, key }) => {
    const raw: unknown = obj[key];
    if (typeof raw !== "number" && typeof raw !== "string") return NaN;
    const text = String(raw).trim();
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return NaN;
    const fraction = text.split(".")[1] ?? "";
    return fraction.replace(/0+$/, "").length <= places ? Number(text) : NaN;
  }, { toClassOnly: true });
}

export class OrderExtraChargeAmountsDto {
  @amountInput(4)
  @IsNumber()
  @Min(0.0001)
  @Max(MAX_EXTRA_CHARGE_QUANTITY)
  quantity: number;

  @amountInput(2)
  @IsNumber()
  @Min(0.01)
  @Max(MAX_EXTRA_CHARGE_AMOUNT)
  unitPrice: number;
}

export class PreviewOrderExtraChargeDto {
  @IsArray()
  @ArrayMinSize(1)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => OrderExtraChargeAmountsDto)
  lines: OrderExtraChargeAmountsDto[];
}

export class CreateOrderExtraChargeLineDto extends OrderExtraChargeAmountsDto {
  @IsString()
  @MaxLength(500)
  description: string;

  @IsOptional()
  @IsBoolean()
  taxable?: boolean;
}

export class CreateOrderExtraChargeDto {
  @IsArray()
  @ArrayMinSize(1)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => CreateOrderExtraChargeLineDto)
  lines: CreateOrderExtraChargeLineDto[];

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export enum OrderExtraChargeDecision {
  APPROVE = "APPROVE",
  REJECT = "REJECT",
}

export class RespondOrderExtraChargeDto {
  @IsEnum(OrderExtraChargeDecision)
  decision: OrderExtraChargeDecision;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}
