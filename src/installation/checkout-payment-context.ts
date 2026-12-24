import { billingAccountId, billingEstimate } from '@/dealer-network/dealer-network';
import { fulfillmentInclude } from '@/deliveries/estimate-fulfillment-policy';
import { requiresInstallationDeliveryReview } from '@/deliveries/installation-delivery-payment';
import { assertNetworkEstimateCanProceed } from '@/dealer-network/network-access';
import { assertNoPendingMaterialRevision } from '@/estimates/material-revisions/material-revision-policy';
import { assertEstimateNotCanceled } from '@/estimates/estimate-lifecycle-policy';
import { assertNewPaymentAllowed, hasPendingCheckout } from '@/estimates/estimate-payment-expiry';
import { decimalAmount, hasRefundHistory, paidPrincipal, remainingRefundBalance, type AccountedPayment } from '@/payments/payment-accounting';
import { advanceProcessingComponents, buildInstallationProcessingShare, withInstallationProcessingShare, installmentProcessingComponents, refundedProcessingComponents, singleProcessingComponent, type ProcessingComponents } from '@/payments/processing-cost-snapshot';
import { honorsFirstOrderDeposit, installmentContext, scheduleAmounts, type InstallmentPreviewReads } from '@/payment-plans/payment-schedule';
import { hasSeparateInstallation, planSnapshot } from '@/payment-plans/payment-plan';
import { INSTALLATION_DEPOSIT_TERMS } from './installation-deposit-terms';
import { allocateProjectPrincipal, installmentBasis, priorityPolicy } from '@/payments/priority-allocation';
import { assertCompleteEstimateCustomer } from '@/estimates/estimate-customer-details';
import { calculateEstimateDiscount, discountedInstallationTotal, discountAllocations, estimateDiscountConfig } from '@/estimates/discounts/estimate-discount';
import { internalCustomerChargeAdditionsForEstimate } from '@/estimates/estimate-customer-charges.summary';
import { promotionExpired, expiredPromotionMessage } from '@/promotions/promotion-pricing';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { DeliveryStatus, GlobalParameterKey, InstallationJobStatus, InstallationPermitStatus, InstallationQuoteStatus, OrderExtraChargeStatus, PaymentType, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { calculateInstallationBalance, hasStartedInstallationPayment } from './installation-flow-policy';

export const checkoutEstimateInclude = {
  customerCharges: true,
  ...fulfillmentInclude,
  user: {
    select: {
      dealerMode: true,
      id: true,
      parentDealerId: true,
      networkSuspended: true,
      isActive: true,
      deletedAt: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      street: true,
      addressLine2: true,
      city: true,
      state: true,
      postalCode: true,
      role: { select: { name: true } },
    },
  },
  status: true,
  order: {
    include: {
      status: true,
      deliveries: { orderBy: { sequence: 'asc' } },
    },
  },
  installationJob: {
    include: {
      permit: true,
      quotes: { orderBy: { version: 'desc' }, take: 1, include: { lines: true } },
    },
  },
} satisfies Prisma.EstimateInclude;
type CheckoutEstimate = Prisma.EstimateGetPayload<{ include: typeof checkoutEstimateInclude }>;

export function installationDepositPrincipal(
  snapshot: Decimal.Value | { toString(): string },
  discount: ReturnType<typeof calculateEstimateDiscount>,
) {
  const deposit = decimalAmount(snapshot);
  return discount ? Decimal.min(deposit, discount.installation.total) : deposit;
}

// Receipts and reviewed credits count toward installation. Card fees never do.
export function installationPaymentCredits(payments: readonly (AccountedPayment & { type: string })[]) {
  let deposit = new Decimal(0);
  let installation = new Decimal(0);
  for (const payment of payments) {
    if (payment.type !== PaymentType.INSTALLATION_DEPOSIT && payment.type !== PaymentType.INSTALLATION) continue;
    const credited = paidPrincipal(payment).add(decimalAmount(payment.refundCreditAmount));
    if (payment.type === PaymentType.INSTALLATION_DEPOSIT) deposit = deposit.add(credited);
    else installation = installation.add(credited);
  }
  return { deposit, installation, total: deposit.add(installation) };
}

// Owned by one preview loop. Writes always read the current state under their own lock.
export type CheckoutPreviewReads = InstallmentPreviewReads & {
  estimate?: CheckoutEstimate;
  surchargeFraction?: Decimal;
};

async function readSurchargeFraction(tx: Prisma.TransactionClient) {
  const parameter = await tx.globalParameter.findUnique({
    where: { key: GlobalParameterKey.CARD_SURCHARGE_PERCENT },
  });
  return new Decimal(parameter?.value.toString() ?? 0);
}

export async function getCheckoutPaymentContext(
  estimateId: number,
  type: PaymentType,
  sequence: number | undefined,
  installationDepositTermsAccepted: boolean | undefined,
  user: AuthUser,
  tx: Prisma.TransactionClient,
  options: { preview?: boolean; allowAdvance?: boolean; reads?: CheckoutPreviewReads } = {},
  loadedEstimate?: CheckoutEstimate,
) {
  if (!options.preview) await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
  const shared = options.preview && options.reads?.tx === tx && options.reads.estimateId === estimateId
    ? options.reads : undefined;
  const estimate = (options.preview ? loadedEstimate ?? shared?.estimate : undefined) ?? await tx.estimate.findUnique({
    where: { id: estimateId },
    include: checkoutEstimateInclude,
  });
  if (!estimate || billingAccountId(estimate) !== user.id) {
    throw new NotFoundException(`Estimate #${estimateId} not found.`);
  }
  if (shared) shared.estimate = estimate;
  const billing = billingEstimate(estimate);
  assertEstimateNotCanceled(estimate);
  await assertNetworkEstimateCanProceed(tx, estimate);

  if (!options.preview && [PaymentType.MATERIAL, PaymentType.INSTALLMENT, PaymentType.INSTALLATION, PaymentType.PERMIT].includes(type as any))
    await assertNoPendingMaterialRevision(tx, estimateId);
  if (promotionExpired(estimate)) throw new BadRequestException(expiredPromotionMessage);
  if (!hasPendingCheckout(estimate)) assertNewPaymentAllowed(estimate);

  const job =
    estimate.installationJob?.status === InstallationJobStatus.CANCELED
      ? null
      : estimate.installationJob;
  if (job?.dealerMeasurementsAcceptedAt && !options.preview && type !== PaymentType.INSTALLATION_DEPOSIT) {
    assertCompleteEstimateCustomer(estimate, 'installation-payment');
  }
  if (estimate.paymentPlanSnapshot && [PaymentType.MATERIAL, PaymentType.INSTALLATION, PaymentType.PERMIT].includes(type as any)) throw new BadRequestException('Use the payment schedule for this estimate.');
  const manualDiscount = calculateEstimateDiscount(estimate, job);
  const additions = internalCustomerChargeAdditionsForEstimate(estimate, job);
  if (manualDiscount && !options.preview) {
    const config = estimateDiscountConfig(estimate.manualDiscount)!;
    if (!config.lockedAt) {
      estimate.manualDiscount = {
        ...config,
        checkoutAllocations: discountAllocations(manualDiscount),
        ...(manualDiscount.materialDiscountBasis === 'BEFORE_TAX' ? {
          materialDiscountBasis: 'BEFORE_TAX',
          checkoutMaterialNetDiscount: manualDiscount.material.netDiscount,
        } : {}),
      };
      await tx.estimate.update({ where: { id: estimateId }, data: { manualDiscount: estimate.manualDiscount } });
    }
  }
  let baseAmount: Decimal;
  let processingComponents: ProcessingComponents | undefined;
  const plan = planSnapshot(estimate.paymentPlanSnapshot);
  const separate = hasSeparateInstallation(plan);
  const priority = (type === PaymentType.INSTALLATION_DEPOSIT || type === PaymentType.INSTALLMENT) &&
    !(separate && honorsFirstOrderDeposit(job))
    ? priorityPolicy(plan, job?.id, estimate.payments, estimate.order) : null;
  const useInstallationTerms = type === PaymentType.INSTALLATION_DEPOSIT && priority && separate && !job?.depositTermsAcceptedAt;
  let description: string;
  let requiresCityFeeAcceptance = false;
  let cityFeeAmount: string | undefined;
  let paymentSequence = 1;
  let extraCharge: Prisma.OrderExtraChargeGetPayload<{}> | null = null;
  let delivery: Prisma.OrderDeliveryGetPayload<{}> | null = null;

  if (type === PaymentType.INSTALLATION_DEPOSIT && estimate.installationJob?.status === InstallationJobStatus.CANCELED)
    throw new ConflictException('The installation deposit is not available for payment.');
  const refundedPayment = estimate.payments.find(p => p.type === type && p.sequence === (sequence ?? 1));
  if (refundedPayment?.refundReviewPending && type !== PaymentType.INSTALLMENT) {
    throw new ConflictException('This refund is under administrative review. No replacement payment is available yet.');
  }
  if (type !== PaymentType.INSTALLMENT && hasRefundHistory(refundedPayment)) {
    baseAmount = remainingRefundBalance(refundedPayment!);
    // Reutiliza el desglose congelado; un histórico sin él conserva asignación pendiente.
    if ([PaymentType.MATERIAL, PaymentType.INSTALLATION, PaymentType.INSTALLATION_DEPOSIT].includes(type as any)) {
      processingComponents = refundedProcessingComponents(refundedPayment!.processingCostSnapshot, baseAmount);
    }
    paymentSequence = refundedPayment!.sequence;
    description = `Reviewed ${type.toLowerCase().replaceAll('_', ' ')} balance — Estimate #${estimate.number}`;
    if (refundedPayment!.deliveryId) delivery = await tx.orderDelivery.findUnique({ where: { id: refundedPayment!.deliveryId } });
    if (refundedPayment!.extraChargeId) extraCharge = await tx.orderExtraCharge.findUnique({ where: { id: refundedPayment!.extraChargeId } });
    if (baseAmount.lte(0)) throw new ConflictException('This charge is already covered.');
  } else if (type === PaymentType.INSTALLATION_DEPOSIT) {
    if (
      !job ||
      job.dealerMeasurementsAcceptedAt ||
      job.status !== InstallationJobStatus.DEPOSIT_PAYMENT_PENDING
    ) {
      throw new BadRequestException(
        'The installation deposit is not available for payment.',
      );
    }
    const quote = job.quotes[0];
    if (!quote || quote.status !== InstallationQuoteStatus.DRAFT) {
      throw new BadRequestException(
        'A preliminary installation quote is required before deposit payment.',
      );
    }
    if (!options.preview && job.installationAddressConfirmedAt === null && !hasStartedInstallationPayment(estimate.payments)) {
      throw new BadRequestException('Edit the installation request and confirm its address before paying the deposit.');
    }
    if (!options.preview) {
      assertCompleteEstimateCustomer(estimate, 'deposit');
    }
    if (
      !options.preview &&
      installationDepositTermsAccepted !== true &&
      !job.depositTermsAcceptedAt
    ) {
      throw new BadRequestException(
        'Accept the non-refundable installation deposit terms before payment.',
      );
    }
    if (!options.preview && !job.depositTermsAcceptedAt) {
      await tx.installationJob.update({
        where: { id: job.id },
        data: { depositTermsAcceptedAt: new Date(),
          ...(useInstallationTerms && { depositTermsSnapshot: INSTALLATION_DEPOSIT_TERMS }) },
      });
    }
    baseAmount = installationDepositPrincipal(job.depositAmountSnapshot, manualDiscount);
    paymentSequence = 1;
    description = `Non-refundable installation deposit — Estimate #${estimate.number}`;
  } else if (type === PaymentType.PERMIT) {
    if (
      !job?.permit ||
      job.permit.status !== InstallationPermitStatus.PAYMENT_PENDING
    ) {
      throw new BadRequestException(
        'Permit Fee is not available for payment.',
      );
    }
    const quote = job.quotes[0];
    if (
      !quote ||
      quote.status !== InstallationQuoteStatus.APPROVED ||
      job.status !== InstallationJobStatus.PERMIT_PAYMENT_PENDING
    ) {
      throw new BadRequestException(
        'Remeasurement and customer approval must be completed before Permit payment.',
      );
    }
    baseAmount = new Decimal(manualDiscount?.permit.total ?? job.permit.permitFeeSnapshot.toString()).add(additions.permit);
    description = `Permit Fee — Estimate #${estimate.number}`;
  } else if (type === PaymentType.INSTALLMENT) {
    const installment = await installmentContext(tx, estimateId, sequence, Boolean(options.preview), Boolean(options.allowAdvance), shared);
    if (job && !options.preview) assertCompleteEstimateCustomer(estimate, 'installation-payment');
    requiresCityFeeAcceptance = installment.row.kind === 'CITY_FEE';
    if (requiresCityFeeAcceptance) cityFeeAmount = installment.row.amount;
    baseAmount = new Decimal(installment.row.balance);
    if (priority && requiresCityFeeAcceptance) {
      processingComponents = { ...singleProcessingComponent('city', baseAmount), ...priority };
    } else if (priority) {
      try {
        const priorityBasis = installmentBasis(installment.snapshot, scheduleAmounts(estimate), estimate.payments, installment.row.sequence);
        processingComponents = { ...allocateProjectPrincipal(baseAmount.toFixed(2), priorityBasis.pool), ...priority, priorityBasis };
      } catch {
        processingComponents = { ...singleProcessingComponent('other', baseAmount), ...priority, allocationPending: true };
      }
    } else {
      processingComponents = installmentProcessingComponents({
        snapshot: installment.snapshot, amounts: scheduleAmounts(estimate),
        customMaterialAmount: job ? '0.00' : additions.custom,
        withInstallation: Boolean(job), row: installment.row,
      });
    }
    paymentSequence = installment.row.sequence;
    description = `${installment.row.title} — Estimate #${estimate.number}`;
  } else if (type === PaymentType.MATERIAL) {
    if (estimate.order)
      throw new ConflictException('This estimate already has an order.');
    if (estimate.status.name !== 'Active') {
      throw new BadRequestException(
        'Material payment requires an active estimate.',
      );
    }

    let cityFee = new Decimal(0);
    if (job) {
      const quote = job.quotes[0];
      if (!quote || quote.status !== InstallationQuoteStatus.APPROVED) {
        throw new BadRequestException(
          'The final installation quote must be approved before material payment.',
        );
      }
      if (job.status !== InstallationJobStatus.MATERIAL_PAYMENT_PENDING) {
        throw new BadRequestException(
          'Material payment is not the current installation step.',
        );
      }
      if (job.permit) {
        if (
          job.permit.status !== InstallationPermitStatus.APPROVED ||
          job.permit.cityFee == null
        ) {
          throw new BadRequestException(
            'The permit and City Fee must be approved before material payment.',
          );
        }
        cityFee = new Decimal(manualDiscount?.city.total ?? job.permit.cityFee.toString()).add(additions.city);
      }
    }
    const materialTotal =
      billing.dealerModeSnapshot === 'INTERNAL'
        ? billing.customerTotalPayable
        : billing.totalPayable;
    const materialCharge = new Decimal(manualDiscount?.material.total ?? materialTotal.toString());
    const customCharge = job ? new Decimal(0) : new Decimal(additions.custom);
    baseAmount = materialCharge.add(cityFee).add(customCharge);
    processingComponents = {
      ...singleProcessingComponent('material', materialCharge),
      city: cityFee.toFixed(2),
      other: customCharge.toFixed(2),
    };
    description = job
      ? `Material${cityFee.gt(0) ? ' + City Fee' : ''} — Estimate #${estimate.number}`
      : `Estimate #${estimate.number}`;
  } else if (type === PaymentType.INSTALLATION) {
    if (!job || !estimate.order) {
      throw new BadRequestException(
        'Material must be paid before installation payment.',
      );
    }
    const quote = job.quotes[0];
    if (!quote || quote.status !== InstallationQuoteStatus.APPROVED) {
      throw new BadRequestException(
        'No approved installation quote is available.',
      );
    }
    const { total: paidBase, installation: paidBalanceBase } = installationPaymentCredits(
      estimate.payments.filter(p => p.installationJobId === job.id),
    );
    if (
      !['Preparing for pickup', 'Ready to pick up', 'Delivered'].includes(
        estimate.order.status.name,
      ) &&
      paidBalanceBase.eq(0)
    ) {
      throw new BadRequestException(
        'Installation payment becomes available after the material release stage.',
      );
    }
    baseAmount = calculateInstallationBalance(discountedInstallationTotal(estimate, job).toString(), [
      paidBase,
    ]);
    paymentSequence = quote.version;
    description = paidBalanceBase.gt(0)
      ? `Installation change order — Estimate #${estimate.number}`
      : job.dealerMeasurementsAcceptedAt
        ? `Installation balance — Estimate #${estimate.number}`
      : `Installation balance after deposit — Estimate #${estimate.number}`;
  } else if (type === PaymentType.DELIVERY) {
    if (!estimate.order) {
      throw new BadRequestException(
        'Delivery is paid from an existing material order.',
      );
    }
    if (!Number.isInteger(sequence) || Number(sequence) < 1) {
      throw new BadRequestException('Delivery sequence is required.');
    }
    delivery = await tx.orderDelivery.findFirst({
      where: {
        orderId: estimate.order.id,
        sequence: Number(sequence),
      },
    });
    if (!delivery || delivery.status !== DeliveryStatus.PAYMENT_DUE) {
      throw new BadRequestException(
        'This delivery charge is not available for payment.',
      );
    }
    baseAmount = new Decimal(delivery.total.toString());
    paymentSequence = delivery.sequence;
    description = `Delivery — Order #${estimate.order.number}`;
  } else if (type === PaymentType.EXTRA) {
    if (!job || !estimate.order) {
      throw new BadRequestException(
        'Extra charges are paid from an existing installation order.',
      );
    }
    if (!Number.isInteger(sequence) || Number(sequence) < 1) {
      throw new BadRequestException('Extra charge sequence is required.');
    }
    extraCharge = await tx.orderExtraCharge.findFirst({
      where: {
        orderId: estimate.order.id,
        sequence: Number(sequence),
      },
    });
    if (
      !extraCharge ||
      extraCharge.status !== OrderExtraChargeStatus.PAYMENT_DUE
    ) {
      throw new BadRequestException(
        'This extra charge is not available for payment.',
      );
    }

    const quote = job.quotes[0];
    if (!quote || quote.status !== InstallationQuoteStatus.APPROVED) {
      throw new BadRequestException(
        'An approved installation quote is required.',
      );
    }
    const { total: paidInstallationTotal } = installationPaymentCredits(
      estimate.payments.filter(p => p.installationJobId === job.id),
    );
    if (!estimate.paymentPlanSnapshot && paidInstallationTotal.lt(discountedInstallationTotal(estimate, job))) {
      throw new BadRequestException(
        'Installation must be paid before extra charges.',
      );
    }

    baseAmount = new Decimal(extraCharge.total.toString());
    paymentSequence = extraCharge.sequence;
    description = `Extra charge #${extraCharge.sequence} — Order #${estimate.order.number}`;
  } else {
    throw new BadRequestException(`Unsupported payment type: ${type}.`);
  }

  // Reviewed refunds bypass PAYMENT_DUE. Check both paths before offering or collecting money.
  if (type === PaymentType.DELIVERY && requiresInstallationDeliveryReview(
    delivery ?? estimate.order?.deliveries.find(item => item.sequence === paymentSequence), job,
  )) {
    throw new ConflictException('This delivery with installation requires staff review before payment.');
  }

  const scheduledNoCharge = type === PaymentType.INSTALLMENT && baseAmount.eq(0);
  const discountedNoCharge = baseAmount.eq(0) && Number(manualDiscount?.discount) > 0 &&
    [PaymentType.MATERIAL, PaymentType.INSTALLATION_DEPOSIT, PaymentType.PERMIT, PaymentType.INSTALLATION].includes(type as any);
  if (baseAmount.lte(0) && !scheduledNoCharge && !discountedNoCharge && !(type === PaymentType.MATERIAL && baseAmount.eq(0) && estimate.units > 0 && Number(estimate.discountAmount) > 0))
    throw new BadRequestException(
      'Payment amount must be greater than zero.',
    );

  const surchargeFraction = shared?.surchargeFraction ?? await readSurchargeFraction(tx);
  if (shared) shared.surchargeFraction = surchargeFraction;
  if (surchargeFraction.lt(0) || surchargeFraction.gt(1)) {
    throw new BadRequestException(
      'Card surcharge must be stored as a decimal fraction between 0 and 1.',
    );
  }
  const surchargePercent = surchargeFraction.mul(100);
  const surchargeAmount = baseAmount
    .mul(surchargeFraction)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  if (!processingComponents && type === PaymentType.INSTALLATION_DEPOSIT && priority) {
    processingComponents = { ...singleProcessingComponent('installation', baseAmount), ...priority };
  } else if (!processingComponents && type === PaymentType.INSTALLATION_DEPOSIT && estimate.paymentPlanSnapshot) {
    processingComponents = advanceProcessingComponents({
      snapshot: estimate.paymentPlanSnapshot, amounts: scheduleAmounts(estimate),
      withInstallation: Boolean(job), amount: baseAmount,
    });
  }
  processingComponents ??= singleProcessingComponent(
    type === PaymentType.INSTALLATION || type === PaymentType.INSTALLATION_DEPOSIT ? 'installation'
      : type === PaymentType.PERMIT ? 'permit' : 'other',
    baseAmount,
  );

  const installationShare = buildInstallationProcessingShare({
    quote: job?.quotes[0], discountedTotal: manualDiscount?.installation.total,
    dealerAdditions: new Decimal(additions.installation).add(additions.custom),
  });
  if (processingComponents.priorityBasis) processingComponents.priorityBasis.share = installationShare;
  // No atribuir el saldo de una revisión con capturas previas usando solamente
  // las proporciones de la versión nueva. Los reemplazos conservan su snapshot.
  const revisedAfterCapture = !priority && (job?.quotes[0]?.version ?? 1) > 1 && estimate.payments.some(payment => {
    if (paidPrincipal(payment).lte(0)) return false;
    const saved = payment.processingCostSnapshot as { version?: number; allocationPending?: boolean; components?: { installation?: string } } | null;
    if (saved?.version === 1 && !saved.allocationPending && saved.components?.installation != null) {
      try {
        const amount = new Decimal(saved.components.installation);
        return !amount.isFinite() || !amount.eq(0);
      } catch {
        return true;
      }
    }
    return [PaymentType.INSTALLATION_DEPOSIT, PaymentType.INSTALLATION, PaymentType.INSTALLMENT].includes(payment.type as any);
  });
  processingComponents = withInstallationProcessingShare(processingComponents,
    revisedAfterCapture && installationShare ? { ...installationShare, allocationPending: true } : installationShare);

  return {
    estimate,
    job: useInstallationTerms && job ? { ...job, depositTermsSnapshot: INSTALLATION_DEPOSIT_TERMS } : job,
    extraCharge,
    delivery,
    type,
    description,
    requiresCityFeeAcceptance,
    cityFeeAmount,
    baseAmount: baseAmount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
    processingComponents,
    surchargePercent,
    surchargeAmount,
    totalAmount: baseAmount
      .add(surchargeAmount)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
    paymentSequence,
  };
}
