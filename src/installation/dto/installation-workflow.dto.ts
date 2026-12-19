import { InstallationAddressDto } from './installation-address.dto';
import { Equals } from 'class-validator';
import { PartialType } from '@nestjs/mapped-types';
import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsDefined,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  EstimateRevisionChangeReason,
  InstallationApprovalDecision,
  InstallationAppointmentType,
  InstallationLineOrigin,
  InstallationPermitStatus,
} from '@prisma/client';
import { CreatePieceDto } from '@/pieces/dto/create-piece.dto';

export class AddInstallationLineDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  serviceId: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  widthIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  heightIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.0001)
  areaSqFt?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  panelCount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  lengthIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  occurrences?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsEnum(InstallationLineOrigin)
  origin?: InstallationLineOrigin;
}

export class RequestInstallationDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => InstallationAddressDto)
  installationAddress: InstallationAddressDto;

  @Equals(true, { message: 'Confirm the installation address.' })
  installationAddressConfirmed: boolean;

  @IsDefined()
  @IsBoolean()
  permitRequested: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AddInstallationLineDto)
  selectedServices?: AddInstallationLineDto[];
}

export class UpdateInstallationRequestDto extends RequestInstallationDto {}

export class AddInstallationMeasurementDto {
  @IsString()
  @MaxLength(150)
  label: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  unitIndex?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  widthIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  heightIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  heightLeftIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  heightRightIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  legHeightIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  sashHeightIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  windowHeightIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  doorWidthIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  doorHeightIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  leftSideliteWidthIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  rightSideliteWidthIn?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  leftPanels?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  rightPanels?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  panelCount?: number;

  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsNumber({}, { each: true })
  @Min(0.001, { each: true })
  horizontalHeights?: number[];

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.001)
  lengthIn?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class UpdateInstallationMeasurementDto extends PartialType(
  AddInstallationMeasurementDto,
) {
  @IsOptional()
  @IsInt()
  @Min(1)
  quoteId?: number;
}

export class ProposeInstallationMeasurementPieceDto {
  // RESTORE es una operación explícita. El resultado guardado es UNCHANGED.
  @IsIn(['REPLACE', 'REMOVE', 'RESTORE'])
  action: 'REPLACE' | 'REMOVE' | 'RESTORE';

  @ValidateIf(dto => dto.action === 'RESTORE' || dto.quoteId !== undefined)
  @IsInt()
  @Min(1)
  quoteId?: number;

  @ValidateIf(dto => dto.action !== 'RESTORE' || dto.reason !== undefined)
  @IsEnum(EstimateRevisionChangeReason)
  reason?: EstimateRevisionChangeReason;

  @IsOptional()
  @ValidateNested()
  @Type(() => CreatePieceDto)
  piece?: CreatePieceDto;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class SubmitInstallationQuoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class InstallationApprovalDto {
  @IsEnum(InstallationApprovalDecision)
  decision: InstallationApprovalDecision;

  // Las pestañas anteriores a este cambio deben recibir el mismo 409 que una versión obsoleta.
  @Transform(({ obj, key }) => obj[key])
  @IsOptional()
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  reviewToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

export class ChangePermitResponsibilityDto {
  // Con conversión implícita, el texto "false" activaría un permiso de pago.
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  permitRequested: boolean;

  @Transform(({ obj, key }) => obj[key])
  @IsInt()
  @Min(1)
  expectedQuoteId: number;

  @Transform(({ obj, key }) => obj[key])
  @IsString()
  @Matches(/\S/)
  @MaxLength(120)
  reason: string;
}

export class UpdateInstallationPermitDto {
  @IsEnum(InstallationPermitStatus)
  status: InstallationPermitStatus;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  cityFee?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class ProposeInstallationAppointmentDto {
  @IsEnum(InstallationAppointmentType)
  type: InstallationAppointmentType;

  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ obj, key }) => obj[key])
  @IsInt()
  @Min(1)
  replaceAppointmentId?: number;

  @IsDateString()
  startsAt: string;

  @IsOptional()
  @IsDateString()
  endsAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export enum InstallationAppointmentResponse {
  ACCEPT = 'ACCEPT',
  REQUEST_RESCHEDULE = 'REQUEST_RESCHEDULE',
}

export class RespondInstallationAppointmentDto {
  @IsEnum(InstallationAppointmentResponse)
  response: InstallationAppointmentResponse;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

class InstallationDeliveryCancellationDto {
  @IsInt()
  @Min(1)
  deliveryId: number;

  @IsString()
  @Matches(/^\d{1,10}\.\d{2}$/)
  amount: string;

  @IsDateString()
  updatedAt: string;
}

export class CancelInstallationDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => InstallationDeliveryCancellationDto)
  installationDeliveryCancellation?: InstallationDeliveryCancellationDto;
}

// Las piezas nuevas y las medidas comparten la revisión de la cotización vigente.
export class InstallationRevisionPieceDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  measurementId?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  quoteId?: number;

  @IsDefined()
  @ValidateNested()
  @Type(() => CreatePieceDto)
  piece: CreatePieceDto;
}
