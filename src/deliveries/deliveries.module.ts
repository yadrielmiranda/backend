import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { PrismaModule } from '@/prisma/prisma.module';
import { NotificationsModule } from '@/notifications/notifications.module';
import { LogsModule } from '@/logs/logs.module';
import { DeliveriesController } from './deliveries.controller';
import { DeliveriesService } from './deliveries.service';
import { GoogleRoutesService } from './google-routes.service';
import { GoogleAddressValidationService } from './google-address-validation.service';
import { WarehouseDeliveryModule } from '@/warehouse-delivery/warehouse-delivery.module';
import { DeliveryCoverageService } from './delivery-coverage.service';
import { AddressConfirmationsController } from './address-confirmations.controller';
import { ClientDeliveryController } from './client-delivery.controller';
import { ClientDeliveryService } from './client-delivery.service';
import { EstimateFulfillmentController } from './estimate-fulfillment.controller';
import { EstimateFulfillmentService } from './estimate-fulfillment.service';

@Module({
  imports: [HttpModule, PrismaModule, NotificationsModule, LogsModule, WarehouseDeliveryModule],
  controllers: [DeliveriesController, AddressConfirmationsController, ClientDeliveryController, EstimateFulfillmentController],
  providers: [
    DeliveriesService,
    GoogleRoutesService,
    GoogleAddressValidationService,
    DeliveryCoverageService,
    ClientDeliveryService,
    EstimateFulfillmentService,
  ],
  exports: [DeliveriesService, DeliveryCoverageService],
})
export class DeliveriesModule {}
