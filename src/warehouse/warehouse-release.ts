import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { assertScheduleMilestone } from '@/payment-plans/payment-schedule';
import {
  decimalAmount,
  paidPrincipal,
  paymentIsCovered,
} from '@/payments/payment-accounting';
import { discountedInstallationTotal } from '@/estimates/discounts/estimate-discount';
import { isInstallationCanceled } from '@/installation/installation-flow-policy';
import { assertWarehouseFulfillment } from './factory-fulfillment';
import { installationDestination } from './warehouse-installation';

// Una salida física conserva los requisitos comerciales de Pickup & Delivery.
export async function assertWarehouseRelease(
  tx: Prisma.TransactionClient,
  estimateId: number,
) {
  await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
  const order = await tx.order.findUnique({
    where: { idEst: estimateId },
    include: {
      status: true,
      payment: true,
      deliveries: { include: { payment: true } },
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
                  type: { in: ['INSTALLATION', 'INSTALLATION_DEPOSIT'] },
                },
              },
            },
          },
        },
      },
    },
  });
  const preparingForCompanyFulfillment =
    order?.status.name === 'Preparing for pickup' &&
    ['COMPANY_DELIVERY', 'INSTALLATION_DELIVERY'].includes(
      order.fulfillmentMethod,
    );
  if (
    !order ||
    (!preparingForCompanyFulfillment &&
      ![
        'Ready to pick up',
        'Picked up',
        'Delivered',
        'Installation in progress',
        'Installed',
      ].includes(order.status.name))
  ) {
    throw new BadRequestException(
      'The order must be ready for its selected pickup, delivery or installation workflow before releasing parts.',
    );
  }
  assertWarehouseFulfillment(order, 'RELEASE');
  const installation = order.estimate.installationJob;
  // Older cancellations could leave a delivery method with no installation to fulfill it.
  if (order.fulfillmentMethod === 'INSTALLATION_DELIVERY' &&
      ['Preparing for pickup', 'Ready to pick up'].includes(order.status.name) &&
      (!installation || isInstallationCanceled(installation))) {
    throw new BadRequestException(
      'This order is no longer assigned to an active installation. Review Pickup or Delivery before releasing parts.',
    );
  }
  if (order.fulfillmentMethod === 'UNDECIDED')
    throw new BadRequestException(
      'Choose Pickup or Delivery on the order before releasing parts.',
    );
  const schedule = await assertScheduleMilestone(tx, estimateId, 'RELEASE');
  if (!schedule && !paymentIsCovered(order.payment))
    throw new BadRequestException(
      'Material payment must be covered before releasing parts.',
    );
  if (!schedule && installation && installation.status !== 'CANCELED') {
    const paid = installation.payments.reduce(
      (sum, p) =>
        sum.add(paidPrincipal(p)).add(decimalAmount(p.refundCreditAmount)),
      new Decimal(0),
    );
    if (
      !installation.quotes[0] ||
      paid.lt(discountedInstallationTotal(order.estimate, installation)) ||
      installation.payments.some((p) => p.refundReviewPending)
    ) {
      throw new BadRequestException(
        'Installation payment must be covered before releasing parts.',
      );
    }
  }
  if (
    order.fulfillmentMethod === 'COMPANY_DELIVERY' &&
    !order.deliveries.some(
      (d) =>
        ['READY_TO_SCHEDULE', 'SCHEDULED', 'COMPLETED'].includes(d.status) &&
        paymentIsCovered(d.payment),
    )
  )
    throw new BadRequestException(
      'Delivery payment must be covered before releasing parts.',
    );
  return {
    installation: ['INSTALLATION_DELIVERY', 'COMPANY_DELIVERY'].includes(order.fulfillmentMethod)
      ? installationDestination(installation) : null,
  };
}
