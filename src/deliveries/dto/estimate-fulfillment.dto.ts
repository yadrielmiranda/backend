import { Type } from 'class-transformer';
import { IsDefined, IsIn, IsObject, IsOptional, IsUUID, Matches, ValidateIf, ValidateNested } from 'class-validator';
import { AddressConfirmationAddressDto } from './address-confirmation.dto';

export class ClearEstimateFulfillmentDto {
  @IsDefined()
  @IsUUID()
  revision: string;
}

export class EstimateFulfillmentDto {
  @IsIn(['PICKUP', 'DELIVERY'])
  choice: 'PICKUP' | 'DELIVERY';

  @IsOptional()
  @IsUUID()
  revision?: string | null;

  @ValidateIf(dto => dto.choice === 'DELIVERY')
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => AddressConfirmationAddressDto)
  address?: AddressConfirmationAddressDto;

  @ValidateIf(dto => dto.choice === 'DELIVERY')
  @Matches(/^[a-f0-9]{64}$/)
  quoteKey?: string;
}
