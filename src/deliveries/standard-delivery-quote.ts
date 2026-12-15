import type { DeliveryRouteAddress } from './google-routes.service';
import type { estimateStandardDeliveryPrice } from './delivery-pricing';
import Decimal from 'decimal.js';
import { normalizeAddressLine2 } from '@/common/address-line2';
import { isConfirmedAddressLocation } from '@/common/address-location';

export type StandardDeliveryQuote = {
  revision: number;
  origin: DeliveryRouteAddress;
  destination: DeliveryRouteAddress;
  routeProvider: string;
  distanceMeters: number;
  maxDeliveryMiles: string;
  pricing: NonNullable<ReturnType<typeof estimateStandardDeliveryPrice>> & { roadMiles: string };
};

export function acceptedStandardQuote(value: unknown): StandardDeliveryQuote | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const quote = value as StandardDeliveryQuote;
  const validAddress = (address: DeliveryRouteAddress | undefined) => address &&
    ['street', 'city', 'state', 'postalCode'].every(key => typeof address[key] === 'string' && address[key].trim()) &&
    (address.confirmedLocation === undefined || isConfirmedAddressLocation(address.confirmedLocation));
  if (!validAddress(quote.origin) || !validAddress(quote.destination) ||
    !Number.isInteger(quote.revision) || !Number.isInteger(quote.distanceMeters) || quote.distanceMeters < 0 ||
    typeof quote.routeProvider !== 'string' || !quote.pricing) return null;
  try {
    const values = [quote.maxDeliveryMiles, ...['roadMiles', 'basePrice', 'includedMiles',
      'additionalMilePrice', 'additionalMiles', 'additionalMileageCharge', 'total'].map(key => quote.pricing[key])];
    if (values.some(value => typeof value !== 'string' || !new Decimal(value).isFinite() || new Decimal(value).lt(0)) ||
      new Decimal(quote.pricing.total).lte(0)) return null;
  } catch { return null; }
  return quote;
}

export function deliveryAddressIdentity(address: DeliveryRouteAddress) {
  return [address.street.trim(), normalizeAddressLine2(address.addressLine2) ?? '', address.city.trim(),
    address.state.trim().toUpperCase(), address.postalCode.trim(),
    address.confirmedLocation?.lat ?? null, address.confirmedLocation?.lng ?? null];
}
