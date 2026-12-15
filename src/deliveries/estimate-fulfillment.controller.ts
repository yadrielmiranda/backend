import { Body, Controller, Delete, Get, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import { Request } from 'express';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { AddressConfirmationAddressDto } from './dto/address-confirmation.dto';
import { ClearEstimateFulfillmentDto, EstimateFulfillmentDto } from './dto/estimate-fulfillment.dto';
import { EstimateFulfillmentService } from './estimate-fulfillment.service';

@Roles('admin', 'dealer', 'client')
@Controller('estimates/:estimateId/fulfillment')
export class EstimateFulfillmentController {
  constructor(private readonly fulfillment: EstimateFulfillmentService) {}

  @Get()
  get(@Req() req: Request, @Param('estimateId', ParseIntPipe) id: number) {
    return this.fulfillment.get(id, req.user as AuthUser);
  }

  @Post('quote')
  quote(@Req() req: Request, @Param('estimateId', ParseIntPipe) id: number,
    @Body() address: AddressConfirmationAddressDto) {
    return this.fulfillment.quote(id, req.user as AuthUser, address);
  }

  @Post()
  save(@Req() req: Request, @Param('estimateId', ParseIntPipe) id: number, @Body() dto: EstimateFulfillmentDto) {
    return this.fulfillment.save(id, req.user as AuthUser, dto);
  }

  @Delete()
  clear(@Req() req: Request, @Param('estimateId', ParseIntPipe) id: number, @Query() query: ClearEstimateFulfillmentDto) {
    return this.fulfillment.clear(id, req.user as AuthUser, query.revision);
  }
}
