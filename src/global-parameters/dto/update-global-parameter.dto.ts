import { Transform } from 'class-transformer';
import { IsOptional, IsString, IsNumberString, ValidateIf } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateGlobalParameterDto {
  @ApiPropertyOptional({
    description: 'Stored value, expressed as a fraction for rates. Omit when sending percent.',
    example: '0.075',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsNumberString()
  value?: string;

  @ApiPropertyOptional({
    description: 'Exact percentage entered for SALES_TAX or CARD_SURCHARGE_PERCENT. Omit when sending value.',
    example: '7.50',
  })
  @Transform(({ obj, key }) => obj[key])
  @ValidateIf((_, value) => value !== undefined)
  @IsNumberString()
  percent?: string;

  @ApiPropertyOptional({
    description: 'An optional description of what this parameter is for.',
    example: 'Florida state sales tax + county surtax.',
  })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({
    description: 'The unit of the parameter, e.g., "%" or "USD".',
    example: '%',
  })
  @IsString()
  @IsOptional()
  unit?: string;
}
