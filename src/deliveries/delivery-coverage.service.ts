import { BadRequestException, Injectable } from '@nestjs/common';
import { WarehouseDeliveryService } from '@/warehouse-delivery/warehouse-delivery.service';
import { GoogleAddressValidationService } from './google-address-validation.service';
import {
  GoogleRoutesService,
  type DeliveryRouteAddress,
} from './google-routes.service';
import { estimateStandardDeliveryPrice, isWithinDeliveryCoverage, deliveryRoadMiles } from './delivery-pricing';
import type { StandardDeliveryQuote } from './standard-delivery-quote';

@Injectable()
export class DeliveryCoverageService {
  constructor(
    private readonly warehouse: WarehouseDeliveryService,
    private readonly addressValidation: GoogleAddressValidationService,
    private readonly routes: GoogleRoutesService,
  ) {}

  async checkAddress(destination: DeliveryRouteAddress) {
    const { available } = await this.calculateCoverage(destination, false);
    return { available };
  }

  async checkAddressWithRevision(destination: DeliveryRouteAddress) {
    const { revision, confirmedLocation, available, estimatedPrice } = await this.calculateCoverage(destination, true);
    return { revision, confirmedLocation, available, estimatedPrice };
  }

  async quoteStandardDelivery(address: DeliveryRouteAddress): Promise<StandardDeliveryQuote> {
    const { available, estimatedPrice, origin, validatedDestination, route, revision, maxDeliveryMiles } =
      await this.calculateCoverage(address, true);
    if (!available) throw new BadRequestException({
      code: 'DELIVERY_OUTSIDE_COVERAGE', message: 'This address is outside our delivery coverage area.',
    });
    if (!estimatedPrice) throw new BadRequestException('Delivery pricing is currently unavailable.');
    const { placeId, ...destination } = validatedDestination;
    return {
      revision, origin, destination, routeProvider: route.provider,
      distanceMeters: route.distanceMeters, maxDeliveryMiles,
      pricing: { ...estimatedPrice, roadMiles: deliveryRoadMiles(route.distanceMeters).toFixed(2) },
    };
  }

  private async calculateCoverage(destination: DeliveryRouteAddress, allowReview: boolean) {
    const { configuration, pricing } = await this.warehouse.find();
    if (!configuration) {
      throw new BadRequestException(
        'Delivery is currently unavailable. Please contact us for assistance.',
      );
    }

    const origin: DeliveryRouteAddress = {
      street: configuration.street,
      addressLine2: configuration.addressLine2,
      city: configuration.city,
      state: configuration.state,
      postalCode: configuration.postalCode,
    };

    const validatedDestination = allowReview
      ? await this.addressValidation.validateDeliveryAddress(destination, { suggestCorrections: true, allowLocationConfirmation: true })
      : await this.addressValidation.validateDeliveryAddress(destination);
    const route = await this.routes.calculateDrivingRoute(
      origin,
      validatedDestination,
    );

    const available = isWithinDeliveryCoverage(route.distanceMeters, configuration.maxDeliveryMiles);
    return {
      origin, validatedDestination, route, maxDeliveryMiles: configuration.maxDeliveryMiles.toString(),
      revision: configuration.revision,
      confirmedLocation: validatedDestination.confirmedLocation,
      available,
      estimatedPrice: allowReview && available ? estimateStandardDeliveryPrice(route.distanceMeters, pricing) : null,
    };
  }
}
