import { decimalAmount, paidPrincipal, paymentIsCovered } from '@/payments/payment-accounting';
import { normalizeAddressLine2 } from '@/common/address-line2';
import { readInstallmentNoticeEligibility } from '@/payments/installment-notice-eligibility';
import { sendNewInstallmentNotices } from '@/payments/installment-notices';
import { companySalesTaxRate } from '@/dealer-network/dealer-network';
import { assertScheduleMilestone } from '@/payment-plans/payment-schedule';
import { isInstallationCanceled } from '@/installation/installation-flow-policy';
import { assertDirectFactoryPickup, recordDirectFactoryPickup } from '@/warehouse/factory-fulfillment';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  DeliveryStatus,
  DeliveryType,
  GlobalParameterKey,
  OrderFulfillmentMethod,
  PaymentStatus,
  PaymentType,
  Prisma,
} from '@prisma/client';
import Decimal from 'decimal.js';
import { discountedInstallationTotal } from '@/estimates/discounts/estimate-discount';
import { PrismaService } from '@/prisma/prisma.service';
import { NotificationsService } from '@/notifications/notifications.service';
import { LogsService } from '@/logs/logs.service';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { getRoleName } from '@/auth/utils/get-role-name';
import { calculateDeliveryPricing, isWithinDeliveryCoverage } from './delivery-pricing';
import { WarehouseDeliveryService } from '@/warehouse-delivery/warehouse-delivery.service';
import {
  GoogleRoutesService,
  type DeliveryRouteAddress,
} from './google-routes.service';
import { GoogleAddressValidationService } from './google-address-validation.service';
import { CreateDeliveryDto, ScheduleDeliveryDto } from './dto/delivery.dto';
import { acceptedDeliveryProtection, deliveryPickupActions, deliveryToPickupBlockReason, pickupSelectionBlockReason } from './delivery-selection-policy';
import { createHash, randomUUID } from 'node:crypto';
import { acceptedStandardQuote, deliveryAddressIdentity, type StandardDeliveryQuote } from './standard-delivery-quote';

const deliveryInclude = {
  payment: true,
} satisfies Prisma.OrderDeliveryInclude;

const orderForDeliveryInclude = {
  estimateFulfillment: true,
  status: true,
  user: { include: { role: true } },
  estimate: {
    include: {
      user: { select: { dealerMode: true, role: { select: { name: true } } } },
      customerCharges: true,
      installationJob: {
        include: {
          permit: true,
          quotes: {
            where: { status: 'APPROVED' as const },
            orderBy: { version: 'desc' as const },
            take: 1,
            include: { lines: true },
          },
          payments: {
            where: {
              type: {
                in: [
                  PaymentType.INSTALLATION_DEPOSIT,
                  PaymentType.INSTALLATION,
                ],
              },
              OR: [{ status: PaymentStatus.PAID }, { netPaidBaseAmount: { not: null } }],
            },
          },
        },
      },
    },
  },
  deliveries: {
    orderBy: { sequence: 'asc' as const },
    include: deliveryInclude,
  },
} satisfies Prisma.OrderInclude;

type DeliveryOrder = Prisma.OrderGetPayload<{
  include: typeof orderForDeliveryInclude;
}>;

const isStaff = (role: string | null | undefined) =>
  role === 'admin' || role === 'operator';

const hasActiveInstallation = (order: DeliveryOrder) =>
  Boolean(order.estimate.installationJob && !isInstallationCanceled(order.estimate.installationJob));

const activeDelivery = (status: DeliveryStatus) =>
  status !== DeliveryStatus.CANCELED;

const hasActivePrimaryDelivery = (order: DeliveryOrder) =>
  order.deliveries.some(item => item.type !== DeliveryType.REDELIVERY && activeDelivery(item.status));

const selectionChanged = (action: 'delivery' | 'pickup') =>
  new ConflictException(`The order delivery selection changed. Refresh the order and review ${action} again.`);

const deliveryChanged = () =>
  new ConflictException('This delivery changed. Refresh the order and try again.');

const deliveryLabel = (type: DeliveryType) => {
  if (type === DeliveryType.INSTALLATION_OVERRIDE) {
    return 'Delivery with installation';
  }
  if (type === DeliveryType.PRE_DELIVERY) return 'Separate pre-delivery';
  if (type === DeliveryType.REDELIVERY) return 'Redelivery';
  return 'Delivery';
};

function publicDeliveryDestination(address: DeliveryRouteAddress): DeliveryRouteAddress {
  return { street: address.street, addressLine2: address.addressLine2 ?? null,
    city: address.city, state: address.state, postalCode: address.postalCode,
    ...(address.confirmedLocation ? { confirmedLocation: { lat: address.confirmedLocation.lat, lng: address.confirmedLocation.lng } } : {}) };
}

@Injectable()
export class DeliveriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly routes: GoogleRoutesService,
    private readonly addressValidation: GoogleAddressValidationService,
    private readonly notifications: NotificationsService,
    private readonly logs: LogsService,
    private readonly warehouse: WarehouseDeliveryService,
  ) {}

  private async getOrder(orderId: number, actor: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: orderForDeliveryInclude,
    });
    const role = getRoleName(actor);
    if (!order || (!isStaff(role) && order.userId !== actor.id)) {
      throw new NotFoundException(`Order with ID #${orderId} not found.`);
    }
    return order;
  }

  private async lockFulfillmentSelection(
    tx: Prisma.TransactionClient,
    order: DeliveryOrder,
    action: 'delivery' | 'pickup',
  ) {
    // Match checkout and completePickup. Read the current choice only after both locks.
    await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${order.idEst} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${order.id} FOR UPDATE`;
    const current = await tx.order.findUnique({ where: { id: order.id }, include: orderForDeliveryInclude });
    if (!current || current.idEst !== order.idEst || current.userId !== order.userId ||
      current.status.name !== order.status.name || current.fulfillmentMethod !== order.fulfillmentMethod ||
      current.fulfillmentSelectedAt?.getTime() !== order.fulfillmentSelectedAt?.getTime() ||
      hasActiveInstallation(current) !== hasActiveInstallation(order) ||
      current.estimateFulfillment?.revision !== order.estimateFulfillment?.revision) {
      throw selectionChanged(action);
    }
    return current;
  }

  private resolveDestination(
    order: DeliveryOrder,
    dto: CreateDeliveryDto,
  ): DeliveryRouteAddress {
    const supplied = [dto.street, dto.city, dto.state, dto.postalCode];
    const hasAnySupplied = supplied.some((value) => value !== undefined);
    if (hasAnySupplied && supplied.some((value) => !value?.trim())) {
      throw new BadRequestException(
        'Street, city, state and ZIP code are all required for a delivery address.',
      );
    }

    if (hasAnySupplied) {
      const destination = {
        street: dto.street!.trim(),
        addressLine2: normalizeAddressLine2(dto.addressLine2) ?? null,
        city: dto.city!.trim(),
        state: dto.state!.trim().toUpperCase(),
        postalCode: dto.postalCode!.trim(),
        ...(dto.confirmedLocation !== undefined ? { confirmedLocation: dto.confirmedLocation } : {}),
      };
      this.assertUsAddressFormat(destination);
      return destination;
    }

    const dealerCustomer = order.user.role.name === 'dealer';
    const destination = dealerCustomer
      ? {
          street: order.estimate.customerStreet,
          addressLine2: order.estimate.customerAddressLine2,
          city: order.estimate.customerCity,
          state: order.estimate.customerState,
          postalCode: order.estimate.customerPostalCode,
        }
      : {
          street: order.user.street,
          addressLine2: order.user.addressLine2,
          city: order.user.city,
          state: order.user.state,
          postalCode: order.user.postalCode,
        };

    if (
      !destination.street ||
      !destination.city ||
      !destination.state ||
      !destination.postalCode
    ) {
      throw new BadRequestException(
        'Complete the delivery address before calculating delivery.',
      );
    }
    const resolved = {
      street: destination.street,
      addressLine2: normalizeAddressLine2(dto.addressLine2 === undefined ? destination.addressLine2 : dto.addressLine2) ?? null,
      city: destination.city,
      state: destination.state.toUpperCase(),
      postalCode: destination.postalCode,
      ...(dto.confirmedLocation !== undefined ? { confirmedLocation: dto.confirmedLocation } : {}),
    };
    this.assertUsAddressFormat(resolved);
    return resolved;
  }

  private assertUsAddressFormat(address: DeliveryRouteAddress) {
    if (!/^[A-Z]{2}$/.test(address.state)) {
      throw new BadRequestException(
        'Enter the two-letter state code, for example FL.',
      );
    }
    if (!/^\d{5}(?:-\d{4})?$/.test(address.postalCode)) {
      throw new BadRequestException('Enter a valid 5-digit ZIP code or ZIP+4.');
    }
  }

  private async assertInstallationPaid(
    tx: Prisma.TransactionClient,
    order: Pick<DeliveryOrder, 'idEst' | 'estimate'>,
  ) {
    if (await assertScheduleMilestone(tx, order.idEst, 'RELEASE')) return;
    const installation = order.estimate.installationJob;
    if (!installation || isInstallationCanceled(installation)) {
      return;
    }
    const quote = installation.quotes[0];
    if (!quote) {
      throw new BadRequestException(
        'An approved installation quote is required before delivery.',
      );
    }
    const paid = installation.payments.reduce(
      (sum, payment) => sum.add(paidPrincipal(payment)).add(decimalAmount(payment.refundCreditAmount)),
      new Decimal(0),
    );
    if (paid.lt(discountedInstallationTotal(order.estimate, installation))) {
      throw new BadRequestException(
        'Installation must be paid before the materials can be delivered.',
      );
    }
  }

  private async selectPickupMethod(
    orderId: number,
    actor: AuthUser,
    method: 'CUSTOMER_PICKUP' | 'FACTORY_PICKUP',
  ) {
    const order = await this.getOrder(orderId, actor);
    const blocked = pickupSelectionBlockReason(order, actor, method);
    if (blocked === 'NOT_OWNER') throw new NotFoundException(`Order with ID #${orderId} not found.`);
    if (blocked === 'STAGE') {
      throw new BadRequestException(
        'Pickup can be selected only after the order reaches Preparing for pickup.',
      );
    }
    if (blocked === 'FACTORY_ONLY') {
      throw new ForbiddenException(
        'Only administrators can select factory pickup.',
      );
    }
    if (blocked === 'STAFF_ONLY') {
      throw new ForbiddenException(
        'Factory pickup can be changed only by company staff.',
      );
    }
    if (blocked === 'INSTALLATION') {
      throw new BadRequestException(
        'This order already includes delivery with its installation.',
      );
    }
    const activeDeliveries = order.deliveries.filter((delivery) =>
      activeDelivery(delivery.status),
    );
    if (blocked === 'MULTIPLE') {
      throw new BadRequestException(
        'Pickup cannot replace multiple active delivery charges. Contact an administrator.',
      );
    }

    const delivery = activeDeliveries[0] ?? null;
    if (delivery) {
      const blockReason = deliveryToPickupBlockReason(delivery);
      if (blockReason === 'ACTIVE_CHECKOUT') {
        throw new BadRequestException(
          'Cancel the active delivery checkout before changing this order to pickup.',
        );
      }
      if (blockReason === 'ALREADY_PAID') {
        throw new BadRequestException(
          'A paid delivery cannot be changed to pickup automatically. Contact an administrator about a refund or adjustment.',
        );
      }
      if (blockReason === 'NOT_STANDARD') {
        throw new BadRequestException(
          'Only an unpaid standard delivery can be replaced by pickup.',
        );
      }
      if (blockReason === 'NOT_AWAITING_PAYMENT') {
        throw new BadRequestException(
          'Only a delivery awaiting payment can be replaced by pickup.',
        );
      }
    }

    const selectedAt = new Date();
    const result = await this.prisma.$transaction(
      async (tx) => {
        const currentOrder = await this.lockFulfillmentSelection(tx, order, 'pickup');
        const currentActive = currentOrder.deliveries.filter(item => activeDelivery(item.status));
        if (currentActive.length !== activeDeliveries.length || currentActive[0]?.id !== delivery?.id)
          throw selectionChanged('pickup');
        if (method === OrderFulfillmentMethod.FACTORY_PICKUP)
          await assertDirectFactoryPickup(tx, order.id, order.idEst);
        let canceledDelivery = null;
        const currentDelivery = currentActive[0];
        if (currentDelivery) {
          const currentBlockReason =
            deliveryToPickupBlockReason(currentDelivery);
          if (currentBlockReason === 'ACTIVE_CHECKOUT') {
            throw new BadRequestException(
              'Cancel the active delivery checkout before changing this order to pickup.',
            );
          }
          if (currentBlockReason !== null) {
            throw new BadRequestException(
              'Delivery changed while pickup was being selected. Refresh the order and try again.',
            );
          }
          const protection = acceptedDeliveryProtection(currentDelivery, Boolean(currentOrder.estimateFulfillment));
          if (protection === 'PARTIALLY_PAID') {
            throw new BadRequestException('A paid delivery cannot be changed to pickup automatically. Contact an administrator about a refund or adjustment.');
          }
          if (protection === 'SCHEDULED') {
            throw new BadRequestException('Only a delivery awaiting payment can be replaced by pickup.');
          }

          const canceled = await tx.orderDelivery.updateMany({
            where: {
              id: currentDelivery.id,
              status: DeliveryStatus.PAYMENT_DUE,
            },
            data: {
              status: DeliveryStatus.CANCELED,
              canceledAt: selectedAt,
            },
          });
          if (canceled.count !== 1) {
            throw new BadRequestException(
              'Delivery changed while pickup was being selected. Refresh the order and try again.',
            );
          }
          canceledDelivery = await tx.orderDelivery.findUnique({
            where: { id: currentDelivery.id },
            include: deliveryInclude,
          });
        }

        const updatedOrder = await tx.order.update({
          where: { id: orderId },
          data: {
            fulfillmentMethod: method,
            fulfillmentSelectedAt: selectedAt,
            pickupCompletedAt: null,
          },
          include: { status: true },
        });
        if (order.estimateFulfillment) {
          await tx.estimateFulfillment.update({ where: { estimateId: order.idEst }, data: {
            choice: 'PICKUP', quote: Prisma.DbNull, revision: randomUUID(), acceptedAt: selectedAt, acceptedById: actor.id,
          } });
        }
        return { order: updatedOrder, canceledDelivery };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
    const factoryPickup = method === OrderFulfillmentMethod.FACTORY_PICKUP;
    const label = factoryPickup ? 'Factory pickup' : 'Customer pickup';
    await this.logs.log({
      action: 'UPDATE',
      entityType: 'Order',
      entityId: orderId,
      userId: actor.id,
      message: `${label} selected for Order #${order.number}.`,
      before: {
        fulfillmentMethod: order.fulfillmentMethod,
        deliveryId: delivery?.id ?? null,
        deliveryStatus: delivery?.status ?? null,
      },
      after: {
        fulfillmentMethod: result.order.fulfillmentMethod,
        deliveryId: result.canceledDelivery?.id ?? null,
        deliveryStatus: result.canceledDelivery?.status ?? null,
      },
    });
    if (!isStaff(getRoleName(actor))) {
      await this.notifications.createAndSendToRoles(['admin'], {
        message: `Customer pickup was selected for Order #${order.number}.`,
        actionUrl: `/orders/${order.id}`,
        actionLabel: 'Open order',
        dedupeKey: `order:${order.id}:pickup:selected:admin`,
      });
    }
    return result;
  }

  async selectPickup(orderId: number, actor: AuthUser) {
    return this.selectPickupMethod(
      orderId,
      actor,
      OrderFulfillmentMethod.CUSTOMER_PICKUP,
    );
  }

  async selectFactoryPickup(orderId: number, actor: AuthUser) {
    return this.selectPickupMethod(
      orderId,
      actor,
      OrderFulfillmentMethod.FACTORY_PICKUP,
    );
  }

  async completePickup(orderId: number, actor: AuthUser) {
    const order = await this.getOrder(orderId, actor);
    if (
      order.status.name !== 'Ready to pick up' ||
      (order.fulfillmentMethod !== OrderFulfillmentMethod.CUSTOMER_PICKUP &&
        order.fulfillmentMethod !== OrderFulfillmentMethod.FACTORY_PICKUP)
    ) {
      throw new BadRequestException(
        'This order is not ready for pickup completion.',
      );
    }
    const pickedUp = await this.prisma.orderStatus.findUnique({
      where: { name: 'Picked up' },
    });
    if (!pickedUp) throw new Error('Order status "Picked up" is not seeded.');

    const completedAt = new Date();
    const updated = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${order.idEst} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${orderId} FOR UPDATE`;
      const current = await tx.order.findUnique({ where: { id: orderId }, include: { status: true } });
      if (!current || current.status.name !== 'Ready to pick up' || current.fulfillmentMethod !== order.fulfillmentMethod)
        throw new ConflictException('The order changed. Refresh it before completing pickup.');
      await assertScheduleMilestone(tx, order.idEst, 'RELEASE');
      if (current.fulfillmentMethod === OrderFulfillmentMethod.FACTORY_PICKUP)
        await recordDirectFactoryPickup(tx, order.id, order.idEst, actor.id);
      return tx.order.update({
        where: { id: orderId },
        data: {
          statusId: pickedUp.id,
          updateStatus: completedAt,
          pickupCompletedAt: completedAt,
        },
        include: { status: true },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    const pickupLabel =
      order.fulfillmentMethod === OrderFulfillmentMethod.FACTORY_PICKUP
        ? 'Factory pickup'
        : 'Customer pickup';
    await this.logs.log({
      action: 'UPDATE',
      entityType: 'Order',
      entityId: orderId,
      userId: actor.id,
      message: `${pickupLabel} completed for Order #${order.number}.`,
      before: { status: order.status.name },
      after: { status: updated.status.name },
    });
    await this.notifications.createAndSend({
      recipientId: order.userId,
      actorId: actor.id,
      message: `Pickup was completed for Order #${order.number}.`,
      actionUrl: `/orders/${order.id}`,
      actionLabel: 'Open order',
      dedupeKey: `order:${order.id}:pickup:completed:owner`,
    });
    return updated;
  }

  async createDelivery(
    orderId: number,
    dto: CreateDeliveryDto,
    actor: AuthUser,
  ) {
    const order = await this.getOrder(orderId, actor);
    const role = getRoleName(actor);
    const type = dto.type ?? DeliveryType.STANDARD;
    const installationActive = hasActiveInstallation(order);
    const reason = dto.internalReason?.trim() || null;

    if (
      order.fulfillmentMethod === OrderFulfillmentMethod.FACTORY_PICKUP &&
      !isStaff(role)
    ) {
      throw new ForbiddenException(
        'Factory pickup can be changed only by company staff.',
      );
    }

    if (type !== DeliveryType.STANDARD && role !== 'admin') {
      throw new ForbiddenException(
        'Only an administrator can create special delivery charges.',
      );
    }
    if (type !== DeliveryType.STANDARD && !reason) {
      throw new BadRequestException(
        'An internal reason is required for a special delivery charge.',
      );
    }

    const fulfillmentStage = [
      'Preparing for pickup',
      'Ready to pick up',
    ].includes(order.status.name);

    if (type === DeliveryType.STANDARD) {
      if (!fulfillmentStage) {
        throw new BadRequestException(
          'Delivery can be selected only after the order reaches Preparing for pickup.',
        );
      }
      if (installationActive) {
        throw new BadRequestException(
          'This order includes delivery with installation. Use an admin override or a separate pre-delivery instead.',
        );
      }
    } else if (
      type === DeliveryType.INSTALLATION_OVERRIDE ||
      type === DeliveryType.PRE_DELIVERY
    ) {
      if (!installationActive || !fulfillmentStage) {
        throw new BadRequestException(
          'This delivery type requires an active installation order that has reached Preparing for pickup.',
        );
      }
    } else if (
      !['Delivered', 'Installation in progress', 'Installed'].includes(
        order.status.name,
      )
    ) {
      throw new BadRequestException(
        'Redelivery can be charged only after the original delivery.',
      );
    }

    if (type !== DeliveryType.REDELIVERY && hasActivePrimaryDelivery(order)) {
      throw new BadRequestException(
        'An active pickup/delivery choice already exists for this order.',
      );
    }

    const taxable = role === 'admin' && dto.taxable === true;
    const fulfillment = type === DeliveryType.STANDARD ? order.estimateFulfillment : null;
    const originalRevision = order.estimateFulfillment?.revision ?? null;
    const acceptedQuote = fulfillment?.choice === 'DELIVERY' ? acceptedStandardQuote(fulfillment.quote) : null;
    if (dto.acceptedFulfillmentRevision &&
      (!acceptedQuote || dto.acceptedFulfillmentRevision !== fulfillment?.revision)) {
      throw new ConflictException('The accepted delivery selection changed. Refresh the order and review delivery again.');
    }
    const suppliedAddress = [dto.street, dto.city, dto.state, dto.postalCode].some(value => value !== undefined);
    // An accepted delivery belongs to its verified destination, even if the account address changes later.
    const requestedDestination = acceptedQuote && !suppliedAddress
      ? { ...publicDeliveryDestination(acceptedQuote.destination),
          ...(dto.addressLine2 !== undefined ? { addressLine2: normalizeAddressLine2(dto.addressLine2) ?? null } : {}),
          ...(dto.confirmedLocation !== undefined ? { confirmedLocation: dto.confirmedLocation } : {}) }
      : this.resolveDestination(order, dto);
    const reuseAccepted = Boolean(acceptedQuote && !taxable &&
      JSON.stringify(deliveryAddressIdentity(requestedDestination)) === JSON.stringify(deliveryAddressIdentity(acceptedQuote.destination)));
    if (dto.acceptedFulfillmentRevision && !reuseAccepted) {
      throw new ConflictException('The request differs from the accepted delivery. Review and confirm a new delivery quote.');
    }
    if (reuseAccepted && dto.confirmedQuoteKey) {
      throw new ConflictException('The accepted delivery selection changed. Refresh the order and review delivery again.');
    }

    let origin: DeliveryRouteAddress;
    let destination: DeliveryRouteAddress;
    let route: { distanceMeters: number; provider: string };
    let configuration: { revision: number; maxDeliveryMiles: Decimal.Value };
    let pricing: ReturnType<typeof calculateDeliveryPricing>;
    let selectionQuote: StandardDeliveryQuote | null = null;
    if (reuseAccepted) {
      const quote = acceptedQuote!;
      origin = publicDeliveryDestination(quote.origin);
      destination = publicDeliveryDestination(quote.destination);
      route = { distanceMeters: quote.distanceMeters, provider: quote.routeProvider };
      configuration = { revision: quote.revision, maxDeliveryMiles: quote.maxDeliveryMiles };
      // Preserve the accepted cents exactly; do not rebuild the total from rounded display components.
      pricing = {
        roadMiles: new Decimal(quote.pricing.roadMiles), basePrice: new Decimal(quote.pricing.basePrice),
        includedMiles: new Decimal(quote.pricing.includedMiles), additionalMilePrice: new Decimal(quote.pricing.additionalMilePrice),
        additionalMiles: new Decimal(quote.pricing.additionalMiles), tollAmount: new Decimal(0), taxRate: new Decimal(0),
        subtotal: new Decimal(quote.pricing.total), taxAmount: new Decimal(0), total: new Decimal(quote.pricing.total),
      };
    } else {
      const [settings, taxParameter] = await Promise.all([
        this.warehouse.find(),
        this.prisma.globalParameter.findUnique({ where: { key: GlobalParameterKey.SALES_TAX } }),
      ]);
      if (!settings.configuration) {
        throw new BadRequestException(isStaff(role)
          ? 'Configure Warehouse & Delivery before calculating delivery.'
          : 'Delivery is currently unavailable. Please contact us for assistance.');
      }
      configuration = settings.configuration;
      origin = { street: settings.configuration.street, addressLine2: settings.configuration.addressLine2,
        city: settings.configuration.city, state: settings.configuration.state, postalCode: settings.configuration.postalCode };
      const { basePrice, includedMiles, additionalMilePrice } = settings.pricing;
      if (basePrice === null || includedMiles === null || additionalMilePrice === null) {
        throw new BadRequestException(isStaff(role)
          ? 'Complete the pricing in Warehouse & Delivery before calculating delivery.'
          : 'Delivery is currently unavailable. Please contact us for assistance.');
      }
      const taxRate = taxable ? companySalesTaxRate(order.user, taxParameter?.value.toString() ?? 0).toString() : '0';
      const verifiedDestination = await this.addressValidation.validateDeliveryAddress(requestedDestination,
        { suggestCorrections: true, allowLocationConfirmation: true });
      destination = verifiedDestination;
      route = await this.routes.calculateDrivingRoute(origin, verifiedDestination);
      if (!isWithinDeliveryCoverage(route.distanceMeters, configuration.maxDeliveryMiles)) {
        throw new BadRequestException('This address is outside our delivery coverage area.');
      }
      try {
        pricing = calculateDeliveryPricing({ distanceMeters: route.distanceMeters, basePrice: basePrice.toString(),
          includedMiles: includedMiles.toString(), additionalMilePrice: additionalMilePrice.toString(), tollAmount: 0, taxRate });
      } catch (error) {
        throw new BadRequestException(error instanceof Error ? error.message : 'Invalid delivery pricing.');
      }
      if (fulfillment) {
        const publicQuote = { destination: publicDeliveryDestination(destination), roadMiles: pricing.roadMiles.toFixed(2),
          subtotal: pricing.subtotal.toFixed(2), taxAmount: pricing.taxAmount.toFixed(2), total: pricing.total.toFixed(2), taxable };
        const confirmationKey = createHash('sha256').update(JSON.stringify({ orderId, actorId: actor.id,
          fulfillmentRevision: originalRevision, type, warehouseRevision: configuration.revision,
          requestedDestination: deliveryAddressIdentity(requestedDestination), origin: deliveryAddressIdentity(origin),
          destination: deliveryAddressIdentity(destination), provider: route.provider,
          distanceMeters: route.distanceMeters, pricing, taxable })).digest('hex');
        if (dto.confirmedQuoteKey !== confirmationKey) {
          throw new BadRequestException({ code: 'DELIVERY_QUOTE_CONFIRMATION_REQUIRED',
            message: 'Review the delivery destination and updated price before confirming.', confirmationKey, quote: publicQuote });
        }
        // Tax overrides belong to the resulting OrderDelivery, not the standard tax-free estimate quote.
        if (!taxable) selectionQuote = { revision: configuration.revision, origin, destination: publicDeliveryDestination(destination),
          routeProvider: route.provider, distanceMeters: route.distanceMeters, maxDeliveryMiles: String(configuration.maxDeliveryMiles),
          pricing: { roadMiles: pricing.roadMiles.toFixed(2), basePrice: pricing.basePrice.toFixed(2),
            includedMiles: pricing.includedMiles.toString(), additionalMilePrice: pricing.additionalMilePrice.toString(),
            additionalMiles: pricing.additionalMiles.toFixed(2),
            additionalMileageCharge: pricing.subtotal.minus(pricing.basePrice.toDecimalPlaces(2)).toFixed(2), total: pricing.total.toFixed(2) } };
      }
    }

    const delivery = await this.prisma.$transaction(async (tx) => {
      const currentOrder = await this.lockFulfillmentSelection(tx, order, 'delivery');
      // A delivery may have been created and canceled while the route was calculated.
      if (type !== DeliveryType.REDELIVERY &&
        (hasActivePrimaryDelivery(currentOrder) || currentOrder.deliveries.length !== order.deliveries.length))
        throw selectionChanged('delivery');
      if (!reuseAccepted) {
        const currentSettings = await tx.warehouseDeliverySettings.findUnique({ where: { id: 1 } });
        if (currentSettings?.revision !== configuration.revision) {
          throw new ConflictException('Delivery settings changed. Please calculate delivery again.');
        }
      }
      const before = await readInstallmentNoticeEligibility(tx, order.idEst);
      const latest = await tx.orderDelivery.findFirst({
        where: { orderId },
        orderBy: { sequence: 'desc' },
        select: { sequence: true },
      });
      const created = await tx.orderDelivery.create({
        data: {
          orderId,
          sequence: (latest?.sequence ?? 0) + 1,
          type,
          status: DeliveryStatus.PAYMENT_DUE,
          vehicleProfile: 'PICKUP',
          routeProvider: route.provider,
          originStreet: origin.street,
          originAddressLine2: origin.addressLine2 ?? null,
          originCity: origin.city,
          originState: origin.state,
          originPostalCode: origin.postalCode,
          destinationStreet: destination.street,
          destinationAddressLine2: destination.addressLine2 ?? null,
          destinationCity: destination.city,
          destinationState: destination.state,
          destinationPostalCode: destination.postalCode,
          ...(destination.confirmedLocation ? {
            destinationLocation: {
              lat: destination.confirmedLocation.lat,
              lng: destination.confirmedLocation.lng,
            },
          } : {}),
          distanceMeters: route.distanceMeters,
          roadMiles: new Prisma.Decimal(pricing.roadMiles.toFixed(2)),
          maxDistanceMilesSnapshot: new Prisma.Decimal(String(configuration.maxDeliveryMiles)),
          basePriceSnapshot: new Prisma.Decimal(pricing.basePrice.toFixed(2)),
          includedMilesSnapshot: new Prisma.Decimal(
            pricing.includedMiles.toFixed(2),
          ),
          additionalMilePriceSnapshot: new Prisma.Decimal(
            pricing.additionalMilePrice.toFixed(2),
          ),
          additionalMiles: new Prisma.Decimal(
            pricing.additionalMiles.toFixed(2),
          ),
          tollAmount: new Prisma.Decimal(pricing.tollAmount.toFixed(2)),
          taxable,
          taxRateSnapshot: new Prisma.Decimal(pricing.taxRate.toFixed(4)),
          subtotal: new Prisma.Decimal(pricing.subtotal.toFixed(2)),
          taxAmount: new Prisma.Decimal(pricing.taxAmount.toFixed(2)),
          total: new Prisma.Decimal(pricing.total.toFixed(2)),
          internalReason: reason,
          createdById: actor.id,
        },
        include: deliveryInclude,
      });

      if (type !== DeliveryType.REDELIVERY) {
        await tx.order.update({
          where: { id: orderId },
          data: {
            fulfillmentMethod:
              type === DeliveryType.INSTALLATION_OVERRIDE
                ? OrderFulfillmentMethod.INSTALLATION_DELIVERY
                : OrderFulfillmentMethod.COMPANY_DELIVERY,
            fulfillmentSelectedAt: new Date(),
            pickupCompletedAt: null,
          },
        });
      }
      if (fulfillment && !reuseAccepted) {
        await tx.estimateFulfillment.update({ where: { estimateId: order.idEst }, data: {
          choice: 'DELIVERY', quote: selectionQuote ? selectionQuote as unknown as Prisma.InputJsonValue : Prisma.DbNull,
          revision: randomUUID(), acceptedAt: new Date(), acceptedById: actor.id,
        } });
      }
      const after = await readInstallmentNoticeEligibility(tx, order.idEst);
      await sendNewInstallmentNotices(tx, this.notifications, before, after);
      const deliveries = [...currentOrder.deliveries, created];
      return deliveryPickupActions({ ...currentOrder, deliveries }, actor, true).at(-1)!;
    });

    await this.logs.log({
      action: 'CREATE',
      entityType: 'OrderDelivery',
      entityId: delivery.id,
      userId: actor.id,
      message: `${deliveryLabel(type)} #${delivery.sequence} created for Order #${order.number}.`,
      after: {
        orderId,
        type,
        status: delivery.status,
        roadMiles: delivery.roadMiles.toString(),
        additionalMiles: delivery.additionalMiles.toString(),
        total: delivery.total.toString(),
      },
    });

    if (!isStaff(role)) {
      await this.notifications.createAndSendToRoles(['admin'], {
        message: `Delivery was selected for Order #${order.number}.`,
        actionUrl: `/orders/${order.id}`,
        actionLabel: 'Open order',
        dedupeKey: `order:${order.id}:delivery:${delivery.id}:selected:admin`,
      });
    }
    return delivery;
  }

  async scheduleDelivery(
    deliveryId: number,
    dto: ScheduleDeliveryDto,
    actor: AuthUser,
  ) {
    return this.updateDelivery(deliveryId, actor, { action: 'schedule', dto });
  }

  async completeDelivery(deliveryId: number, actor: AuthUser) {
    return this.updateDelivery(deliveryId, actor, { action: 'complete' });
  }

  private async updateDelivery(
    deliveryId: number,
    actor: AuthUser,
    change: { action: 'schedule'; dto: ScheduleDeliveryDto } | { action: 'complete' },
  ) {
    const initial = await this.prisma.orderDelivery.findUnique({
      where: { id: deliveryId },
      select: {
        orderId: true,
        order: { select: { idEst: true } },
        type: true,
        status: true,
        scheduledFor: true,
        updatedAt: true,
      },
    });
    if (!initial) throw new NotFoundException('Delivery not found.');

    return this.prisma.$transaction(async (tx) => {
      // Use the same lock order as checkout and pickup before reading the live delivery.
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${initial.order.idEst} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${initial.orderId} FOR UPDATE`;
      const delivery = await tx.orderDelivery.findUnique({
        where: { id: deliveryId },
        include: {
          payment: true,
          order: {
            include: {
              status: true,
              estimate: change.action === 'complete' && orderForDeliveryInclude.estimate,
            },
          },
        },
      });
      if (!delivery || delivery.orderId !== initial.orderId ||
          delivery.order.idEst !== initial.order.idEst || delivery.type !== initial.type) {
        throw deliveryChanged();
      }
      const { order, type, status } = delivery;
      const scheduling = change.action === 'schedule';
      if (type === DeliveryType.INSTALLATION_OVERRIDE) {
        throw new BadRequestException(scheduling
          ? 'This delivery uses the accepted installation appointment and is not scheduled separately.'
          : 'Delivery with installation is completed automatically when installation starts.');
      }
      if (status === DeliveryStatus.COMPLETED || delivery.completedAt) {
        throw new ConflictException('This delivery has already been completed.');
      }
      if (status === DeliveryStatus.CANCELED || delivery.canceledAt) {
        throw new ConflictException('This delivery has been canceled.');
      }
      if ((status !== DeliveryStatus.READY_TO_SCHEDULE && status !== DeliveryStatus.SCHEDULED) ||
          !paymentIsCovered(delivery.payment)) {
        throw new BadRequestException(scheduling
          ? 'Delivery must be paid before it can be scheduled.'
          : 'Only a paid delivery can be marked completed.');
      }

      let scheduledFor: Date | undefined;
      let deliveredStatusId: number | undefined;
      if (scheduling) {
        // A valid completion may follow a reschedule. Only competing date edits conflict.
        const { expectedUpdatedAt } = change.dto;
        if (status !== initial.status ||
            delivery.scheduledFor?.getTime() !== initial.scheduledFor?.getTime() ||
            delivery.updatedAt.getTime() !== initial.updatedAt.getTime() ||
            (expectedUpdatedAt !== undefined && Date.parse(expectedUpdatedAt) !== delivery.updatedAt.getTime())) {
          throw deliveryChanged();
        }
        scheduledFor = new Date(change.dto.scheduledFor);
        if (scheduledFor.getTime() < Date.now() - 5 * 60 * 1000) {
          throw new BadRequestException('Delivery date cannot be in the past.');
        }
        await assertScheduleMilestone(tx, order.idEst, 'RELEASE');
      } else if (
        ['Preparing for pickup', 'Ready to pick up'].includes(order.status.name) &&
        order.fulfillmentMethod === OrderFulfillmentMethod.COMPANY_DELIVERY
      ) {
        await this.assertInstallationPaid(tx, order);
        const delivered = await tx.orderStatus.findUnique({ where: { name: 'Delivered' } });
        if (!delivered) throw new Error('Order status "Delivered" is not seeded.');
        deliveredStatusId = delivered.id;
      }

      const now = new Date();
      const saved = await tx.orderDelivery.updateMany({
        where: {
          id: deliveryId,
          orderId: delivery.orderId,
          type,
          status,
          scheduledFor: delivery.scheduledFor,
          completedAt: null,
          canceledAt: null,
          updatedAt: delivery.updatedAt,
        },
        data: scheduling
          ? {
              status: DeliveryStatus.SCHEDULED,
              scheduledFor,
              // Always advance the version used by the form and notification key.
              updatedAt: new Date(Math.max(now.getTime(), delivery.updatedAt.getTime() + 1)),
            }
          : { status: DeliveryStatus.COMPLETED, completedAt: now },
      });
      if (saved.count !== 1) throw deliveryChanged();
      if (deliveredStatusId !== undefined) {
        await tx.order.update({
          where: { id: order.id },
          data: {
            statusId: deliveredStatusId,
            updateStatus: now,
            fulfillmentMethod: OrderFulfillmentMethod.COMPANY_DELIVERY,
          },
        });
      }
      const updated = await tx.orderDelivery.findUnique({
        where: { id: deliveryId },
        include: deliveryInclude,
      });
      if (!updated) throw deliveryChanged();

      const label = deliveryLabel(type);
      await this.logs.log({
        action: 'UPDATE',
        entityType: 'OrderDelivery',
        entityId: deliveryId,
        userId: actor.id,
        message: scheduling
          ? `Delivery #${delivery.sequence} scheduled for Order #${order.number}.`
          : `${label} #${delivery.sequence} completed for Order #${order.number}.`,
        before: scheduling ? { status, scheduledFor: delivery.scheduledFor } : { status },
        after: scheduling
          ? { status: updated.status, scheduledFor: updated.scheduledFor }
          : { status: updated.status, completedAt: updated.completedAt },
      }, tx);
      await this.notifications.createAndSend({
        recipientId: order.userId,
        actorId: actor.id,
        message: scheduling
          ? `${label} for Order #${order.number} was scheduled.`
          : `${label} was completed for Order #${order.number}.`,
        actionUrl: `/orders/${order.id}`,
        actionLabel: scheduling ? 'View schedule' : 'Open order',
        dedupeKey: scheduling
          ? `order:${order.id}:delivery:${deliveryId}:scheduled:${updated.updatedAt.toISOString()}`
          : `order:${order.id}:delivery:${deliveryId}:completed:owner`,
      }, tx);
      return updated;
    });
  }
}
