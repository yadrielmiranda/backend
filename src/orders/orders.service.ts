import { canAccessOwner, companySalesTaxRate, descendantIds, networkPresentation } from '@/dealer-network/dealer-network';
import { assertMaterialReadyForFactory } from '@/estimates/material-revisions/material-revision-policy';
import { decimalAmount, hasRefundHistory, paidPrincipal, remainingRefundBalance, withReviewedBalance } from '@/payments/payment-accounting';
import { buildMaterialEarningsReportForRead, referralReportMaterialRelations, referralReportOrderInclude } from '@/referrals/referral-report';
import { buildDetailProfitReport } from '@/common/material-profit-presentation';
import { buildNetworkProfitBreakdown } from '@/common/network-profit-breakdown';
import { assertScheduleMilestone, buildPaymentSchedule, getPaymentSchedule, materialReleasePaymentStatus, withCurrentPaymentPlan } from '@/payment-plans/payment-schedule';
// @/orders/orders.service.ts
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import {
  GlobalParameterKey,
  InstallationJobStatus,
  Order,
  OrderExtraChargeStatus,
  OrderFulfillmentMethod,
  OrderStatus,
  PaymentStatus,
  PaymentType,
  Prisma,
} from '@prisma/client';
import Decimal from 'decimal.js';
import { PrismaService } from '@/prisma/prisma.service';
import { UpdateOrderDto } from './dto/update-order.dto';
import { NotificationsService } from '@/notifications/notifications.service';
import { AuthUser } from '@/auth/types/auth-user.type';
import { getRoleName } from '@/auth/utils/get-role-name';
import { LogsService } from '@/logs/logs.service';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import {
  CreateOrderExtraChargeDto,
  MAX_EXTRA_CHARGE_AMOUNT,
  MAX_EXTRA_CHARGE_QUANTITY,
  OrderExtraChargeAmountsDto,
  OrderExtraChargeDecision,
  PreviewOrderExtraChargeDto,
  RespondOrderExtraChargeDto,
} from './dto/order-extra-charge.dto';
import {
  canCreateInstallationExtraCharge,
  isInstallationCanceled,
  nextManualOrderStatus,
} from '@/installation/installation-flow-policy';
import { calculateEstimateDiscount, discountedInstallationTotal } from '@/estimates/discounts/estimate-discount';
import { buildEstimateInstallationSummary, estimateInstallationSummarySelect } from '@/estimates/reporting/estimate-installation-summary';
import { buildEstimateCustomerChargeSummary } from '@/estimates/estimate-customer-charges.summary';
import { orderStatusChangedMessage, orderStatusNotification } from './order-status-notification';
import { readInstallmentNoticeEligibility } from '@/payments/installment-notice-eligibility';
import { sendNewInstallmentNotices } from '@/payments/installment-notices';
import type { StandardDeliveryQuote } from '@/deliveries/standard-delivery-quote';
import { canViewEstimateFulfillment } from '@/deliveries/estimate-fulfillment-policy';
import { deliveryPickupActions } from '@/deliveries/delivery-selection-policy';
import { isPendingFactoryPo } from './order-po';
import { requiresInstallationDeliveryReview } from '@/deliveries/installation-delivery-payment';
import { isConfirmedAddressLocation } from '@/common/address-location';

const EXTRA_CHARGE_ALREADY_ANSWERED =
  'This extra charge has already been answered. Refresh the order to see its current status.';

const orderDetailsInclude = {
  ...referralReportOrderInclude,
  estimateFulfillment: true,
  estimate: { include: {
    ...referralReportMaterialRelations,
    pieces: { select: { ...referralReportMaterialRelations.pieces.select, networkPricing: true } },
    user: { select: { dealerMode: true, role: { select: { name: true } } } },
    customerCharges: true, status: true, payments: true,
    installationJob: { include: {
      quotes: { where: { status: { not: 'REJECTED' as const } }, orderBy: { version: 'desc' as const }, take: 1, include: { lines: true } },
      permit: true,
    } },
  } },
  user: { include: { role: true } },
  payment: true,
  extraCharges: {
    orderBy: { sequence: 'asc' as const },
    include: {
      lines: { orderBy: { sortOrder: 'asc' as const } },
      payment: true,
    },
  },
  deliveries: {
    orderBy: { sequence: 'asc' as const },
    include: { payment: true },
  },
} satisfies Prisma.OrderInclude;

export function orderFulfillmentPresentation(fulfillment: { choice: string; revision: string; acceptedAt: Date; quote: unknown } | null | undefined) {
  if (!fulfillment) return null;
  const quote = fulfillment.choice === 'DELIVERY' ? fulfillment.quote as StandardDeliveryQuote | null : null;
  const destination = quote?.destination;
  const deliveryQuote = destination && quote?.pricing && ['street', 'city', 'state', 'postalCode'].every(key => typeof destination[key] === 'string') &&
    typeof quote.pricing.total === 'string' && typeof quote.pricing.roadMiles === 'string'
    ? { destination: { street: destination.street, addressLine2: destination.addressLine2 ?? null, city: destination.city,
        state: destination.state, postalCode: destination.postalCode,
        ...(isConfirmedAddressLocation(destination.confirmedLocation) ? { confirmedLocation: {
          lat: destination.confirmedLocation.lat, lng: destination.confirmedLocation.lng,
        } } : {}) }, roadMiles: quote.pricing.roadMiles, total: quote.pricing.total } : null;
  return { choice: fulfillment.choice, revision: fulfillment.revision, acceptedAt: fulfillment.acceptedAt, deliveryQuote };
}

const orderListInclude = {
  ...orderDetailsInclude,
  estimate: {
    include: {
      ...referralReportMaterialRelations,
      user: { select: { dealerMode: true, role: { select: { name: true } } } },
      customerCharges: true,
      payments: true,
      status: true,
      installationJob: {
        include: {
          permit: true,
          quotes: {
            orderBy: { version: 'desc' as const },
            select: estimateInstallationSummarySelect.quotes.select,
          },
        },
      },
    },
  },
} satisfies Prisma.OrderInclude;

// Keep the complete job for pricing and payment checks. The operator's order
// view only needs its identity and stage alongside the commercial summary.
function operatorEstimate<T extends { installationJob: { id: number; status: InstallationJobStatus; canceledAt: Date | null } | null }>(estimate: T) {
  const { installationJob: job, ...summary } = estimate;
  return { ...summary, installationJob: job ? {
    id: job.id, status: isInstallationCanceled(job) ? InstallationJobStatus.CANCELED : job.status,
  } : null };
}

function withOrderEstimateSummary(estimate: Prisma.OrderGetPayload<{ include: typeof orderDetailsInclude }>['estimate']) {
  const installationSummary = buildEstimateInstallationSummary(estimate.installationJob);
  const { customerCharges, ...result } = estimate;
  return {
    ...result,
    payments: result.payments.map(withReviewedBalance),
    dealerNetwork: networkPresentation(estimate),
    manualDiscountSummary: calculateEstimateDiscount(estimate),
    installationSummary,
    customerChargesSummary: buildEstimateCustomerChargeSummary({
      estimate,
      installation: installationSummary,
      charges: customerCharges,
    }),
  };
}

function releasePaymentSummary(
  order: { status: { name: string }; estimate: Parameters<typeof materialReleasePaymentStatus>[1] },
  schedule: ReturnType<typeof buildPaymentSchedule>,
) {
  if (!['Awaiting release', 'Preparing for pickup', 'Ready to pick up'].includes(order.status?.name)) return {};
  return { materialReleasePaymentStatus: materialReleasePaymentStatus(schedule, order.estimate) };
}

async function withOrderListSummary(db: Prisma.TransactionClient, order: Prisma.OrderGetPayload<{ include: typeof orderListInclude }>, viewer?: AuthUser) {
  const job = order.estimate.installationJob;
  const reportQuote = job?.quotes.find(quote => quote.status !== 'REJECTED');
  const installationSummary = buildEstimateInstallationSummary(job
    ? { ...job, quotes: reportQuote ? [reportQuote] : [] }
    : null);
  // El resumen usa la última cotización vigente, igual que Estimates; el pago
  // conserva la cotización más reciente para respetar sus reglas de aprobación.
  const estimate = await withCurrentPaymentPlan(db, {
    ...order.estimate,
    installationJob: job ? { ...job, quotes: job.quotes.slice(0, 1) } : null,
  });
  const { customerCharges, ...estimateResult } = estimate;
  const schedule = buildPaymentSchedule({ ...estimate, order });
  const activeInstallation = job && job.status !== 'CANCELED';
  const unpaid = (charge: { status: string; total: Prisma.Decimal; payment: { status: string } | null }) =>
    charge.status === 'PAYMENT_DUE' && charge.total.gt(0) &&
    !['PAID', 'REFUNDED'].includes(charge.payment?.status ?? '');
  const installationCredit = order.estimate.payments
    .filter(payment => payment.installationJobId === job?.id && (payment.status === PaymentStatus.PAID || payment.netPaidBaseAmount != null) &&
      (payment.type === PaymentType.INSTALLATION_DEPOSIT || payment.type === PaymentType.INSTALLATION))
    .reduce((total, payment) => total.add(paidPrincipal(payment)).add(decimalAmount(payment.refundCreditAmount)), new Decimal(0));
  const legacyInstallationDue = !schedule && activeInstallation &&
    job.status === InstallationJobStatus.INSTALLATION_PAYMENT_PENDING &&
    discountedInstallationTotal(estimate, job).gt(installationCredit);
  const additionalPaymentDue = legacyInstallationDue ||
    order.deliveries.some(d => unpaid(d) && !requiresInstallationDeliveryReview(d, job)) ||
    (activeInstallation && order.extraCharges.some(unpaid));
  let paymentAnchor: 'estimate-payment' | 'order-additional-payments' | null = null;
  if (!['Canceled', 'Cancelled'].includes(order.status.name)) {
    if (schedule?.next?.status === 'DUE' || order.estimate.payments.some(p =>
      !(job?.status === 'CANCELED' && p.type === PaymentType.INSTALLATION_DEPOSIT) &&
      p.type !== PaymentType.INSTALLMENT && !p.refundReviewPending && hasRefundHistory(p) &&
      !(p.type === PaymentType.DELIVERY && order.deliveries.some(d =>
        (d.id === p.deliveryId || d.sequence === p.sequence) && requiresInstallationDeliveryReview(d, job))) &&
      remainingRefundBalance(p).gt(0) && (!schedule || [PaymentType.DELIVERY, PaymentType.EXTRA].includes(p.type as any)))) {
      paymentAnchor = 'estimate-payment';
    } else if (additionalPaymentDue) {
      paymentAnchor = 'order-additional-payments';
    }
  }
  const earningsReport = buildMaterialEarningsReportForRead(estimate, order);
  return {
    ...order,
    ...(!viewer && { pendingFactoryPo: isPendingFactoryPo(order) }),
    estimateFulfillment: !viewer || canViewEstimateFulfillment(order.estimate, viewer)
      ? orderFulfillmentPresentation(order.estimateFulfillment) : null,
    ...earningsReport,
    networkProfitBreakdown: earningsReport.earningsReview ? null : buildNetworkProfitBreakdown(order.estimate, order),
    ...releasePaymentSummary(order, schedule),
    paymentAnchor,
    estimate: {
      ...estimateResult,
      dealerNetwork: networkPresentation(order.estimate), manualDiscountSummary: calculateEstimateDiscount(order.estimate),
      installationSummary,
      customerChargesSummary: buildEstimateCustomerChargeSummary({
        estimate,
        installation: installationSummary,
        charges: customerCharges,
      }),
    },
  };
}

function extraChargeSubtotal({ quantity, unitPrice }: OrderExtraChargeAmountsDto) {
  if (!Number.isFinite(quantity) || quantity < 0.0001 || quantity > MAX_EXTRA_CHARGE_QUANTITY ||
      new Decimal(quantity).decimalPlaces() > 4) {
    throw new BadRequestException('Invalid extra-charge quantity. Use up to 4 decimal places.');
  }
  if (!Number.isFinite(unitPrice) || unitPrice < 0.01 || unitPrice > MAX_EXTRA_CHARGE_AMOUNT ||
      new Decimal(unitPrice).decimalPlaces() > 2) {
    throw new BadRequestException('Invalid extra-charge unit price. Use up to 2 decimal places.');
  }
  const subtotal = new Decimal(quantity).mul(unitPrice).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (subtotal.isZero()) return 'ZERO_SUBTOTAL';
  if (subtotal.gt(MAX_EXTRA_CHARGE_AMOUNT)) return 'AMOUNT_TOO_LARGE';
  return subtotal;
}

@Injectable()
export class OrdersService {
  constructor(
    private prisma: PrismaService,
    private notificationsService: NotificationsService,
    private logsService: LogsService,
    private installationWorkflow: InstallationWorkflowService,
  ) {}

  async findAll() {
    const orders = await this.prisma.order.findMany({
      include: orderListInclude,
      orderBy: { date: 'desc' },
    });
    return Promise.all(orders.map(order => withOrderListSummary(this.prisma, order)));
  }

  async findOne(id: number, viewer?: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: orderDetailsInclude,
    });

    if (!order) throw new NotFoundException(`Order with ID #${id} not found.`);
    const profitReport = await buildDetailProfitReport(this.prisma, { ...order.estimate, order });
    const paymentSchedule = await getPaymentSchedule(this.prisma, order.idEst);
    return {
      ...order,
      ...(viewer && { deliveries: deliveryPickupActions(order, viewer, true) }),
      estimateFulfillment: orderFulfillmentPresentation(order.estimateFulfillment),
      ...profitReport,
      ...releasePaymentSummary(order, paymentSchedule),
      paymentSchedule,
      estimate: withOrderEstimateSummary(order.estimate),
    };
  }

  async findAllStatuses(): Promise<OrderStatus[]> {
    return this.prisma.orderStatus.findMany({ orderBy: { id: 'asc' } });
  }

  async update(
    id: number,
    updateOrderDto: UpdateOrderDto,
    actor: AuthUser,
  ): Promise<Order> {
    if (updateOrderDto.poNumber !== undefined || updateOrderDto.rateReal !== undefined) {
      throw new BadRequestException('Import the factory JSON to set the PO and real factory cost.');
    }
    const current = await this.prisma.order.findUnique({
      where: { id },
      include: {
        status: true,
        estimate: {
          include: {
            user: { include: { role: true } },
            customerCharges: true,
            installationJob: {
              include: {
                permit: true,
                quotes: {
                  where: { status: 'APPROVED' },
                  orderBy: { version: 'desc' },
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
        user: { include: { role: true } },
      },
    });

    if (!current)
      throw new NotFoundException(`Order with ID #${id} not found.`);

    let nextStatus: { id: number; name: string } | null = null;

    if (updateOrderDto.statusId !== undefined) {
      nextStatus = await this.prisma.orderStatus.findUnique({
        where: { id: updateOrderDto.statusId },
        select: { id: true, name: true },
      });

      if (!nextStatus) {
        throw new NotFoundException(
          `OrderStatus with ID #${updateOrderDto.statusId} not found.`,
        );
      }
    }

    const statusWillChange =
      updateOrderDto.statusId !== undefined &&
      updateOrderDto.statusId !== current.statusId;

    // comentario en espanol: las transiciones operativas son secuenciales.
    if (statusWillChange && nextStatus) {
      if (['Installation in progress', 'Installed'].includes(nextStatus.name)) {
        throw new BadRequestException(
          'Start and complete installation from the Installation workflow.',
        );
      }

      let releaseCovered = true;
      if (
        ['In production', 'Awaiting release', 'Preparing for pickup'].includes(
          current.status.name,
        )
      ) {
        const releaseSchedule = await getPaymentSchedule(
          this.prisma,
          current.idEst,
        );
        releaseCovered = releaseSchedule ? releaseSchedule.canRelease : true;
      }
      const expected = nextManualOrderStatus(current.status.name, {
        releaseCovered,
        fulfillmentMethod: current.fulfillmentMethod,
      });
      if (expected !== nextStatus.name) {
        if (current.status.name === 'Awaiting release' && !releaseCovered) {
          throw new BadRequestException(
            'The release installment must be covered before this order can advance.',
          );
        }
        if (current.status.name === 'Preparing for pickup') {
          throw new BadRequestException(
            'Choose pickup or factory pickup before marking this order Ready to pick up. Delivery and installation continue from their own workflow.',
          );
        }
        if (current.status.name === 'Ready to pick up') {
          throw new BadRequestException(
            'Complete this order from its Pickup & Delivery workflow.',
          );
        }
        throw new BadRequestException(
          `Order status must advance from "${current.status.name}" to ${expected ? `"${expected}"` : 'its fulfillment workflow'}.`,
        );
      }

      if (nextStatus.name === 'Ready to pick up') {
        if (
          current.fulfillmentMethod !== OrderFulfillmentMethod.CUSTOMER_PICKUP &&
          current.fulfillmentMethod !== OrderFulfillmentMethod.FACTORY_PICKUP
        ) {
          throw new BadRequestException(
            'Ready to pick up is available only for pickup or factory pickup.',
          );
        }
        await assertScheduleMilestone(this.prisma, current.idEst, 'RELEASE');
      }

      const installation = current.estimate.installationJob;
      if (
        nextStatus.name === 'Delivered' &&
        installation &&
        installation.status !== InstallationJobStatus.CANCELED
      ) {
        const quote = installation.quotes[0];
        if (!quote) {
          throw new BadRequestException(
            'An approved installation quote is required before delivery.',
          );
        }
        const paidInstallation = installation.payments.reduce(
          (sum, payment) => sum.add(paidPrincipal(payment)).add(decimalAmount(payment.refundCreditAmount)),
          new Decimal(0),
        );
        const schedule = await assertScheduleMilestone(this.prisma, current.idEst, 'RELEASE');
        if (!schedule && paidInstallation.lt(discountedInstallationTotal(current.estimate, installation))) {
          throw new BadRequestException(
            'Installation must be paid before an installation order can be marked Delivered.',
          );
        }
      }

      const requiresPO = [
        'In production',
        'Awaiting release',
        'Preparing for pickup',
        'Ready to pick up',
        'Delivered',
      ].includes(nextStatus.name);

      if (requiresPO) {
        const finalPo = current.poNumber?.trim();

        if (!finalPo) {
          throw new BadRequestException(
            `PO Number is required before moving the order to "${nextStatus.name}".`,
          );
        }
      }
    }

    const preparing = statusWillChange && nextStatus?.name === 'Preparing for pickup';
    const data: Prisma.OrderUpdateInput = {
      ...(updateOrderDto.statusId !== undefined && {
        statusId: updateOrderDto.statusId,
      }),
      ...(statusWillChange && { updateStatus: new Date() }),
    };

    const updated = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${current.idEst} FOR UPDATE`;
      const live = await tx.order.findUnique({
        where: { id },
        select: {
          statusId: true, updatedAt: true,
          ...(preparing && { estimate: { select: { installationJob: { select: { status: true, canceledAt: true } } } } }),
        },
      });
      if (!live || live.statusId !== current.statusId || live.updatedAt.getTime() !== current.updatedAt.getTime())
        throw new ConflictException('This order changed. Refresh it before updating its status.');
      // An installation can be canceled before preparation without updating the order itself.
      const job = preparing ? live.estimate.installationJob : current.estimate.installationJob;
      const installationActive = Boolean(job && !isInstallationCanceled(job));
      if (preparing) {
        data.fulfillmentMethod = installationActive
          ? OrderFulfillmentMethod.INSTALLATION_DELIVERY
          : OrderFulfillmentMethod.UNDECIDED;
        data.fulfillmentSelectedAt = installationActive ? new Date() : null;
        data.pickupCompletedAt = null;
      }
      if (statusWillChange) await assertMaterialReadyForFactory(tx, current.idEst);
      const before = statusWillChange ? await readInstallmentNoticeEligibility(tx, current.idEst) : null;
      const saved = await tx.order.update({
        where: { id },
        data,
        include: {
          status: true,
          estimate: { include: { user: true } },
          user: { include: { role: true } },
          payment: true,
          extraCharges: {
            orderBy: { sequence: 'asc' },
            include: {
              lines: { orderBy: { sortOrder: 'asc' } },
              payment: true,
            },
          },
          deliveries: {
            orderBy: { sequence: 'asc' },
            include: { payment: true },
          },
        },
      });
      if (statusWillChange) {
        if (saved.status.name === 'Preparing for pickup') {
          await this.installationWorkflow.markOrderReady(tx, saved.idEst);
        }
        const after = await readInstallmentNoticeEligibility(tx, saved.idEst);
        const status = {
          orderId: saved.id,
          orderNumber: saved.number,
          statusName: saved.status.name,
          fulfillmentMethod: saved.fulfillmentMethod,
          installationActive,
        };
        await sendNewInstallmentNotices(tx, this.notificationsService, before, after, {
          status: {
            ...orderStatusNotification(status),
            changedMessage: orderStatusChangedMessage(status),
            recipientId: saved.estimate.idUser,
            actorId: actor.id,
            dedupeKey: `order:${saved.id}:status:${saved.statusId}:${saved.updateStatus.toISOString()}`,
          },
        });
      }
      return saved;
    });

    // =====================================================
    // LOGS (EventLog + TempLog)
    // - EventLog: liviano y permanente
    // - TempLog: before/after/meta (temporal, para borrar cada X días)
    // =====================================================
    const actorRole = getRoleName(actor) ?? null;

    // comentario en espanol: calculamos qué campos realmente cambiaron (para auditoría)
    const changedFields: string[] = [];
    if (statusWillChange) changedFields.push('statusId');
    await this.logsService.log({
      action: 'UPDATE',
      entityType: 'Order',
      entityId: updated.id,
      userId: actor.id, // ✅ quien hizo el cambio
      message: statusWillChange
        ? `Order status changed: "${current.status?.name ?? ''}" -> "${updated.status?.name ?? ''}"`
        : 'Order updated',

      // comentario en espanol: snapshot corto, NO toda la orden
      before: {
        id: current.id,
        statusId: current.statusId,
        statusName: current.status?.name ?? null,
        poNumber: current.poNumber ?? null,
        rateReal: current.rateReal ?? null,
        netProfitReal: current.netProfitReal ?? null,
        updateStatus: current.updateStatus ?? null,
      },
      after: {
        id: updated.id,
        statusId: updated.statusId,
        statusName: updated.status?.name ?? null,
        poNumber: updated.poNumber ?? null,
        rateReal: updated.rateReal ?? null,
        netProfitReal: updated.netProfitReal ?? null,
        updateStatus: updated.updateStatus ?? null,
      },

      // comentario en espanol: meta MINIMA (sin payload interno del DTO)
      meta: {
        changedFields,
        statusWillChange,
        fromStatus: current.status?.name ?? null,
        toStatus: updated.status?.name ?? null,
        actorRole,
        targetUserId: current.userId, // dueño de la orden (para auditoría)
      },
    });

    return updated;
  }

  previewExtraChargeSubtotals(dto: PreviewOrderExtraChargeDto) {
    return {
      lines: dto.lines.map((line) => {
        const result = extraChargeSubtotal(line);
        return typeof result === 'string' ? { error: result } : { subtotal: result.toFixed(2) };
      }),
    };
  }

  async createExtraCharge(
    orderId: number,
    dto: CreateOrderExtraChargeDto,
    actor: AuthUser,
  ) {
    const created = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          status: true,
          user: true,
          estimate: {
            include: {
              user: { select: { dealerMode: true, role: { select: { name: true } } } },
              customerCharges: true,
              installationJob: {
                include: {
                  permit: true,
                  quotes: {
                    where: { status: 'APPROVED' },
                    orderBy: { version: 'desc' },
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
        },
      });
      if (!order) {
        throw new NotFoundException(`Order with ID #${orderId} not found.`);
      }

      const installation = order.estimate.installationJob;
      if (
        !installation ||
        installation.status === InstallationJobStatus.CANCELED
      ) {
        throw new BadRequestException(
          'Installation extra charges require an installation order.',
        );
      }
      if (!canCreateInstallationExtraCharge(order.status.name)) {
        throw new BadRequestException(
          'Extra charges can be created after the installation order is Delivered.',
        );
      }

      const quote = installation.quotes[0];
      if (!quote) {
        throw new BadRequestException(
          'An approved installation quote is required.',
        );
      }
      const installationPaid = installation.payments.reduce(
        (sum, payment) => sum.add(paidPrincipal(payment)).add(decimalAmount(payment.refundCreditAmount)),
        new Decimal(0),
      );
      if (!order.estimate.paymentPlanSnapshot && installationPaid.lt(discountedInstallationTotal(order.estimate, installation))) {
        throw new BadRequestException(
          'Installation must be paid before creating extra charges.',
        );
      }

      const taxParameter = await tx.globalParameter.findUnique({
        where: { key: GlobalParameterKey.SALES_TAX },
      });
      const taxRate = companySalesTaxRate(order.user, taxParameter?.value.toString() ?? 0);
      if (taxRate.lt(0) || taxRate.gt(1)) {
        throw new BadRequestException(
          'Sales tax must be stored as a decimal fraction between 0 and 1.',
        );
      }

      const lines = dto.lines.map((line, index) => {
        const subtotal = extraChargeSubtotal(line);
        if (subtotal === 'ZERO_SUBTOTAL') {
          throw new BadRequestException('Each extra-charge line must have a subtotal of at least $0.01.');
        }
        if (subtotal === 'AMOUNT_TOO_LARGE') {
          throw new BadRequestException('Extra-charge subtotal exceeds the maximum amount.');
        }
        const taxable = line.taxable === true;
        const taxAmount = taxable
          ? subtotal.mul(taxRate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          : new Decimal(0);
        return {
          description: line.description.trim(),
          quantity: new Prisma.Decimal(line.quantity),
          unitPrice: new Prisma.Decimal(line.unitPrice),
          taxable,
          subtotal: new Prisma.Decimal(subtotal.toFixed(2)),
          taxAmount: new Prisma.Decimal(taxAmount.toFixed(2)),
          total: new Prisma.Decimal(subtotal.add(taxAmount).toFixed(2)),
          sortOrder: index,
        };
      });
      if (lines.some((line) => !line.description)) {
        throw new BadRequestException(
          'Every extra-charge line requires a description.',
        );
      }

      const subtotal = lines.reduce(
        (sum, line) => sum.add(line.subtotal.toString()),
        new Decimal(0),
      );
      const taxAmount = lines.reduce(
        (sum, line) => sum.add(line.taxAmount.toString()),
        new Decimal(0),
      );
      const total = subtotal.add(taxAmount);
      if (total.lte(0) || total.gt(MAX_EXTRA_CHARGE_AMOUNT)) {
        throw new BadRequestException('Extra-charge total including tax must be between $0.01 and $9,999,999,999.99.');
      }
      const latest = await tx.orderExtraCharge.findFirst({
        where: { orderId },
        orderBy: { sequence: 'desc' },
        select: { sequence: true },
      });

      return tx.orderExtraCharge.create({
        data: {
          orderId,
          sequence: (latest?.sequence ?? 0) + 1,
          status: OrderExtraChargeStatus.PENDING_CUSTOMER_APPROVAL,
          subtotal: new Prisma.Decimal(subtotal.toFixed(2)),
          taxRateSnapshot: new Prisma.Decimal(taxRate.toFixed(4)),
          taxAmount: new Prisma.Decimal(taxAmount.toFixed(2)),
          total: new Prisma.Decimal(total.toFixed(2)),
          notes: dto.notes?.trim() || null,
          createdById: actor.id,
          submittedAt: new Date(),
          lines: { create: lines },
        },
        include: {
          lines: { orderBy: { sortOrder: 'asc' } },
          payment: true,
        },
      });
    });

    await this.logsService.log({
      action: 'CREATE',
      entityType: 'OrderExtraCharge',
      entityId: created.id,
      userId: actor.id,
      message: `Extra charge #${created.sequence} created for Order #${orderId}.`,
      after: {
        orderId,
        sequence: created.sequence,
        total: created.total.toString(),
        status: created.status,
      },
    });
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { userId: true, number: true },
    });
    await this.notificationsService.createAndSend({
      recipientId: order.userId,
      actorId: actor.id,
      message: `Extra charge #${created.sequence} for Order #${order.number} needs your approval.`,
      actionUrl: `/orders/${orderId}`,
      actionLabel: 'Review charge',
      dedupeKey: `order:${orderId}:extra:${created.id}:approval:owner`,
    });
    return created;
  }

  async respondExtraCharge(
    chargeId: number,
    dto: RespondOrderExtraChargeDto,
    actor: AuthUser,
  ) {
    const target = await this.prisma.orderExtraCharge.findUnique({
      where: { id: chargeId },
      select: { orderId: true, order: { select: { idEst: true, userId: true } } },
    });
    if (!target || target.order.userId !== actor.id) {
      throw new NotFoundException('Extra charge not found.');
    }

    const { orderId, order: { idEst: estimateId } } = target;
    const approved = dto.decision === OrderExtraChargeDecision.APPROVE;
    return this.prisma.$transaction(async (tx) => {
      // Both decisions share the payment lock. Only trust the state read after acquiring it.
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
      const charge = await tx.orderExtraCharge.findUnique({
        where: { id: chargeId },
        select: {
          orderId: true, status: true,
          order: { select: { idEst: true, userId: true, number: true } },
        },
      });
      if (!charge || charge.orderId !== orderId || charge.order.idEst !== estimateId ||
          charge.order.userId !== actor.id) {
        throw new NotFoundException('Extra charge not found.');
      }
      if (charge.status === OrderExtraChargeStatus.DRAFT || charge.status === OrderExtraChargeStatus.CANCELED) {
        throw new BadRequestException('This extra charge is not awaiting customer approval.');
      }
      if (charge.status !== OrderExtraChargeStatus.PENDING_CUSTOMER_APPROVAL) {
        throw new ConflictException(EXTRA_CHARGE_ALREADY_ANSWERED);
      }

      const before = approved ? await readInstallmentNoticeEligibility(tx, estimateId) : null;
      const response = await tx.orderExtraCharge.updateMany({
        where: { id: chargeId, orderId, status: OrderExtraChargeStatus.PENDING_CUSTOMER_APPROVAL },
        data: {
          status: approved ? OrderExtraChargeStatus.PAYMENT_DUE : OrderExtraChargeStatus.REJECTED,
          decisionComment: dto.comment?.trim() || null,
          respondedById: actor.id,
          respondedAt: new Date(),
        },
      });
      if (response.count !== 1) throw new ConflictException(EXTRA_CHARGE_ALREADY_ANSWERED);
      const updated = await tx.orderExtraCharge.findUniqueOrThrow({
        where: { id: chargeId },
        include: { lines: { orderBy: { sortOrder: 'asc' } }, payment: true },
      });
      if (approved) {
        const after = await readInstallmentNoticeEligibility(tx, estimateId);
        await sendNewInstallmentNotices(tx, this.notificationsService, before, after);
      }

      const decision = approved ? 'approved' : 'rejected';
      await this.logsService.log({
        action: 'UPDATE',
        entityType: 'OrderExtraCharge',
        entityId: updated.id,
        userId: actor.id,
        message: `Extra charge #${updated.sequence} ${decision}.`,
        before: { status: charge.status },
        after: { status: updated.status },
      }, tx);
      const notice = {
        message: `The project owner ${decision} extra charge #${updated.sequence} for Order #${charge.order.number}.`,
        actionUrl: `/orders/${orderId}`,
        actionLabel: 'Review response',
      };
      const dedupeKey = `order:${orderId}:extra:${updated.id}:response:${updated.status}`;
      await this.notificationsService.createAndSend({
        ...notice, recipientId: updated.createdById, actorId: actor.id, dedupeKey: `${dedupeKey}:creator`,
      }, tx);
      await this.notificationsService.createAndSendToRoles(
        ['admin'],
        { ...notice, dedupeKey: `${dedupeKey}:admin` },
        { excludeUserIds: [updated.createdById, actor.id], db: tx },
      );
      return updated;
    }, { maxWait: 15000, timeout: 60000 });
  }

  async findAllForUser(user: AuthUser) {
    const roleName = getRoleName(user);

    if (roleName === 'admin' || roleName === 'operator') {
      const orders = await this.findAll();
      return roleName === 'operator'
        ? orders.map(order => ({ ...order, estimate: operatorEstimate(order.estimate) }))
        : orders;
    }

    const orders = await this.prisma.order.findMany({
      where: { userId: { in: await descendantIds(this.prisma, user) } },
      include: orderListInclude,
      orderBy: { date: 'desc' },
    });
    return Promise.all(orders.map(async (order) => ({
      ...await withOrderListSummary(this.prisma, order, user),
      deliveries: order.deliveries.map((delivery) => ({
        ...delivery,
        internalReason: null,
      })),
    })));
  }

  async findOneForUser(id: number, user: AuthUser) {
    const roleName = getRoleName(user);

    if (roleName === 'admin' || roleName === 'operator') {
      const order = await this.findOne(id, user);
      return roleName === 'operator' ? { ...order, estimate: operatorEstimate(order.estimate) } : order;
    }

    const order = await this.prisma.order.findUnique({
      where: { id },
      include: orderDetailsInclude,
    });

    if (!order) throw new NotFoundException(`Order with ID #${id} not found.`);

    const paymentSchedule = await getPaymentSchedule(this.prisma, order.idEst);
    const estimate = withOrderEstimateSummary(order.estimate);
    const earnings = await buildDetailProfitReport(this.prisma, { ...order.estimate, order });
    if (!await canAccessOwner(this.prisma, order.userId, user)) {
      throw new NotFoundException(`Order with ID #${id} not found.`);
    }

    const canSeeSelection = canViewEstimateFulfillment(order.estimate, user);
    return {
      ...order,
      estimateFulfillment: canSeeSelection
        ? orderFulfillmentPresentation(order.estimateFulfillment) : null,
      ...earnings,
      estimate,
      ...releasePaymentSummary(order, paymentSchedule),
      paymentSchedule,
      deliveries: deliveryPickupActions(order, user, canSeeSelection).map((delivery) => ({
        ...delivery,
        internalReason: null,
      })),
    };
  }
}
