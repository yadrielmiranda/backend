import { publicPaymentTitle, resolveNextPaymentRequest } from './legacy-payment-option';
import { networkSnapshot, billingAccountId } from '@/dealer-network/dealer-network';
import { ensureEstimateOrder, initialPaymentConfirmed, paymentEstimateInclude, reconcileRevisedOrder, type PaymentWithEstimate } from './estimate-order';
import { estimateNewBusinessBlocked } from '@/dealer-network/network-access';
import { assertNoPendingMaterialRevision } from '@/estimates/material-revisions/material-revision-policy';
import { CANCELED_ESTIMATE, assertNoEstimatePaymentHistory, needsPaymentReconciliation } from '@/estimates/estimate-lifecycle-policy';
import {
  assertNewPaymentAllowed, estimateExpiredError, firstPaymentExpired, firstPaymentExpiresAt, hasPendingCheckout,
} from '@/estimates/estimate-payment-expiry';
import { type AccountedPayment, appliedPrincipal, canCollectInstallmentBalance, cents, hasRefundHistory, paymentIsCovered, remainingRefundBalance } from './payment-accounting';
import { reconcileChargeRefunds, recordManualReceipt, recordStripeReceipt, refreshPaymentAccounting } from './payment-ledger';
import { stripePaymentMethod } from './stripe-payment-method';
import { reconcileStripeProcessingCost } from './processing-costs';
import { reconcileCompanyProfit } from '@/company-profits/company-profit-ledger';
import { freezeProcessingCostSnapshot, pendingProcessingComponents, type ProcessingComponents } from './processing-cost-snapshot';
import { allocateInstallationCheckoutShares, checkoutInstallationShare } from './installation-processing-cost';
import { allocateSelectedPrincipal, installmentBasis, priorityPolicy } from './priority-allocation';
import { allocateCustomPayment, installmentObligation, partialProcessingComponents } from './custom-payment-allocation';
import type { RecordManualPaymentDto } from './dto/record-manual-payment.dto';
import { assertManualPaymentConfirmed, manualPaymentChanged } from './manual-payment-confirmation';
import { assertPaymentQuote, buildPaymentQuote, grossBase, paymentCheckoutGroups, type PaymentQuote } from './payment-quote';
import { consumeAccountCredit, creditChanged, priceAccountCredit, releaseAccountCredit, reserveAccountCredit, type CreditPrice } from './account-credit';
import { submitCreditRefunds } from './credit-refunds';
import { listChargeRefunds, reviewCreditRefund } from './credit-refund-review';
import { readOrderCredit, reserveOrderRefund, transferOrderCredit, unlockReviewedCredit } from './project-credit';
import type { TransferCreditDto, RefundCreditDto, ResolveCreditRefundDto } from './dto/order-credit.dto';
import { ReviewRefundDto } from './dto/review-refund.dto';
import Decimal from 'decimal.js';
import { randomUUID } from 'node:crypto';
import { hasRetainedInstallationDeposit, PENDING_ORDER_REVIEW, planSnapshot } from '@/payment-plans/payment-plan';
import { getPaymentSchedule, refreshScheduledInstallation, scheduleInclude } from '@/payment-plans/payment-schedule';
import { estimateDiscountConfig } from '@/estimates/discounts/estimate-discount';
import { checkoutPromotionExpiry, promotionExpired, promotionTerms } from '@/promotions/promotion-pricing';
import { getAgreementPaymentRequirement, requireSignedAgreementForPayment } from '@/contracts/agreement-payment';
import { rememberCustomerDeposit } from '@/contracts/customer-change-reference';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { refreshDraftEarningsPlan } from '@/earnings-plans/estimate-earnings-plan';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  DealerMode,
  DeliveryStatus,
  InstallationJobStatus,
  InstallationPermitStatus,
  OrderExtraChargeStatus,
  OrderFulfillmentMethod,
  PaymentMethod,
  PaymentPayerType,
  PaymentStatus,
  PaymentType,
  Prisma,
} from '@prisma/client';
// Importación compatible con CommonJS y Stripe Node 22.
import Stripe = require('stripe');
import { PrismaService } from '@/prisma/prisma.service';
import { ReconciliationBatch } from '@/common/reconciliation-batch';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { InstallationWorkflowService } from '@/installation/installation-workflow.service';
import { isInstallationCanceled } from '@/installation/installation-flow-policy';
import type { CheckoutPreviewReads } from '@/installation/checkout-payment-context';
import { INSTALLATION_DEPOSIT_TERMS } from '@/installation/installation-workflow.service';
import { NotificationsService } from '@/notifications/notifications.service';
import { assertClientDeliveryDecision } from '@/deliveries/client-delivery-decision';
import { assertCheckoutFulfillment, fulfillmentInclude, fulfillmentState, publicFulfillment } from '@/deliveries/estimate-fulfillment-policy';
import { MaterialsSalesService } from '@/materials/materials-sales.service';
import { orderStatusChangedMessage, orderStatusNotification } from '@/orders/order-status-notification';
import { readInstallmentNoticeEligibility, type InstallmentNoticeEligibility } from './installment-notice-eligibility';
import { sendNewInstallmentNotices, type InstallmentStatusNotice } from './installment-notices';

const MATERIAL_ACCEPTANCE_TEXT =
  'I have reviewed and accept the products, dimensions, configurations and prices in this estimate.';

type UnavailablePublicPaymentContext = {
  enabled: boolean; status: 'not_applicable' | 'expired' | 'canceled' | 'unavailable'; payment: null;
  expirationReason?: 'estimate';
  payments?: never; fullBalance?: never; projectFullBalance?: never; projectTotalWithDelivery?: never; checkouts?: never;
  installmentCheckouts?: never; schedule?: never; agreement?: never;
  materialRevisionPending?: never;
};

type AutomaticOrderStatusChange = {
  status: InstallmentStatusNotice;
  beforeChange: InstallmentNoticeEligibility | null;
};
type PaymentSelection = { type: PaymentType; sequence: number };
type PreviewSelection = {
  applyAccountCredit?: boolean;
  estimateId: number; user: AuthUser; type?: PaymentType; sequence?: number; sequences?: number[];
  payFullBalance?: boolean; expectedBalance?: number; customAmount?: number; manual?: boolean; resumeSequence?: number;
};
type SelectedPaymentContext = Awaited<ReturnType<InstallationWorkflowService['getPaymentContext']>> & CreditPrice & { installmentBalance?: Decimal };
type AllocationContext = Pick<SelectedPaymentContext, 'processingComponents' | 'paymentSequence'> &
  { estimate: Pick<SelectedPaymentContext['estimate'], 'id' | 'payments'> } &
  { baseAmount: { toString(): string }; accountCreditApplied?: { toString(): string } };
const paymentSelectionKey = (item: { type: PaymentType; sequence?: number }) => `${item.type}:${item.sequence}`;

// Refund retries use updatedAt as a lease. Read the position without touching the row.
function updatedWindow(after: { updatedAt: Date; id: string } | undefined, cutoff: Date) {
  return {
    updatedAt: { lte: cutoff },
    ...(after && { OR: [
      { updatedAt: { gt: after.updatedAt } },
      { updatedAt: after.updatedAt, id: { gt: after.id } },
    ] }),
  };
}

@Injectable()
export class PaymentsService {
  private readonly stripe: Stripe;
  private readonly logger = new Logger(PaymentsService.name);
  private reconciliationInProgress = false;
  private readonly historicCheckouts = new ReconciliationBatch<{ id: number }>(20);
  private readonly creditRefunds = new ReconciliationBatch<{ updatedAt: Date; id: string }>(30);
  private readonly pendingRefunds = new ReconciliationBatch<{ updatedAt: Date; id: string }>(20);
  private readonly processingCosts = new ReconciliationBatch<{ updatedAt: Date; stripeChargeId: string }>(20);
  private readonly paidEffects = new ReconciliationBatch<{ id: number }>(100);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly installationWorkflow: InstallationWorkflowService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly materialsSales?: MaterialsSalesService,
  ) {
    const key = this.config.get<string>('STRIPE_SECRET_KEY');
    if (!key) throw new Error('STRIPE_SECRET_KEY is not set in .env');
    this.stripe = new Stripe(key, {
      apiVersion: '2026-08-26.dahlia',
    });
  }

  private getFrontendUrl(): string {
    const frontendUrl =
      this.config.get<string>('PUBLIC_FRONTEND_URL') ||
      this.config.get<string>('FRONTEND_URL') ||
      'http://localhost:3000';
    return String(frontendUrl).replace(/\/+$/, '');
  }

  private getPayerSnapshot(estimate: {
    dealerNetworkSnapshot?: unknown;
    dealerModeSnapshot: DealerMode | null;
    customerFirstName: string | null;
    customerLastName: string | null;
    customerEmail: string | null;
    customerPhone: string | null;
    user: {
      firstName: string;
      lastName: string;
      email: string;
      phone: string;
    };
  }) {
    const network = networkSnapshot(estimate);
    if (network?.payerType === 'ACCOUNT_OWNER') return { payerType: PaymentPayerType.ACCOUNT_OWNER, payerName: network.payer.name || null, payerEmail: network.payer.email, payerPhone: network.payer.phone };
    const finalCustomer = estimate.dealerModeSnapshot === DealerMode.INTERNAL;
    const name = finalCustomer
      ? [estimate.customerFirstName, estimate.customerLastName]
          .filter(Boolean)
          .join(' ')
          .trim()
      : `${estimate.user.firstName} ${estimate.user.lastName}`.trim();

    return {
      payerType: finalCustomer
        ? PaymentPayerType.CUSTOMER
        : PaymentPayerType.ACCOUNT_OWNER,
      payerName: name || null,
      payerEmail: finalCustomer ? estimate.customerEmail : estimate.user.email,
      payerPhone: finalCustomer ? estimate.customerPhone : estimate.user.phone,
    };
  }

  private async ensureOrderForInitialPayment(
    tx: Prisma.TransactionClient,
    payment: PaymentWithEstimate,
    approvedBy?: AuthUser,
  ): Promise<boolean> {
    return ensureEstimateOrder(tx, this.notifications, payment, approvedBy);
  }

  async approveOrder(estimateId: number, actor: AuthUser) {
    if (actor.role?.name !== 'admin') throw new ForbiddenException('Only administrators can approve an order.');
    return this.prisma.$transaction(async (tx) => {
      // Serializa aprobación, cobros y cambios del proyecto; un reintento devuelve la misma orden.
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
      const estimate = await tx.estimate.findUnique({ where: { id: estimateId }, include: scheduleInclude });
      if (!estimate) throw new NotFoundException('Estimate not found.');
      if (estimate.order) return estimate.order;
      await assertNoPendingMaterialRevision(tx, estimateId);
      if (estimate.status.name !== PENDING_ORDER_REVIEW) throw new ConflictException('This estimate is not pending order review.');
      if (estimate.units <= 0) throw new ConflictException('At least one material unit is required to create an order.');
      const job = estimate.installationJob?.status === InstallationJobStatus.CANCELED ? null : estimate.installationJob;
      if (job && job.quotes[0]?.status !== 'APPROVED') throw new ConflictException('Approve the installation quote before creating the order.');
      const schedule = await getPaymentSchedule(tx, estimateId);
      if (schedule?.orderReviewBlockedReason) throw new ConflictException(schedule.orderReviewBlockedReason);
      const firstPayment = estimate.payments.find(p => (schedule ? initialPaymentConfirmed(p) : paymentIsCovered(p)) &&
        (schedule ? p.type === PaymentType.INSTALLMENT && p.sequence === schedule.initialSequence : p.type === PaymentType.MATERIAL));
      if (!firstPayment) throw new ConflictException('The first order payment must be confirmed before approval.');
      const payment = await tx.payment.findUniqueOrThrow({ where: { id: firstPayment.id }, include: {
        estimate: { include: paymentEstimateInclude },
      } });
      const before = await readInstallmentNoticeEligibility(tx, estimateId, [], { includePreOrder: true });
      await this.ensureOrderForInitialPayment(tx, payment, actor);
      if (schedule) await refreshScheduledInstallation(tx, estimateId);
      await sendNewInstallmentNotices(tx, this.notifications, before, await readInstallmentNoticeEligibility(tx, estimateId));
      return tx.order.findUniqueOrThrow({ where: { idEst: estimateId }, include: { status: true } });
    });
  }

  private async acceptCityFee(
    tx: Prisma.TransactionClient,
    context: { requiresCityFeeAcceptance?: boolean; cityFeeAmount?: string; baseAmount: { toFixed(n: number): string }; paymentSequence: number },
    accepted: boolean | undefined, estimateId: number, actorId: number, manual = false,
  ) {
    if (!context.requiresCityFeeAcceptance) return;
    if (accepted !== true) throw new BadRequestException('Review and accept the City Fee adjustment before payment.');
    await tx.eventLog.create({ data: {
      action: 'APPROVE', entityType: 'Estimate', entityId: estimateId, userId: actorId,
      message: `${manual ? 'Staff confirmed customer acceptance of' : 'Payer accepted'} City Fee adjustment #${context.paymentSequence}: $${context.cityFeeAmount ?? context.baseAmount.toFixed(2)}. Amount due after credits: $${context.baseAmount.toFixed(2)}.`,
    } });
  }

  private isCompletedCheckout(session: {payment_status: string; status: string | null; amount_total: number | null}) {
    return session.payment_status === 'paid' || (session.status === 'complete' && session.payment_status === 'no_payment_required' && session.amount_total === 0);
  }

  private async advanceAwaitingReleaseOrder(
    tx: Prisma.TransactionClient,
    estimateId: number,
    actorId: number,
  ): Promise<AutomaticOrderStatusChange | false> {
    const order = await tx.order.findUnique({
      where: { idEst: estimateId },
      include: {
        status: true,
        estimate: {
          select: {
            idUser: true,
            installationJob: { select: { status: true, canceledAt: true } },
          },
        },
      },
    });
    if (!order || order.status.name !== 'Awaiting release') return false;

    const schedule = await getPaymentSchedule(tx, estimateId);
    if (!schedule?.canRelease) return false;

    const preparing = await tx.orderStatus.findUnique({
      where: { name: 'Preparing for pickup' },
    });
    if (!preparing) {
      throw new Error('Order status "Preparing for pickup" is not seeded.');
    }

    const installationActive = Boolean(
      order.estimate.installationJob && !isInstallationCanceled(order.estimate.installationJob),
    );
    // A replay can repair a real status transition today. Compare that transition
    // in isolation instead of treating the old captured payment as a new one.
    const beforeChange = await readInstallmentNoticeEligibility(tx, estimateId);
    const changedAt = new Date();
    await tx.order.update({
      where: { id: order.id },
      data: {
        statusId: preparing.id,
        updateStatus: changedAt,
        fulfillmentMethod: installationActive
          ? OrderFulfillmentMethod.INSTALLATION_DELIVERY
          : OrderFulfillmentMethod.UNDECIDED,
        fulfillmentSelectedAt: installationActive ? changedAt : null,
        pickupCompletedAt: null,
      },
    });
    await tx.eventLog.create({
      data: {
        action: 'UPDATE',
        entityType: 'Order',
        entityId: order.id,
        userId: actorId,
        message: `Order status changed automatically: "Awaiting release" -> "Preparing for pickup" after the release installment was covered.`,
      },
    });
    const change = { orderNumber: order.number, statusName: preparing.name };
    const status: InstallmentStatusNotice = {
      recipientId: order.estimate.idUser,
      ...orderStatusNotification({
        ...change, orderId: order.id, installationActive,
        fulfillmentMethod: installationActive
          ? OrderFulfillmentMethod.INSTALLATION_DELIVERY
          : OrderFulfillmentMethod.UNDECIDED,
      }),
      changedMessage: orderStatusChangedMessage(change),
      dedupeKey: `order:${order.id}:status:${preparing.id}:${changedAt.toISOString()}`,
    };
    return { status, beforeChange };
  }

  private async ensurePaidPaymentEffects(
    tx: Prisma.TransactionClient,
    payment: PaymentWithEstimate,
    newDeposit = false,
  ) {
    let installmentRemaining: string | null = null;
    if (payment.type === PaymentType.INSTALLMENT) {
      const schedule = await getPaymentSchedule(tx, payment.idEst);
      const row = schedule?.rows.find(row => row.sequence === payment.sequence);
      if (row?.status === 'REVIEW') return false;
      if (row && Number(row.balance) > 0) {
        if (payment.status !== PaymentStatus.PAID || !appliedPrincipal(payment).gt(0)) return false;
        installmentRemaining = row.balance;
      }
      if (!row && !paymentIsCovered(payment)) return false;
    } else if (!paymentIsCovered(payment)) return false;
    let changed = false;
    const discount = estimateDiscountConfig(payment.estimate.manualDiscount);
    if (discount && !discount.lockedAt) {
      if (!discount.checkoutAllocations) throw new Error('Missing estimate discount checkout allocation.');
      if (discount.materialDiscountBasis === 'BEFORE_TAX' && discount.checkoutMaterialNetDiscount == null) throw new Error('Missing pre-tax material discount checkout amount.');
      const lockedDiscount = {
        ...discount,
        lockedAt: (payment.paidAt ?? new Date()).toISOString(),
        allocations: discount.checkoutAllocations,
        ...(discount.checkoutMaterialNetDiscount != null ? { materialNetDiscount: discount.checkoutMaterialNetDiscount } : {}),
      };
      await tx.estimate.update({ where: { id: payment.idEst }, data: { manualDiscount: lockedDiscount } });
      payment.estimate.manualDiscount = lockedDiscount;
      changed = true;
    }
    if ((payment.type === PaymentType.MATERIAL || payment.type === PaymentType.INSTALLMENT || payment.type === PaymentType.INSTALLATION_DEPOSIT) && payment.estimate.promotionExpiresAt && !payment.estimate.promotionLockedAt) {
      const pieces = await tx.piece.findMany({where:{idEst:payment.idEst},select:{promotionSnapshot:true}});
      const terms = [...new Map(promotionTerms(pieces.map(p => p.promotionSnapshot)).map(p => [`${p.id}:${p.version}`, p])).values()];
      await tx.estimate.update({where:{id:payment.idEst},data:{promotionLockedAt:payment.paidAt ?? new Date(),promotionContext:terms as unknown as Prisma.InputJsonValue}});
      changed = true;
    }

    // A confirmed contribution locks its agreed pricing, but never unlocks
    // a milestone with an outstanding balance. Its collection is notified once
    // after all of its allocations have been processed.
    if (installmentRemaining !== null) {
      return changed;
    }

    if (payment.type === PaymentType.MATERIAL || payment.type === PaymentType.INSTALLMENT) {
      changed =
        (await this.ensureOrderForInitialPayment(tx, payment)) || changed;
    }

    const advanced = await this.installationWorkflow.markPaymentPaid(tx, payment);
    if (advanced && newDeposit && payment.type === PaymentType.INSTALLATION_DEPOSIT) {
      await rememberCustomerDeposit(tx, payment);
    }
    changed = advanced || changed;

    const advancedToPreparing = await this.advanceAwaitingReleaseOrder(
      tx,
      payment.idEst,
      payment.recordedById ?? payment.estimate.idUser,
    );

    if (payment.type === PaymentType.INSTALLMENT) {
      changed = (await refreshScheduledInstallation(tx, payment.idEst)) || changed;
    }
    return advancedToPreparing || changed;
  }

  private async applyCollectedPaymentEffects(
    tx: Prisma.TransactionClient,
    estimateId: number,
    paymentIds: number[],
    before: InstallmentNoticeEligibility | null | undefined,
    newDepositId?: number,
  ) {
    const collection: PaymentWithEstimate[] = [];
    let change: AutomaticOrderStatusChange | undefined;
    for (const id of paymentIds) {
      const confirmed = await tx.payment.findUniqueOrThrow({ where: { id }, include: {
        estimate: { include: paymentEstimateInclude },
      } });
      const effect = newDepositId === id && confirmed.type === PaymentType.INSTALLATION_DEPOSIT
        ? await this.ensurePaidPaymentEffects(tx, confirmed, true)
        : await this.ensurePaidPaymentEffects(tx, confirmed);
      if (typeof effect === 'object') change = effect;
      collection.push(confirmed);
    }
    const baseline = before === undefined ? change?.beforeChange : before;
    const after = baseline === undefined ? null : await readInstallmentNoticeEligibility(tx, estimateId);
    await sendNewInstallmentNotices(tx, this.notifications, baseline ?? null, after, { status: change?.status });
    return collection;
  }

  private async repairPaidPaymentEffects(tx: Prisma.TransactionClient, payment: PaymentWithEstimate) {
    const effect = await this.ensurePaidPaymentEffects(tx, payment);
    if (typeof effect === 'object') {
      const after = await readInstallmentNoticeEligibility(tx, payment.idEst);
      await sendNewInstallmentNotices(tx, this.notifications, effect.beforeChange, after, { status: effect.status });
    }
    return Boolean(effect);
  }

  private paymentNotificationCopy(type: PaymentType, sequence: number) {
    switch (type) {
      case PaymentType.INSTALLMENT:
        return { label: `Project installment #${sequence}`, adminNextStep: 'Open payment schedule' };
      case PaymentType.INSTALLATION_DEPOSIT:
        return {
          label: 'Installation deposit',
          adminNextStep: 'Schedule remeasurement',
        };
      case PaymentType.PERMIT:
        return {
          label: 'Permit fee',
          adminNextStep: 'Continue permit processing',
        };
      case PaymentType.MATERIAL:
        return { label: 'Material payment', adminNextStep: 'Open order' };
      case PaymentType.INSTALLATION:
        return {
          label: 'Installation balance',
          adminNextStep: 'Schedule installation',
        };
      case PaymentType.DELIVERY:
        return {
          label: `Delivery #${sequence}`,
          adminNextStep: 'Schedule delivery',
        };
      case PaymentType.EXTRA:
        return {
          label: `Extra charge #${sequence}`,
          adminNextStep: 'Open order',
        };
    }
  }

  private async notifyPaymentCollection(
    tx: Prisma.TransactionClient,
    payments: PaymentWithEstimate[],
    source: string,
  ) {
    if (!payments.length) return;
    const payment = payments[0];
    if (payments.some(item => item.idEst !== payment.idEst)) {
      throw new Error('A payment notification cannot combine different estimates.');
    }
    // baseAmount is this collection's allocation, not the cumulative amount
    // already credited to an installment. The receipt identities remain separate.
    const principal = payments.reduce((sum, item) => sum.add(item.baseAmount), new Prisma.Decimal(0));
    const surcharge = payments.reduce((sum, item) => sum.add(item.surchargeAmount), new Prisma.Decimal(0));
    const received = principal.add(surcharge);
    if (!received.gt(0) || payments.some(item => item.status !== PaymentStatus.PAID || item.refundReviewPending)) return;
    const formatMoney = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const scheduled = payments.every(item => item.type === PaymentType.INSTALLMENT);
    const schedule = scheduled ? await getPaymentSchedule(tx, payment.idEst) : null;
    const fullPayment = schedule && new Prisma.Decimal(schedule.balance).eq(0) &&
      !schedule.provisional && !schedule.refundReviewPending;
    const copy = this.paymentNotificationCopy(payment.type, payment.sequence);
    const order = await tx.order.findUnique({
      where: { idEst: payment.idEst },
      select: { id: true },
    });
    if (payment.type === PaymentType.PERMIT && isInstallationCanceled(payment.estimate.installationJob)) {
      copy.adminNextStep = order ? 'View order' : payment.installationJobId ? 'View permit' : 'View estimate';
    }
    const pendingReview = !order && (schedule?.orderReviewPending || payment.estimate.status.name === PENDING_ORDER_REVIEW) &&
      (payment.type === PaymentType.MATERIAL || (payment.type === PaymentType.INSTALLMENT &&
        schedule?.rows.some(row => row.sequence === payment.sequence && row.milestone === 'ORDER' && row.kind !== 'CITY_FEE')));
    const actionUrl = pendingReview ? `/estimates/${payment.idEst}/edit` : order
      ? `/orders/${order.id}`
      : payment.installationJobId
        ? `/installations/${payment.installationJobId}`
        : `/estimates/${payment.idEst}`;
    const payer = payment.payerName?.trim();
    const payerSuffix = payer ? ` from ${payer}` : '';
    const eventKey = `payment:${payment.id}:received:${source}`;
    const label = scheduled ? fullPayment ? 'Full payment' : 'Payment'
      : payments.length === 1 ? copy.label : 'Payment';
    // The payment plan excludes independently billed extras and deliveries.
    // Do not present their balances, or an unapproved future quote, as settled.
    const balanceCopy = schedule
      ? ` ${schedule.provisional ? 'Preliminary' : 'Remaining'} payment-plan balance: $${formatMoney(schedule.balance)}.${schedule.provisional ? ' Final charges are pending.' : ''}${schedule.refundReviewPending ? ' Refund review pending.' : ''}`
      : '';
    const feeCopy = surcharge.gt(0)
      ? ` Includes $${formatMoney(surcharge)} in processing fees; $${formatMoney(principal)} applied to the balance.`
      : '';
    const paymentCopy = `${label} of $${formatMoney(received)} confirmed`;

    await this.notifications.createAndSendToRoles(
      ['admin'],
      {
        message: `${paymentCopy}${payerSuffix} for Estimate #${payment.estimate.number}.${balanceCopy}${feeCopy}${pendingReview ? ' Pending order review.' : ''}`,
        actionUrl,
        actionLabel: pendingReview ? 'Review order' : scheduled ? 'Open payment schedule' : copy.adminNextStep,
        dedupeKey: `${eventKey}:admin`,
      },
      {
        db: tx,
      },
    );

    // El dealer interno sigue los pagos de su proyecto, aunque pague el cliente
    // o el propio dealer registre el pago. Las confirmaciones administrativas se conservan.
    const owner = payment.estimate.user;
    if (owner?.role?.name.toLowerCase() === 'dealer' && owner.dealerMode === DealerMode.INTERNAL) {
      await this.notifications.createAndSend({
        recipientId: payment.estimate.idUser,
        actorId: payment.recordedById ?? payment.estimate.idUser,
        notifyActor: true,
        message: `${paymentCopy} for Estimate #${payment.estimate.number}.${balanceCopy}${feeCopy}`,
        actionUrl: order ? `/orders/${order.id}` : `/estimates/${payment.idEst}`,
        actionLabel: order ? 'View order' : 'View estimate',
        dedupeKey: `${eventKey}:owner`,
      }, tx);
    }
  }

  private async processPaidCheckoutSession(
    tx: Prisma.TransactionClient,
    session: Stripe.Checkout.Session,
  ): Promise<boolean> {
    if (!this.isCompletedCheckout(session)) return false;

    const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
    // Una sesión puede contener varias cuotas del mismo estimate. Se confirman juntas.
    await tx.$queryRaw`SELECT id FROM Estimate WHERE id = COALESCE(
      (SELECT idEst FROM payments WHERE stripeSessionId = ${session.id} LIMIT 1),
      (SELECT p.idEst FROM payments p INNER JOIN payment_receipts r ON r.paymentId = p.id WHERE r.stripeSessionId = ${session.id} LIMIT 1)
    ) FOR UPDATE`;
    const payments = await tx.payment.findMany({
      where: { stripeSessionId: session.id },
      include: {
        estimate: { include: paymentEstimateInclude },
      },
      orderBy: { id: 'asc' },
    });
    const recordedAmountCents = payments.reduce((sum, p) => sum + Math.round(Number(p.amount) * 100), 0);
    if (!payments.length || session.amount_total !== recordedAmountCents) {
      // Una cuota puede tener otro intento después de un abono. El recibo de la
      // captura anterior conserva su importe y pertenencia a la sesión original.
      const receipts = await tx.paymentReceipt.findMany({
        where: { stripeSessionId: session.id }, orderBy: { id: 'asc' },
        include: { payment: { include: {
          estimate: { include: paymentEstimateInclude },
        } } },
      });
      if (!receipts.length && !payments.length) return false;
      const captured = receipts.reduce((sum, receipt) => sum + cents(receipt.amount), 0);
      const estimateId = receipts[0]?.payment.idEst;
      if (!receipts.length || !paymentIntentId || session.amount_total !== captured ||
          new Set(receipts.map(receipt => receipt.paymentId)).size !== receipts.length ||
          receipts.some(receipt => receipt.payment.idEst !== estimateId || receipt.currency !== session.currency || receipt.stripePaymentIntentId !== paymentIntentId) ||
          payments.some(payment => payment.idEst !== estimateId))
        throw new Error('Paid checkout amount mismatch with its original receipts.');
      const charge = await this.successfulCharge(paymentIntentId);
      if (charge.amount_captured !== captured || charge.currency !== session.currency ||
          receipts.some(receipt => receipt.stripeChargeId !== charge.id))
        throw new Error('Stripe capture does not match the original receipts.');
      await this.applyStripeRefunds(tx, charge);
      for (const receipt of receipts) {
        const current = await tx.payment.findUniqueOrThrow({ where: { id: receipt.paymentId }, include: {
          estimate: { include: paymentEstimateInclude },
        } });
        if (current.stripeSessionId === session.id && current.status === PaymentStatus.PAID)
          await this.repairPaidPaymentEffects(tx, current);
      }
      await reconcileCompanyProfit(tx, estimateId, { stripeChargeId: charge.id, effectiveAt: new Date(charge.created * 1000) });
      return true;
    }
    // Cada concepto conserva su recibo y asignación, aunque comparta el checkout.
    if (new Set(payments.map(paymentSelectionKey)).size !== payments.length) throw new Error('Checkout contains duplicate payment items.');
    if (payments.some(p => p.idEst !== payments[0].idEst)) throw new Error('Checkout contains payments from different estimates.');
    if (session.amount_total == null || session.amount_total !== recordedAmountCents ||
        payments.some(p => p.currency.toLowerCase() !== String(session.currency ?? '').toLowerCase())) {
      throw new Error(`Paid checkout amount mismatch for Payment #${payments[0].id}.`);
    }
    const charge = paymentIntentId ? await this.successfulCharge(paymentIntentId) : null;
    if (recordedAmountCents > 0 && (!charge || charge.amount_captured !== recordedAmountCents || charge.currency !== session.currency)) {
      throw new Error('Stripe capture does not match the recorded checkout.');
    }
    const method = charge ? stripePaymentMethod(charge) : { paymentMethod: PaymentMethod.OTHER, paymentMethodLabel: 'No payment required' };
    const paidAt = charge ? new Date(charge.created * 1000) : new Date();
    const newlyConfirmed = payments.some(payment => ![PaymentStatus.PAID, PaymentStatus.REFUNDED].includes(payment.status as any));
    // Ignore only this checkout's temporary pending flag in the baseline. A
    // partial capture alone must not reannounce a currently due installment.
    const before = newlyConfirmed ? await readInstallmentNoticeEligibility(tx, payments[0].idEst, payments, { includePreOrder: true }) : undefined;
    const finalSplits = newlyConfirmed ? await this.confirmInstallmentAllocation(tx, payments) : undefined;
    let newDepositId: number | undefined;
    for (const payment of payments) {
      if ([PaymentStatus.PAID, PaymentStatus.REFUNDED].includes(payment.status as any)) continue;
      if (payment.type === PaymentType.INSTALLATION_DEPOSIT) newDepositId = payment.id;
      await consumeAccountCredit(tx, payment, session.id);
      await tx.payment.update({ where: { id: payment.id }, data: {
        status: PaymentStatus.PAID,
        ...(finalSplits?.has(payment.id) && { processingCostSnapshot: finalSplits.get(payment.id) }),
        ...method,
        paidAt,
        payerName: session.customer_details?.name ?? payment.payerName,
        payerEmail: session.customer_details?.email ?? payment.payerEmail,
        payerPhone: session.customer_details?.phone ?? payment.payerPhone,
        stripeCustomerId: typeof session.customer === 'string' ? session.customer : payment.stripeCustomerId,
        stripePaymentIntentId: paymentIntentId ?? payment.stripePaymentIntentId,
      } });
    }
    if (charge) {
      for (const payment of payments) {
        const confirmed = await tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
        await recordStripeReceipt(tx, confirmed, charge, session.id);
      }
      await this.applyStripeRefunds(tx, charge);
    }
    // Aplica los efectos cuando todos los conceptos ya están pagados, con datos actuales.
    const collection = await this.applyCollectedPaymentEffects(tx, payments[0].idEst, payments.map(payment => payment.id), before, newDepositId);
    if (charge && recordedAmountCents > 0) {
      await reconcileCompanyProfit(tx, payments[0].idEst, { stripeChargeId: charge.id, effectiveAt: paidAt });
    }
    // A replay or historical reconciliation may repair milestones, but must not
    // announce an old payment under the new collection-level event key.
    if (newlyConfirmed) {
      await this.notifyPaymentCollection(tx, collection, charge ? `stripe:${charge.id}` : `checkout:${session.id}`);
    }
    return true;
  }

  private async reconcilePaidPaymentEffects(): Promise<void> {
    const candidates = await this.paidEffects.read(({ after, cutoff, take }) => this.prisma.payment.findMany({
      where: {
        createdAt: { lte: cutoff },
        ...(after && { id: { gt: after.id } }),
        estimate: { status: { name: { not: PENDING_ORDER_REVIEW } } },
        // Un reintento cerrado no elimina el abono confirmado en esa misma
        // cuota. Solo se recupera al existir una revisión de material aplicada.
        AND: { OR: [
          { status: PaymentStatus.PAID },
          {
            type: PaymentType.INSTALLMENT, sequence: 1,
            status: { in: [PaymentStatus.CANCELED, PaymentStatus.EXPIRED, PaymentStatus.FAILED] },
            OR: [{ netPaidBaseAmount: { gt: 0 } }, { creditApplied: { gt: 0 } }], refundReviewPending: false,
            estimate: { status: { name: 'Active' }, materialRevisions: { some: { status: 'APPLIED' } } },
          },
        ] },
        OR: [
          { type: PaymentType.INSTALLMENT, sequence: 1, estimate: { order: null } },
          {
            type: PaymentType.MATERIAL,
            order: { is: null },
          },
          {
            type: PaymentType.MATERIAL,
            estimate: {
              is: {
                status: { is: { name: { not: 'Ordered' } } },
              },
            },
          },
          {
            type: PaymentType.INSTALLATION_DEPOSIT,
            installationJob: {
              is: {
                status: InstallationJobStatus.DEPOSIT_PAYMENT_PENDING,
              },
            },
          },
          {
            type: PaymentType.PERMIT,
            installationJob: {
              is: {
                status: { not: InstallationJobStatus.CANCELED },
                canceledAt: null,
                OR: [
                  { status: InstallationJobStatus.PERMIT_PAYMENT_PENDING },
                  {
                    permit: {
                      is: { status: InstallationPermitStatus.PAYMENT_PENDING },
                    },
                  },
                ],
              },
            },
          },
          {
            type: PaymentType.MATERIAL,
            installationJob: {
              is: {
                status: InstallationJobStatus.MATERIAL_PAYMENT_PENDING,
              },
            },
          },
          {
            type: PaymentType.INSTALLATION,
            installationJob: {
              is: {
                status: InstallationJobStatus.INSTALLATION_PAYMENT_PENDING,
              },
            },
          },
          {
            type: PaymentType.EXTRA,
            extraCharge: {
              is: { status: OrderExtraChargeStatus.PAYMENT_DUE },
            },
          },
          {
            type: PaymentType.DELIVERY,
            delivery: {
              is: { status: DeliveryStatus.PAYMENT_DUE },
            },
          },
        ],
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take,
    }));

    for (const candidate of candidates) {
      try {
        const repaired = await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM Estimate WHERE id = (SELECT idEst FROM payments WHERE id = ${candidate.id}) FOR UPDATE`;
          const payment = await tx.payment.findUnique({
            where: { id: candidate.id },
            include: {
              estimate: { include: paymentEstimateInclude },
            },
          });
          if (!payment) return false;
          // Una revisión aprobada puede saldar el importe exigible sin modificar
          // la obligación histórica del recibo. No repetir efectos del cobro.
          const changed = payment.status === PaymentStatus.PAID && paymentIsCovered(payment)
            ? await this.repairPaidPaymentEffects(tx, payment)
            : payment.type === PaymentType.INSTALLMENT && payment.sequence === 1 &&
              payment.status !== PaymentStatus.PENDING && appliedPrincipal(payment).gt(0) &&
              await reconcileRevisedOrder(tx, this.notifications, payment.idEst, payment);
          if (changed) {
            await tx.eventLog.create({
              data: {
                action: 'UPDATE',
                entityType: 'Payment',
                entityId: payment.id,
                userId: null,
                message: `Missing effects for paid ${payment.type} payment were reconciled automatically.`,
              },
            });
          }
          return changed;
        });

        if (repaired) {
          this.logger.warn(
            `Reconciled missing effects for paid Payment #${candidate.id}.`,
          );
        }
      } catch (error: unknown) {
        this.logger.error(
          `Error reconciling paid Payment #${candidate.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  private async closeUnpaidCheckoutSession(
    stripeSessionId: string,
    finalStatus: PaymentStatus,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    if (db === this.prisma && db.creditUse) {
      return this.prisma.$transaction(tx => this.closeUnpaidCheckoutSession(stripeSessionId, finalStatus, tx));
    }
    const closed = await db.payment.updateMany({
      where: {
        status: { notIn: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
        stripeSessionId,
      },
      data: {
        status: finalStatus,
        stripeSessionId: null,
        stripePaymentIntentId: null,
      },
    });
    if (closed?.count) await releaseAccountCredit(db, stripeSessionId);
  }

  // El llamador mantiene bloqueado Estimate: un checkout nuevo o un registro
  // manual no puede aparecer entre la comprobación de Stripe y la cancelación.
  async closeCheckoutsForEstimateCancellation(tx: Prisma.TransactionClient, estimateId: number) {
    const payments = await tx.payment.findMany({
      where: { idEst: estimateId }, include: { receipts: { select: { id: true }, take: 1 } },
    });
    assertNoEstimatePaymentHistory(payments);
    if (needsPaymentReconciliation(payments, 'cancel'))
      throw new ConflictException('A payment needs reconciliation before this estimate can be canceled.');
    const sessions: Stripe.Checkout.Session[] = [];
    const assertUnpaid = (session: Stripe.Checkout.Session) => {
      if (this.isCompletedCheckout(session) || session.status === 'complete')
        throw new ConflictException('A payment has completed or is processing. Reconcile it before canceling this estimate.');
      if (session.status !== 'open' && session.status !== 'expired')
        throw new ConflictException('The payment status could not be confirmed. Try again before canceling this estimate.');
    };
    for (const id of new Set(payments.flatMap(payment => payment.stripeSessionId ? [payment.stripeSessionId] : []))) {
      // Un error de Stripe nunca se interpreta como prueba de que no se pagó.
      const session = await this.stripe.checkout.sessions.retrieve(id);
      assertUnpaid(session);
      sessions.push(session);
    }
    for (const session of sessions) {
      if (session.status !== 'open') continue;
      let closed: Stripe.Checkout.Session;
      try {
        closed = await this.stripe.checkout.sessions.expire(session.id);
      } catch (error) {
        closed = await this.stripe.checkout.sessions.retrieve(session.id);
        assertUnpaid(closed);
        if (closed.status !== 'expired') throw error;
      }
      assertUnpaid(closed);
      if (closed.status !== 'expired') throw new ConflictException('The checkout is still open. Try canceling again.');
    }
    await tx.payment.updateMany({
      where: { idEst: estimateId, status: { notIn: [PaymentStatus.PAID, PaymentStatus.REFUNDED] } },
      data: { status: PaymentStatus.CANCELED, stripeSessionId: null, stripePaymentIntentId: null },
    });
    for (const session of sessions) await releaseAccountCredit(tx, session.id);
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async reconcilePendingCheckoutSessions(): Promise<void> {
    if (this.reconciliationInProgress) return;
    this.reconciliationInProgress = true;
    try {
      // Keep the existing sequence. An unavailable queue must not block the others.
      await this.tryReconcile('pending checkouts', () => this.reconcileOpenCheckouts());
      await this.tryReconcile('historic checkouts', () => this.reconcileHistoricCheckouts());
      await this.tryReconcile('credit refund requests', () => this.reconcileCreditRefunds());
      await this.tryReconcile('pending refunds', () => this.reconcilePendingRefunds());
      await this.tryReconcile('processing costs', () => this.reconcileProcessingCosts());
      await this.tryReconcile('paid payment effects', () => this.reconcilePaidPaymentEffects());
    } finally {
      this.reconciliationInProgress = false;
    }
  }

  private async tryReconcile(label: string, work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      this.logger.error(`Error reconciling ${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async reconcileOpenCheckouts() {
    const pendingPayments = await this.prisma.payment.findMany({
      where: { status: PaymentStatus.PENDING, stripeSessionId: { not: null } },
      select: { id: true, stripeSessionId: true },
      orderBy: { id: 'asc' },
    });

    const reconciledSessions = new Set<string>();
    for (const payment of pendingPayments) {
      const stripeSessionId = payment.stripeSessionId;
      if (!stripeSessionId || reconciledSessions.has(stripeSessionId)) continue;
      reconciledSessions.add(stripeSessionId);

      await this.tryReconcile(`Payment #${payment.id}`, async () => {
        try {
          const session = await this.stripe.checkout.sessions.retrieve(stripeSessionId);
          if (this.isCompletedCheckout(session)) {
            const processed = await this.prisma.$transaction((tx) =>
              this.processPaidCheckoutSession(tx, session),
              { timeout: 30000 },
            );
            if (!processed) {
              this.logger.warn(
                `Paid Stripe session ${stripeSessionId} was not matched to a payment.`,
              );
            }
          } else if (session.status === 'expired') {
            await this.closeUnpaidCheckoutSession(stripeSessionId, PaymentStatus.EXPIRED);
          }
        } catch (error) {
          if (error?.code !== 'resource_missing') throw error;
          await this.closeUnpaidCheckoutSession(stripeSessionId, PaymentStatus.EXPIRED);
        }
      });
    }
  }

  private async reconcileHistoricCheckouts() {
    const legacy = await this.historicCheckouts.read(({ after, cutoff, take }) => this.prisma.payment.findMany({
      where: {
        status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] }, stripeSessionId: { not: null },
        stripeMethodType: null, amount: { gt: 0 }, createdAt: { lte: cutoff },
        ...(after && { id: { gt: after.id } }),
      },
      select: { id: true, stripeSessionId: true }, orderBy: { id: 'asc' }, take,
    }));
    for (const sessionId of new Set(legacy.map(p => p.stripeSessionId!))) {
      await this.tryReconcile(`historic checkout ${sessionId}`, async () => {
        const session = await this.stripe.checkout.sessions.retrieve(sessionId);
        await this.prisma.$transaction(tx => this.processPaidCheckoutSession(tx, session), { timeout: 30000 });
      });
    }
  }

  private async reconcileCreditRefunds() {
    if (!this.prisma.creditRefundRequest) return;
    const requests = await this.creditRefunds.read(({ after, cutoff, take }) =>
      this.prisma.creditRefundRequest.findMany({
        where: {
          status: { in: ['RESERVED', 'PENDING'] }, manualReference: null,
          ...updatedWindow(after, cutoff),
        },
        select: { id: true, updatedAt: true, operationId: true },
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], take,
      }),
    );
    for (const operationId of new Set(requests.map(r => r.operationId))) {
      await this.tryReconcile(`credit refund operation ${operationId}`, () =>
        submitCreditRefunds(this.prisma, this.stripe, operationId, id => this.synchronizeStripeCharge(id), this.notifications),
      );
    }
  }

  private async reconcilePendingRefunds() {
    const refunds = await this.pendingRefunds.read(({ after, cutoff, take }) => this.prisma.paymentRefund.findMany({
      where: {
        status: { in: ['pending', 'requires_action'] }, stripeChargeId: { not: null },
        ...updatedWindow(after, cutoff),
      },
      select: { id: true, updatedAt: true, stripeChargeId: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], take,
    }));
    for (const chargeId of new Set(refunds.map(r => r.stripeChargeId))) {
      if (!chargeId) continue;
      await this.tryReconcile(`pending refund for ${chargeId}`, () => this.synchronizeStripeCharge(chargeId));
    }
  }

  // Stripe puede publicar la comisión después de confirmar la captura.
  private async reconcileProcessingCosts() {
    const costs = await this.processingCosts.read(({ after, cutoff, take }) =>
      this.prisma.stripeProcessingCost.findMany({
        where: {
          status: 'PENDING', updatedAt: { lte: cutoff },
          ...(after && { OR: [
            { updatedAt: { gt: after.updatedAt } },
            { updatedAt: after.updatedAt, stripeChargeId: { gt: after.stripeChargeId } },
          ] }),
        },
        select: { updatedAt: true, stripeChargeId: true },
        orderBy: [{ updatedAt: 'asc' }, { stripeChargeId: 'asc' }], take,
      }),
    );
    for (const cost of costs) {
      try { await this.synchronizeStripeCharge(cost.stripeChargeId); }
      catch { this.logger.warn(`Processing cost reconciliation pending for ${cost.stripeChargeId}.`); }
    }
  }

  private async findPublicEstimateForPayment(
    token: string,
    tx: Prisma.TransactionClient,
  ) {
    const normalizedToken = String(token ?? '').trim();
    if (!normalizedToken || normalizedToken.length > 64) {
      throw new NotFoundException('Customer payment link not found.');
    }

    const estimate = await tx.estimate.findFirst({
      where: {
        publicTokenEnabled: true,
        OR: [
          { publicToken: normalizedToken },
          { publicTotalToken: normalizedToken },
        ],
      },
      include: {
        user: { include: { role: true } },
        status: true,
        order: {
          include: {
            extraCharges: {
              where: { status: OrderExtraChargeStatus.PAYMENT_DUE },
              orderBy: { sequence: 'asc' },
            },
            deliveries: {
              where: { status: DeliveryStatus.PAYMENT_DUE },
              orderBy: { sequence: 'asc' },
            },
          },
        },
        installationJob: { select: { id: true, status: true } },
        ...fulfillmentInclude,
        materialRevisions: { where: { activeSlot: 1 }, select: { id: true }, take: 1 },
      },
    });

    if (!estimate || estimate.user.role.name !== 'dealer') {
      throw new NotFoundException('Customer payment link not found.');
    }

    return { estimate, normalizedToken };
  }

  private async publicPaymentOptions(
    tx: Prisma.TransactionClient,
    estimate: Awaited<ReturnType<PaymentsService['findPublicEstimateForPayment']>>['estimate'],
    schedule: Awaited<ReturnType<typeof getPaymentSchedule>>,
  ) {
    const materialRevisionPending = Boolean(schedule?.materialRevisionPending || estimate.materialRevisions?.length);
    if (estimate.status.name === CANCELED_ESTIMATE)
      return { payments: [], fullBalance: null, materialRevisionPending };
    const requests = new Map<string, { type: PaymentType; sequence?: number; advanceOnly: boolean }>();
    const add = (type: PaymentType, sequence?: number, advanceOnly = false) => {
      const item = { type, sequence, advanceOnly };
      const existing = estimate.payments.find(p => p.type === type && p.sequence === sequence);
      if (existing?.refundReviewPending || (type !== PaymentType.INSTALLMENT && paymentIsCovered(existing))) return;
      if (!requests.has(paymentSelectionKey(item))) requests.set(paymentSelectionKey(item), item);
    };
    const depositDue = estimate.installationJob?.status === 'DEPOSIT_PAYMENT_PENDING';
    for (const payment of estimate.payments) {
      if (payment.type === PaymentType.INSTALLATION_DEPOSIT && estimate.installationJob?.status === 'CANCELED') continue;
      if (payment.type !== PaymentType.INSTALLMENT && hasRefundHistory(payment) &&
          remainingRefundBalance(payment).gt(0) &&
          (!schedule || [PaymentType.DELIVERY, PaymentType.EXTRA].includes(payment.type as any))) {
        add(payment.type, payment.sequence);
      }
    }
    if (depositDue) add(PaymentType.INSTALLATION_DEPOSIT);
    else if (schedule) {
      for (const row of schedule.rows) {
        if (row.status === 'DUE' || row.sequence === schedule.next?.sequence) add(PaymentType.INSTALLMENT, row.sequence);
      }
    } else {
      const next = resolveNextPaymentRequest(estimate);
      if (next) add(next.type, next.sequence);
    }
    for (const delivery of estimate.order?.deliveries ?? []) {
      if (!delivery.status || delivery.status === DeliveryStatus.PAYMENT_DUE) add(PaymentType.DELIVERY, delivery.sequence);
    }
    for (const extra of estimate.order?.extraCharges ?? []) {
      if (!extra.status || extra.status === OrderExtraChargeStatus.PAYMENT_DUE) add(PaymentType.EXTRA, extra.sequence);
    }
    if (!depositDue) {
      for (const sequence of schedule?.fullBalance?.sequences ?? []) add(PaymentType.INSTALLMENT, sequence, true);
    }
    const owner = { id: estimate.idUser, role: { name: 'dealer' as const } } satisfies AuthUser;
    const payments: Array<{
      type: PaymentType; sequence: number; title: string; description: string;
      baseAmount: string; surchargePercent: string; surchargeAmount: string; totalAmount: string;
      checkoutStarted: boolean; requiresCityFeeAcceptance: boolean; cityFeeAmount?: string;
      requiresTerms: boolean; terms: string | null; advanceOnly: boolean;
      quote: PaymentQuote;
    }> = [];
    const reads: CheckoutPreviewReads = { tx, estimateId: estimate.id };
    for (const request of requests.values()) {
      let context: Awaited<ReturnType<InstallationWorkflowService['getPaymentContext']>>;
      try {
        context = await this.installationWorkflow.getPaymentContext(estimate.id, request.type, request.sequence,
          undefined, owner, tx, { preview: true, allowAdvance: request.advanceOnly, reads });
      } catch (error) {
        // Un cargo aún no aprobado o bajo revisión no debe ocultar los otros cargos disponibles.
        if (error instanceof BadRequestException || error instanceof ConflictException) continue;
        throw error;
      }
      const existing = estimate.payments.find(p => p.type === request.type && p.sequence === context.paymentSequence);
      // Los cobros antiguos de instalación resuelven su secuencia desde la versión de la cotización.
      if ((request.type !== PaymentType.INSTALLMENT && paymentIsCovered(existing)) ||
          payments.some(p => p.type === request.type && p.sequence === context.paymentSequence)) continue;
      payments.push({
        quote: buildPaymentQuote([{ ...context, type: request.type }], estimate.payments),
        type: request.type, sequence: context.paymentSequence, advanceOnly: request.advanceOnly,
        title: request.type === PaymentType.INSTALLMENT
          ? schedule!.rows.find(row => row.sequence === context.paymentSequence)!.title
          : publicPaymentTitle(request.type, context.paymentSequence),
        description: context.description,
        baseAmount: context.baseAmount.toFixed(2), surchargePercent: context.surchargePercent.toFixed(4),
        surchargeAmount: context.surchargeAmount.toFixed(2), totalAmount: context.totalAmount.toFixed(2),
        checkoutStarted: Boolean(existing?.status === PaymentStatus.PENDING && existing.stripeSessionId),
        requiresCityFeeAcceptance: Boolean(context.requiresCityFeeAcceptance), cityFeeAmount: context.cityFeeAmount,
        requiresTerms: request.type === PaymentType.INSTALLATION_DEPOSIT && !context.job?.depositTermsAcceptedAt,
        terms: request.type === PaymentType.INSTALLATION_DEPOSIT ? context.job?.depositTermsSnapshot || INSTALLATION_DEPOSIT_TERMS : null,
      });
    }
    const total = payments.reduce((sum, p) => sum.add(p.baseAmount), new Prisma.Decimal(0));
    // Solo se ofrece liquidación total si incluye todo el saldo conocido y aprobado.
    const fullBalance = !depositDue && schedule &&
      (schedule.fullBalance || Number(schedule.balance) === 0) &&
      !estimate.payments.some(p => p.refundReviewPending) && payments.length === requests.size && total.gt(0)
      ? { amount: total.toFixed(2), items: payments.map(({ type, sequence }) => ({ type, sequence })) }
      : null;
    return { payments, fullBalance, materialRevisionPending };
  }

  async getPublicPaymentContext(token: string) {
    return this.prisma.$transaction(async (tx) => {
      const { estimate } = await this.findPublicEstimateForPayment(token, tx);
      if (estimate.dealerModeSnapshot !== DealerMode.INTERNAL) {
        return { enabled: false, status: 'not_applicable', payment: null } as UnavailablePublicPaymentContext;
      }
      if (estimate.status.name === CANCELED_ESTIMATE)
        return { enabled: true, status: 'canceled', payment: null } as UnavailablePublicPaymentContext;
      if (await estimateNewBusinessBlocked(tx, estimate))
        return { enabled: true, status: 'unavailable', payment: null } as UnavailablePublicPaymentContext;
      if (promotionExpired(estimate)) return { enabled: true, status: 'expired', payment: null } as UnavailablePublicPaymentContext;
      if (firstPaymentExpired(estimate) && !hasPendingCheckout(estimate))
        return { enabled: true, status: 'expired', expirationReason: 'estimate', payment: null } as UnavailablePublicPaymentContext;
      const agreement = await getAgreementPaymentRequirement(tx, estimate.id, token);
      const schedule = await getPaymentSchedule(tx, estimate.id);
      const options = await this.publicPaymentOptions(tx, estimate, schedule);
      const payment = options.payments.find(p => !p.advanceOnly) ?? options.payments[0] ?? null;
      const checkouts = paymentCheckoutGroups(estimate.payments);
      const fulfillment = publicFulfillment(estimate, token);
      const project = schedule?.total ?? (payment?.type === PaymentType.MATERIAL ? payment.baseAmount : null);
      const delivery = fulfillment.fulfillment?.choice === 'DELIVERY' ? fulfillment.fulfillment.deliveryTotal : null;
      // The project-only button excludes separately billed deliveries and extras.
      const full = schedule?.fullBalance;
      const installments = full?.sequences.map(sequence => options.payments.find(item =>
        item.type === PaymentType.INSTALLMENT && item.sequence === sequence));
      const projectFullBalance = full && installments?.length && installments.every(Boolean) &&
        installments.reduce((sum, item) => sum.add(item!.baseAmount), new Decimal(0)).eq(full.amount) ? full : null;
      return {
        enabled: true as const,
        status: payment ? payment.advanceOnly ? 'available' as const : 'due' as const
          : estimate.payments.some(p => p.refundReviewPending) ? 'review' as const : 'complete' as const,
        agreement, schedule, ...options, checkouts, projectFullBalance,
        ...fulfillment,
        ...(project != null && delivery != null ? { projectTotalWithDelivery: new Decimal(project).add(delivery).toFixed(2) } : {}),
        installmentCheckouts: checkouts.filter(c => c.items.every(p => p.type === PaymentType.INSTALLMENT))
          .map(({ items, ...rest }) => ({ ...rest, sequences: items.map(p => p.sequence) })),
        firstPaymentExpiresAt: firstPaymentExpiresAt(estimate),
        promotionExpiresAt: estimate.promotionExpiresAt, expiresAt: estimate.expiresAt, promotionLockedAt: estimate.promotionLockedAt,
        payment,
      };
    });
  }

  async createCheckoutSessionForPublicToken(params: {
    token: string;
    confirmation?: string;
    fulfillmentRevision?: string;
    type?: PaymentType;
    sequence?: number;
    items?: PaymentSelection[];
    installationDepositTermsAccepted?: boolean;
    cityFeeAccepted?: boolean;
    agreementId?: string;
    sequences?: number[];
    payFullBalance?: boolean;
    expectedBalance?: number;
    customAmount?: number;
  }) {
    if (params.customAmount !== undefined && (params.items !== undefined || params.sequence !== undefined ||
      params.sequences !== undefined || params.payFullBalance !== undefined ||
      (params.type !== undefined && params.type !== PaymentType.INSTALLMENT)))
      throw new BadRequestException('Choose a custom amount or specific installments, not both.');
    if ((params.items !== undefined && (params.type !== undefined || params.sequence !== undefined || params.sequences !== undefined || params.payFullBalance)) ||
        (params.payFullBalance && (params.type !== undefined || params.sequence !== undefined || params.sequences !== undefined))) {
      throw new BadRequestException('Choose either payment items or the full balance.');
    }
    if (params.sequence !== undefined && params.type === undefined) throw new BadRequestException('Payment type is required with a sequence.');
    const publicContext = await this.getPublicPaymentContext(params.token);
    if (publicContext.status === 'expired' && publicContext.expirationReason === 'estimate') throw estimateExpiredError();
    if (!publicContext.enabled || !publicContext.payment) {
      throw new ConflictException('There is no payment due on this link.');
    }

    const owner = await this.prisma.estimate.findFirst({
      where: {
        publicTokenEnabled: true,
        dealerModeSnapshot: DealerMode.INTERNAL,
        OR: [{ publicToken: params.token }, { publicTotalToken: params.token }],
      },
      select: { id: true, idUser: true },
    });
    if (!owner) {
      throw new NotFoundException('Customer payment link not found.');
    }

    return this.createCheckoutSessionForEstimate({
      estimateId: owner.id,
      confirmation: params.confirmation,
      type: params.type ?? (params.sequences || params.payFullBalance || params.customAmount !== undefined ? PaymentType.INSTALLMENT : publicContext.payment.type),
      sequence: params.items || params.sequences || params.payFullBalance || params.customAmount !== undefined ? undefined
        : params.sequence ?? (params.type === undefined ? publicContext.payment.sequence : undefined),
      items: params.items,
      sequences: params.sequences,
      payFullBalance: params.payFullBalance,
      expectedBalance: params.expectedBalance,
      customAmount: params.customAmount,
      installationDepositTermsAccepted: params.installationDepositTermsAccepted,
      cityFeeAccepted: params.cityFeeAccepted,
      user: { id: owner.idUser, role: { name: 'dealer' } },
      publicToken: params.token,
      fulfillmentRevision: params.fulfillmentRevision,
      publicAgreementId: params.agreementId,
    });
  }

  async previewPayment(params: PreviewSelection): Promise<PaymentQuote> {
    return this.prisma.$transaction(async tx => {
      const user = params.manual ? await this.manualPaymentOwner(tx, params.estimateId, params.user) : params.user;
      const type = params.type ?? (params.customAmount !== undefined ? PaymentType.INSTALLMENT : PaymentType.MATERIAL);
      let selection = { ...params, type };
      // An expired estimate can resume a partial or grouped session, never a new amount.
      if (params.resumeSequence !== undefined) {
        const estimate = await tx.estimate.findUnique({
          where: { id: params.estimateId }, select: { idUser: true, dealerNetworkSnapshot: true, payments: true },
        });
        if (!estimate || billingAccountId(estimate) !== user.id || params.manual || type !== PaymentType.INSTALLMENT)
          throw new NotFoundException('Estimate not found.');
        const saved = paymentCheckoutGroups(estimate.payments).find(group =>
          group.items.every(item => item.type === PaymentType.INSTALLMENT) &&
          group.items.some(item => item.sequence === params.resumeSequence));
        if (!saved) throw estimateExpiredError();
        const schedule = await getPaymentSchedule(tx, params.estimateId);
        selection = saved.items.length === 1 && schedule?.next?.sequence === params.resumeSequence &&
          new Decimal(saved.baseAmount).eq(schedule.next.balance)
          ? { estimateId: params.estimateId, user, type, sequence: params.resumeSequence }
          : { estimateId: params.estimateId, user, type, customAmount: Number(saved.baseAmount),
              expectedBalance: Number(schedule?.fullBalance?.amount) };
      }
      const contexts = await this.selectedPaymentContexts(tx, selection, user, true);
      const estimate = contexts[0].estimate;
      if (!params.manual && estimate.dealerModeSnapshot === DealerMode.INTERNAL)
        throw new ConflictException('Internal dealer charges must be paid by the final customer from the public share link.');
      let quote = buildPaymentQuote(contexts, estimate.payments, params.manual, true);
      if (!params.manual && !quote.checkoutStarted) {
        await priceAccountCredit(tx, contexts, user.id, params.applyAccountCredit === true);
        quote = buildPaymentQuote(contexts);
      }
      if (params.resumeSequence !== undefined && !quote.checkoutStarted) throw estimateExpiredError();
      // Staff can still see the amount due while the customer resumes a pending link.
      // Manual registration independently enforces expiration before any payment changes.
      if (!quote.checkoutStarted && !(params.manual && hasPendingCheckout(estimate))) assertNewPaymentAllowed(estimate);
      return quote;
    });
  }

  async previewPublicPayment(params: {
    token: string; items?: PaymentSelection[]; customAmount?: number; expectedBalance?: number;
  }): Promise<PaymentQuote> {
    return this.prisma.$transaction(async tx => {
      const { estimate, normalizedToken } = await this.findPublicEstimateForPayment(params.token, tx);
      if (estimate.dealerModeSnapshot !== DealerMode.INTERNAL || await estimateNewBusinessBlocked(tx, estimate))
        throw new NotFoundException('Customer payment link not found.');
      if (!params.items && params.customAmount === undefined)
        throw new BadRequestException('Select distinct payment items and review their total before payment.');
      const user: AuthUser = { id: estimate.idUser, role: { name: 'dealer' } };
      const contexts = await this.selectedPaymentContexts(tx, {
        estimateId: estimate.id, type: PaymentType.INSTALLMENT, publicToken: normalizedToken,
        items: params.items, customAmount: params.customAmount, expectedBalance: params.expectedBalance,
      }, user, true);
      const quote = buildPaymentQuote(contexts, estimate.payments);
      if (!quote.checkoutStarted) assertNewPaymentAllowed(estimate);
      return quote;
    });
  }

  private async scheduleForPayer(tx: Prisma.TransactionClient, estimateId: number, user: AuthUser, readOnly = false) {
    // Revalidate the payer and principal under the same lock as payment writes.
    if (!readOnly) await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
    const estimate = await tx.estimate.findUnique({
      where: { id: estimateId },
      select: { idUser: true, dealerNetworkSnapshot: true },
    });
    if (!estimate || billingAccountId(estimate) !== user.id) throw new NotFoundException('Estimate not found.');
    return getPaymentSchedule(tx, estimateId);
  }

  private async selectedPaymentContexts(
    tx: Prisma.TransactionClient,
    params: {
      estimateId: number; type: PaymentType; sequence?: number; sequences?: number[];
      items?: PaymentSelection[]; publicToken?: string; payFullBalance?: boolean;
      expectedBalance?: number; customAmount?: number; installationDepositTermsAccepted?: boolean;
      confirmedAmountCents?: number;
    },
    user: AuthUser,
    preview = false,
  ) {
    const isCustom = params.customAmount !== undefined;
    if (isCustom && (params.type !== PaymentType.INSTALLMENT || params.sequence !== undefined ||
      params.sequences !== undefined || params.items !== undefined || params.payFullBalance !== undefined))
      throw new BadRequestException('Choose a custom amount or specific installments, not both.');
    if (params.sequences !== undefined && (
      params.type !== PaymentType.INSTALLMENT || params.sequence !== undefined ||
      !Array.isArray(params.sequences) || !params.sequences.length || params.sequences.length > 50 ||
      params.sequences.some(s => !Number.isSafeInteger(s) || s < 1) ||
      new Set(params.sequences).size !== params.sequences.length
    )) throw new BadRequestException('Select one or more distinct installments that are due.');
    const sequences = params.sequences ? [...params.sequences].sort((a, b) => a - b) : [params.sequence];
    let selections: Array<{ type: PaymentType; sequence?: number }> = sequences.map(sequence => ({ type: params.type, sequence }));
    const advanceSelectionKeys = new Set<string>();
    const customAmounts = new Map<number, string>();
    if (isCustom) {
      const schedule = await this.scheduleForPayer(tx, params.estimateId, user, preview && params.confirmedAmountCents === undefined);
      if (params.confirmedAmountCents !== undefined && schedule?.fullBalance && typeof params.expectedBalance === 'number' &&
          !new Decimal(params.expectedBalance).eq(schedule.fullBalance.amount)) {
        // The approved maximum can change independently of the cash received.
        throw manualPaymentChanged(params.confirmedAmountCents);
      }
      const allocations = allocateCustomPayment(schedule, params.customAmount!, params.expectedBalance);
      selections = allocations.map(allocation => {
        customAmounts.set(allocation.sequence, allocation.amount);
        return { type: PaymentType.INSTALLMENT, sequence: allocation.sequence };
      });
    }
    if (params.items !== undefined) {
      if (!params.publicToken || params.payFullBalance || params.sequence !== undefined || params.sequences !== undefined ||
          !Array.isArray(params.items) || !params.items.length || params.items.length > 50 ||
          params.items.some(p => !p || !Object.values(PaymentType).includes(p.type) || !Number.isSafeInteger(p.sequence) || p.sequence < 1) ||
          new Set(params.items.map(paymentSelectionKey)).size !== params.items.length ||
          typeof params.expectedBalance !== 'number' || !Number.isFinite(params.expectedBalance) || params.expectedBalance < 0 ||
          new Prisma.Decimal(params.expectedBalance).decimalPlaces() > 2) {
        throw new BadRequestException('Select distinct payment items and review their total before payment.');
      }
      const { estimate } = await this.findPublicEstimateForPayment(params.publicToken, tx);
      if (estimate.id !== params.estimateId || estimate.idUser !== user.id || estimate.dealerModeSnapshot !== DealerMode.INTERNAL) throw new NotFoundException('Customer payment link not found.');
      const options = await this.publicPaymentOptions(tx, estimate, await getPaymentSchedule(tx, estimate.id));
      if (params.items.some(item => !options.payments.some(p => paymentSelectionKey(p) === paymentSelectionKey(item)))) {
        throw new ConflictException('A selected payment is no longer available. Refresh the payment list.');
      }
      // Una cuota futura ya habilitada para adelanto puede pagarse sola. Se
      // validan los mismos límites de saldo, firma, revisión y titular del total.
      for (const item of params.items) {
        if (options.payments.find(p => paymentSelectionKey(p) === paymentSelectionKey(item))?.advanceOnly)
          advanceSelectionKeys.add(paymentSelectionKey(item));
      }
      selections = [...params.items];
    }
    if (params.payFullBalance) {
      if (params.type !== PaymentType.INSTALLMENT || params.sequence !== undefined || params.sequences !== undefined ||
        typeof params.expectedBalance !== 'number' || !Number.isFinite(params.expectedBalance) ||
        params.expectedBalance <= 0 || new Prisma.Decimal(params.expectedBalance).decimalPlaces() > 2) {
        throw new BadRequestException('Review the full project balance before payment.');
      }
      const schedule = await this.scheduleForPayer(tx, params.estimateId, user, preview && params.confirmedAmountCents === undefined);
      let fullBalance: { amount: string; items: PaymentSelection[] } | null = schedule?.fullBalance
        ? { amount: schedule.fullBalance.amount, items: schedule.fullBalance.sequences.map(sequence => ({ type: PaymentType.INSTALLMENT, sequence })) } : null;
      if (params.publicToken) {
        const { estimate } = await this.findPublicEstimateForPayment(params.publicToken, tx);
        if (estimate.id !== params.estimateId || estimate.idUser !== user.id || estimate.dealerModeSnapshot !== DealerMode.INTERNAL) throw new NotFoundException('Customer payment link not found.');
        fullBalance = (await this.publicPaymentOptions(tx, estimate, schedule)).fullBalance;
      }
      if (!fullBalance) throw new ConflictException('The full project balance is not available. Refresh the payment schedule.');
      if (!new Prisma.Decimal(params.expectedBalance).eq(fullBalance.amount)) {
        if (params.confirmedAmountCents !== undefined) throw manualPaymentChanged(params.confirmedAmountCents, cents(fullBalance.amount));
        throw new ConflictException('The project balance changed. Refresh and review the updated amount before payment.');
      }
      selections = fullBalance.items;
    }
    const contexts: SelectedPaymentContext[] = [];
    // Orden estable para repartir recargos, registrar recibos y reanudar la misma selección.
    if (!isCustom) selections.sort((a, b) => a.type.localeCompare(b.type) || (a.sequence ?? 0) - (b.sequence ?? 0));
    const reads: CheckoutPreviewReads | undefined = preview && params.confirmedAmountCents === undefined && selections.length > 1
      ? { tx, estimateId: params.estimateId } : undefined;
    for (const item of selections) {
      const context = await this.installationWorkflow.getPaymentContext(
        params.estimateId, item.type, item.sequence, params.installationDepositTermsAccepted, user, tx,
        { preview, ...(reads && { reads }),
          ...((isCustom || params.payFullBalance || advanceSelectionKeys.has(paymentSelectionKey(item))) ? { allowAdvance: true } : {}) },
      );
      const selected: SelectedPaymentContext = { ...context, type: item.type,
        ...(item.type === PaymentType.INSTALLMENT ? { installmentBalance: new Decimal(context.baseAmount) } : {}),
      };
      if (isCustom) {
        selected.baseAmount = new Decimal(customAmounts.get(context.paymentSequence)!);
        if (selected.baseAmount.gt(context.baseAmount)) throw new ConflictException('The installment balance changed. Refresh before paying.');
        if (context.processingComponents) selected.processingComponents = partialProcessingComponents(context.processingComponents, selected.baseAmount);
      }
      contexts.push(selected);
    }
    if (params.items && !contexts.reduce((sum, c) => sum.add(c.baseAmount.toString()), new Prisma.Decimal(0)).eq(params.expectedBalance!)) {
      throw new ConflictException('The selected balance changed. Refresh and review the updated amount before payment.');
    }
    // Calcula el recargo una sola vez sobre el total y distribuye los centavos sin perderlos.
    if (contexts.length > 1 || isCustom) {
      let base = new Prisma.Decimal(0);
      let fee = new Prisma.Decimal(0);
      for (const context of contexts) {
        base = base.add(context.baseAmount.toFixed(2));
        const cumulativeFee = base.mul(context.surchargePercent.toString()).div(100).toDecimalPlaces(2);
        const allocatedFee = cumulativeFee.minus(fee);
        context.surchargeAmount = new Decimal(allocatedFee.toFixed(2));
        context.totalAmount = context.baseAmount.add(context.surchargeAmount);
        fee = cumulativeFee;
      }
    }
    // Guarda el plan vigente antes del primer cobro/checkout, dentro de su misma transacción.
    if (!preview && contexts[0]) await refreshDraftEarningsPlan(tx, contexts[0].estimate, { freeze: true });
    return contexts;
  }

  private async requireDeliveryReviewBeforeCheckout(
    tx: Prisma.TransactionClient, contexts: SelectedPaymentContext[],
    request: { publicToken?: string; fulfillmentRevision?: string }, resuming = false,
  ) {
    const { estimate, job } = contexts[0];
    assertCheckoutFulfillment(estimate, request, resuming);
    // Preserve the original address/pickup check for pre-existing client checkouts and payment history.
    if (!estimate.fulfillment && !job && !estimate.order && estimate.user.role.name === 'client' &&
      contexts.some(item => item.type === PaymentType.MATERIAL || item.type === PaymentType.INSTALLMENT)) {
      await assertClientDeliveryDecision(estimate.id, tx);
    }
  }

  private async resumeOrCloseSelectedCheckouts(
    tx: Prisma.TransactionClient,
    existing: Array<{ stripeSessionId: string | null; status: PaymentStatus } | null>,
    contexts: Awaited<ReturnType<PaymentsService['selectedPaymentContexts']>>,
    refreshUrl: string,
    request: { publicToken?: string; fulfillmentRevision?: string; confirmation?: string; applyAccountCredit?: boolean },
    expiredSessions: Set<string>,
  ): Promise<{ url: string } | null> {
    const sessions = [...new Set(existing.filter(p => p && ![PaymentStatus.PAID, PaymentStatus.REFUNDED].includes(p.status as any))
      .map(p => p?.stripeSessionId).filter((id): id is string => Boolean(id)))];
    for (const sessionId of sessions) {
      let session: Stripe.Checkout.Session;
      try {
        session = await this.stripe.checkout.sessions.retrieve(sessionId);
      } catch (error: unknown) {
        if ((error as { code?: string })?.code !== 'resource_missing') throw error;
        expiredSessions.add(sessionId);
        await this.closeUnpaidCheckoutSession(sessionId, PaymentStatus.EXPIRED, tx);
        continue;
      }
      if (this.isCompletedCheckout(session)) {
        await this.processPaidCheckoutSession(tx, session);
        // La selección puede haber cambiado: refresca los saldos confirmados antes de otro cobro.
        return { url: refreshUrl };
      }
      if (session.status === 'complete') throw new ConflictException('Checkout completed, but payment confirmation is pending.');
      const group = await tx.payment.findMany({ where: { stripeSessionId: sessionId } });
      const matchesSelection = group.length === contexts.length && group.every(p =>
        p.idEst === contexts[0].estimate.id && p.status === PaymentStatus.PENDING &&
        contexts.some(c => c.type === p.type && c.paymentSequence === p.sequence && c.baseAmount.eq(grossBase(p))));
      if (session.status === 'open' && matchesSelection) {
        if (request.confirmation) assertPaymentQuote(request.confirmation, buildPaymentQuote(contexts, group));
        await this.requireDeliveryReviewBeforeCheckout(tx, contexts, request, true);
        if (!session.url) throw new BadRequestException('Stripe session has no checkout URL.');
        return { url: session.url };
      }
      if (session.status === 'open') {
        if (request.confirmation) {
          const preview = contexts.map(c => ({ ...c }));
          if (request.applyAccountCredit) await priceAccountCredit(tx, preview, billingAccountId(contexts[0].estimate), true);
          assertPaymentQuote(request.confirmation, buildPaymentQuote(preview));
        }
        await this.requireDeliveryReviewBeforeCheckout(tx, contexts, request);
        assertNewPaymentAllowed(contexts[0].estimate);
        try {
          await this.stripe.checkout.sessions.expire(sessionId);
        } catch (error) {
          const latest = await this.stripe.checkout.sessions.retrieve(sessionId);
          if (this.isCompletedCheckout(latest)) {
            await this.processPaidCheckoutSession(tx, latest);
            return { url: refreshUrl };
          }
          if (latest.status !== 'expired') throw error;
        }
      } else if (session.status !== 'expired') {
        throw new ConflictException('The previous checkout is still processing. Refresh before trying again.');
      }
      expiredSessions.add(sessionId);
      await this.closeUnpaidCheckoutSession(sessionId, PaymentStatus.CANCELED, tx);
    }
    return null;
  }

  // An unpaid installation request may predate fulfillment choices. Keep its
  // original requester and date, only when collecting its first payment.
  private async retainInstallationChoice(tx: Prisma.TransactionClient, context: SelectedPaymentContext) {
    const { estimate, job } = context;
    if (!job?.requestedById || estimate.fulfillment || !fulfillmentState(estimate).eligible) return;
    await tx.estimateFulfillment.create({ data: {
      estimateId: estimate.id, choice: 'INSTALLATION', revision: randomUUID(),
      acceptedAt: job.requestedAt, acceptedById: job.requestedById,
    } });
  }

  // Sessions for different installments can finish in either order. Allocate
  // against confirmed receipts under the same lock as the first capture, never
  // treating an unpaid reservation as collected or rewriting a replayed receipt.
  private async confirmInstallmentAllocation(tx: Prisma.TransactionClient, payments: PaymentWithEstimate[]) {
    const selected = payments.filter(p => p.type === PaymentType.INSTALLMENT && p.status === PaymentStatus.PENDING &&
      (p.processingCostSnapshot as { allocationPolicy?: string } | null)?.allocationPolicy === 'MATERIAL_FIRST');
    if (!selected.length) return;
    const { estimate: project } = selected[0];
    const estimate = { id: project.id, payments: await tx.payment.findMany({
      where: { idEst: project.id }, include: { receipts: { select: { id: true }, take: 1 } },
    }) };
    const plan = planSnapshot(project.paymentPlanSnapshot);
    const policy = priorityPolicy(plan, project.installationJob?.id, estimate.payments, project.order);
    const results = new Map<number, Prisma.InputJsonValue>();
    const targets = selected.filter(p => !plan?.adjustments?.some(row => row.sequence === p.sequence && row.kind === 'CITY_FEE'));
    if (!targets.length) return;
    const contexts = targets.map(payment => {
      let processingComponents: ProcessingComponents;
      try {
        if (!policy || !plan?.locked || project.installationJob?.status === 'CANCELED' ||
          payment.installationJobId !== policy.allocationJobId) throw new Error('Missing confirmed allocation basis.');
        const priorityBasis = installmentBasis(plan, plan.locked.amounts, estimate.payments, payment.sequence);
        priorityBasis.share = checkoutInstallationShare(payment.processingCostSnapshot);
        processingComponents = { ...pendingProcessingComponents(payment.baseAmount), ...policy, priorityBasis };
      } catch {
        processingComponents = { ...pendingProcessingComponents(payment.baseAmount), ...policy };
      }
      return { estimate, payment, paymentSequence: payment.sequence, baseAmount: payment.baseAmount,
        accountCreditApplied: payment.creditReserved, processingComponents };
    });
    await this.allocateCheckoutPrincipal(tx, contexts, targets);
    for (const { payment, processingComponents } of contexts) {
      results.set(payment.id, freezeProcessingCostSnapshot({ baseAmount: payment.baseAmount,
        surchargeAmount: payment.surchargeAmount, totalAmount: payment.amount, processingComponents }));
    }
    return results;
  }

  private async allocateCheckoutPrincipal(tx: Prisma.TransactionClient, contexts: AllocationContext[],
    existing: Array<{ id: number } | null>) {
    const priority = contexts.some(item => item.processingComponents?.priorityBasis);
    if (!priority && !contexts.some(item => item.processingComponents?.installationShare?.basis)) return;
    const { estimate } = contexts[0];
    const receipts = await tx.paymentReceipt.findMany({
      where: priority ? { paymentId: { in: estimate.payments.map(p => p.id) } } : { payment: { idEst: estimate.id } },
      orderBy: { id: 'asc' },
      include: { payment: { select: { type: true, sequence: true } }, allocations: { include: { refund: { select: { status: true } } } } },
    });
    const refundedCharges = [...new Set(receipts.filter(receipt => receipt.stripeChargeId &&
      receipt.allocations.some(row => row.refund.status === 'succeeded')).map(receipt => receipt.stripeChargeId!))];
    const costs = refundedCharges.length ? await tx.stripeProcessingCost.findMany({
      where: { stripeChargeId: { in: refundedCharges } }, select: { stripeChargeId: true, status: true, allocationSnapshot: true },
    }) : [];
    // Earlier plans reserve open attempts. Material-first installments are
    // finalized in collection order, independent of checkout creation order.
    const reserved = priority ? [] : await tx.payment.findMany({
      where: { idEst: estimate.id, status: PaymentStatus.PENDING, stripeSessionId: { not: null },
        id: { notIn: existing.flatMap(p => p ? [p.id] : []) } },
      select: { id: true, amount: true, surchargeAmount: true, processingCostSnapshot: true, type: true },
      orderBy: { id: 'asc' },
    });
    const ordered = priority ? [...contexts].sort((a, b) => a.paymentSequence - b.paymentSequence) : contexts;
    if (priority) allocateSelectedPrincipal(ordered, estimate.payments, receipts, costs);
    allocateInstallationCheckoutShares(ordered, receipts, costs, reserved.map(payment => ({
      ...payment, id: -payment.id, payment: { type: payment.type }, allocations: [],
    })));
  }

  async createCheckoutSessionForEstimate(params: {
    applyAccountCredit?: boolean;
    estimateId: number;
    confirmation?: string;
    fulfillmentRevision?: string;
    type?: PaymentType;
    sequence?: number;
    sequences?: number[];
    items?: PaymentSelection[];
    payFullBalance?: boolean;
    expectedBalance?: number;
    customAmount?: number;
    installationDepositTermsAccepted?: boolean;
    cityFeeAccepted?: boolean;
    materialAccepted?: boolean;
    user: AuthUser;
    publicToken?: string;
    publicAgreementId?: string;
  }) {
    const type = params.type ?? (params.customAmount !== undefined ? PaymentType.INSTALLMENT : PaymentType.MATERIAL);
    const expiredSessions = new Set<string>();
    if (params.applyAccountCredit && (params.publicToken || !params.confirmation)) throw creditChanged();

    return this.prisma.$transaction(async (tx) => {
      if (params.publicToken) {
        // Evita leer un estado anterior a la exención antes de bloquear Estimate.
        await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${params.estimateId} FOR UPDATE`;
        const publicEstimate = await tx.estimate.findFirst({
          where: {
            id: params.estimateId,
            publicTokenEnabled: true,
            dealerModeSnapshot: DealerMode.INTERNAL,
            OR: [
              { publicToken: params.publicToken },
              { publicTotalToken: params.publicToken },
            ],
          },
          select: { id: true },
        });
        if (!publicEstimate) {
          throw new NotFoundException('Customer payment link not found.');
        }
      }

      const contexts = await this.selectedPaymentContexts(tx, { ...params, type }, params.user);
      const context = contexts[0];
      if (
        context.estimate.dealerModeSnapshot === DealerMode.INTERNAL &&
        !params.publicToken
      ) {
        throw new ConflictException(
          'Internal dealer charges must be paid by the final customer from the public share link.',
        );
      }
      const requiresMaterialAcceptance =
        contexts.some(c => c.type === PaymentType.MATERIAL || (c.type === PaymentType.INSTALLMENT && c.paymentSequence === 1)) &&
        context.estimate.user.role.name === 'client';
      if (requiresMaterialAcceptance && params.materialAccepted !== true) {
        throw new BadRequestException(
          'Review and accept the material details in your estimate before payment.',
        );
      }
      for (const selected of contexts) await this.acceptCityFee(tx, selected, params.cityFeeAccepted, params.estimateId, params.user.id);
      const materialAcceptance = requiresMaterialAcceptance
        ? {
            materialAcceptanceText: MATERIAL_ACCEPTANCE_TEXT,
            materialAcceptedAt: new Date(),
          }
        : {};
      // El servidor exige la firma aunque se omita agreementId. El depósito
      // conserva su propia aceptación de términos y no exige contrato firmado.
      if (params.publicToken && contexts.some(c => c.type !== PaymentType.INSTALLATION_DEPOSIT)) {
        await requireSignedAgreementForPayment(
          tx, params.estimateId, params.publicToken, params.publicAgreementId,
        );
      }
      const firstType = context.type;
      const frontendUrl = this.getFrontendUrl();
      const checkoutRef = randomUUID();
      const query = params.publicToken
        ? `token=${encodeURIComponent(params.publicToken)}&type=${firstType}&sequence=${context.paymentSequence}${params.publicAgreementId ? `&agreementId=${encodeURIComponent(params.publicAgreementId)}` : ''}`
        : `estimateId=${params.estimateId}&type=${firstType}&sequence=${context.paymentSequence}`;
      const successUrl = params.publicToken
        ? `${frontendUrl}/public/checkout/success?${query}`
        : `${frontendUrl}/checkout/success?${query}`;
      const cancelUrl = params.publicToken
        ? `${frontendUrl}/public/checkout/cancel?${query}&checkoutRef=${checkoutRef}`
        : `${frontendUrl}/checkout/cancel?${query}&checkoutRef=${checkoutRef}`;
      const payer = this.getPayerSnapshot(context.estimate);

      const existingPayments = [] as Array<Awaited<ReturnType<typeof tx.payment.findUnique>>>;
      for (const selected of contexts) {
        const existing = await tx.payment.findUnique({ where: { idEst_type_sequence: {
          idEst: params.estimateId, type: selected.type, sequence: selected.paymentSequence,
        } } });
        if (existing?.refundReviewPending) throw new ConflictException('Review this refund before collecting another payment.');
        if (existing && [PaymentStatus.PAID, PaymentStatus.REFUNDED].includes(existing.status as any) && !hasRefundHistory(existing) &&
          !(selected.type === PaymentType.INSTALLMENT && selected.installmentBalance?.gt(0) &&
            canCollectInstallmentBalance(existing, hasRetainedInstallationDeposit(selected.estimate)))) {
          throw new ConflictException(`${type} payment is already paid or requires administrative reconciliation.`);
        }
        existingPayments.push(existing);
      }
      if (type === PaymentType.INSTALLMENT || params.publicToken) {
        const refreshUrl = params.publicToken
          ? params.publicAgreementId
            ? `${frontendUrl}/public/estimates/${encodeURIComponent(params.publicToken)}/agreements/${encodeURIComponent(params.publicAgreementId)}`
            : `${frontendUrl}/public/payments/${encodeURIComponent(params.publicToken)}`
          : context.estimate.order ? `${frontendUrl}/orders/${context.estimate.order.id}` : `${frontendUrl}/estimates/${params.estimateId}/edit#estimate-payment`;
        const resumed = await this.resumeOrCloseSelectedCheckouts(tx, existingPayments, contexts, refreshUrl, params, expiredSessions);
        if (resumed) return resumed;
      }
      const existingPayment = type === PaymentType.INSTALLMENT || params.publicToken ? null : existingPayments[0];
      if (existingPayment?.stripeSessionId) {
        try {
          const existingSession = await this.stripe.checkout.sessions.retrieve(
            existingPayment.stripeSessionId,
          );
          if (this.isCompletedCheckout(existingSession)) {
            const processed = await this.processPaidCheckoutSession(
              tx,
              existingSession,
            );
            if (!processed) {
              throw new BadRequestException(
                'Paid checkout could not be processed.',
              );
            }
            return { url: successUrl };
          }
          if (
            existingPayment.status === PaymentStatus.PENDING &&
            existingSession.status === 'open'
          ) {
            if (!existingSession.url) {
              throw new BadRequestException(
                'Stripe session has no checkout URL.',
              );
            }
            if (params.confirmation) assertPaymentQuote(params.confirmation, buildPaymentQuote(contexts, [existingPayment], false, true));
            await this.requireDeliveryReviewBeforeCheckout(tx, contexts, params, true);
            // Conserva la fecha original al reanudar la misma sesión aceptada.
            if (
              requiresMaterialAcceptance &&
              (!existingPayment.materialAcceptedAt ||
                existingPayment.materialAcceptanceText !== MATERIAL_ACCEPTANCE_TEXT)
            ) {
              await tx.payment.update({
                where: { id: existingPayment.id },
                data: materialAcceptance,
              });
            }
            return { url: existingSession.url };
          }
          if (existingSession.status === 'complete') {
            throw new ConflictException(
              'Checkout completed, but Stripe payment confirmation is pending.',
            );
          }
          if (existingSession.status === 'expired') expiredSessions.add(existingPayment.stripeSessionId);
        } catch (error: unknown) {
          const stripeError =
            typeof error === 'object' && error !== null
              ? (error as { code?: string })
              : null;
          if (stripeError?.code !== 'resource_missing') throw error;
          expiredSessions.add(existingPayment.stripeSessionId);
        }
      }

      if (existingPayment?.status === PaymentStatus.PAID && !hasRefundHistory(existingPayment)) {
        throw new ConflictException(`${type} payment is already paid.`);
      }

      if (existingPayment?.stripeSessionId && expiredSessions.has(existingPayment.stripeSessionId))
        await this.closeUnpaidCheckoutSession(existingPayment.stripeSessionId, PaymentStatus.EXPIRED, tx);
      const lots = params.applyAccountCredit ? await priceAccountCredit(tx, contexts, params.user.id, true) : [];
      if (params.confirmation) assertPaymentQuote(params.confirmation, buildPaymentQuote(contexts));
      assertNewPaymentAllowed(context.estimate);
      await this.requireDeliveryReviewBeforeCheckout(tx, contexts, params);
      await this.retainInstallationChoice(tx, context);
      const checkoutShares = contexts.map(item => item.processingComponents?.priorityBasis?.share);
      await this.allocateCheckoutPrincipal(tx, contexts, existingPayments);
      const payments = [] as Array<{ id: number }>;
      for (const [index, context] of contexts.entries()) {
        const processingCostSnapshot = freezeProcessingCostSnapshot(context, checkoutShares[index]);
        const previous = existingPayments.find(payment => payment?.type === context.type && payment.sequence === context.paymentSequence);
        const obligation = context.installmentBalance === undefined ? {} : {
          originalBaseAmount: new Prisma.Decimal(installmentObligation(context.installmentBalance, previous).toFixed(2)),
        };
        const payment = await tx.payment.upsert({
          where: {
            idEst_type_sequence: {
              idEst: params.estimateId,
              type: context.type,
              sequence: context.paymentSequence,
            },
          },
          create: {
            idEst: params.estimateId,
            type: context.type,
            sequence: context.paymentSequence,
            installationJobId: context.job?.id ?? null,
            extraChargeId: context.extraCharge?.id ?? null,
            deliveryId: context.delivery?.id ?? null,
            userId: context.estimate.idUser,
            ...payer,
            ...obligation,
            ...(context.accountCreditApplied && { creditReserved: context.accountCreditApplied.toFixed(2) }),
            ...(requiresMaterialAcceptance && context.paymentSequence === 1 ? materialAcceptance : {}),
            baseAmount: new Prisma.Decimal(context.baseAmount.toFixed(2)),
            surchargePercent: new Prisma.Decimal(
              context.surchargePercent.toFixed(4),
            ),
            surchargeAmount: new Prisma.Decimal(
              context.surchargeAmount.toFixed(2),
            ),
            amount: new Prisma.Decimal(context.totalAmount.toFixed(2)),
            processingCostSnapshot,
            currency: 'usd',
            status: PaymentStatus.PENDING,
            paymentMethod: PaymentMethod.OTHER,
            paymentMethodLabel: 'Stripe — awaiting confirmation',
            stripeMethodType: null,
            stripeFundingSourceGroup: null,
          },
          update: {
            installationJobId: context.job?.id ?? null,
            extraChargeId: context.extraCharge?.id ?? null,
            deliveryId: context.delivery?.id ?? null,
            userId: context.estimate.idUser,
            ...payer,
            ...obligation,
            ...(context.accountCreditApplied && { creditReserved: context.accountCreditApplied.toFixed(2) }),
            ...(requiresMaterialAcceptance && context.paymentSequence === 1 ? materialAcceptance : {}),
            baseAmount: new Prisma.Decimal(context.baseAmount.toFixed(2)),
            surchargePercent: new Prisma.Decimal(
              context.surchargePercent.toFixed(4),
            ),
            surchargeAmount: new Prisma.Decimal(
              context.surchargeAmount.toFixed(2),
            ),
            amount: new Prisma.Decimal(context.totalAmount.toFixed(2)),
            processingCostSnapshot,
            currency: 'usd',
            status: PaymentStatus.PENDING,
            paymentMethod: PaymentMethod.OTHER,
            paymentMethodLabel: 'Stripe — awaiting confirmation',
            stripeMethodType: null,
            stripeFundingSourceGroup: null,
            // A credit-only partial installment has no cash receipt. Keep its
            // payment history visible even if the next attempt is canceled.
            paidAt: cents(previous?.creditApplied) && !cents(previous?.netPaidBaseAmount) ? previous?.paidAt : null,
            manualReference: null,
            manualNote: null,
            recordedById: null,
            stripeSessionId: null,
            stripePaymentIntentId: null,
          },
        });

        payments.push(payment);
      }

      // The previous session lookup and local writes can cross the deadline.
      assertNewPaymentAllowed(context.estimate);
      const reservations = await reserveAccountCredit(tx, params.estimateId, payments, contexts, lots);
      if (reservations.length && contexts.every(c => c.totalAmount.isZero())) {
        // A fully covered purchase still requires the confirmed quote, all
        // original acceptances, and the ordinary order/milestone workflow.
        const { estimate, job } = context;
        const wasActive = job && !estimate.order && estimate.status.name === 'Active';
        const before = await readInstallmentNoticeEligibility(tx, params.estimateId, [], { includePreOrder: true });
        const paidAt = new Date();
        for (const { id } of payments) {
          const row = await tx.payment.findUniqueOrThrow({ where: { id } });
          await consumeAccountCredit(tx, row, null);
          await tx.payment.update({ where: { id }, data: {
            status: PaymentStatus.PAID, paidAt, paymentMethodLabel: 'Account credit',
          } });
        }
        await this.applyCollectedPaymentEffects(tx, params.estimateId, payments.map(p => p.id), before);
        await reconcileCompanyProfit(tx, params.estimateId);
        // Credit has no cash receipt. Notify once for the transition, after all allocations.
        if (wasActive) {
          const updated = await tx.estimate.findUniqueOrThrow({
            where: { id: estimate.id },
            select: { status: { select: { name: true } }, order: { select: { id: true } } },
          });
          if (!updated.order && updated.status.name === PENDING_ORDER_REVIEW) {
            await this.notifications.createAndSendToRoles(['admin'], {
              message: `Estimate #${estimate.number} is pending order review. The required payment was completed using account credit.`,
              actionUrl: `/estimates/${estimate.id}/edit`,
              actionLabel: 'Review order',
              dedupeKey: `estimate:${estimate.id}:order-review:credit:admin`,
            }, { db: tx });
          }
        }
        return { url: successUrl };
      }
      const session = await this.stripe.checkout.sessions.create({
        mode: 'payment',
        ui_mode: 'hosted_page',
        expires_at: checkoutPromotionExpiry(context.estimate),
        success_url: successUrl,
        cancel_url: cancelUrl,
        payment_method_types: ['card'],
        line_items: contexts.filter(c => !reservations.length || c.totalAmount.gt(0)).map(context => {
          const feeDescription = context.surchargeAmount.gt(0)
            ? `Card processing fee: $${context.surchargeAmount.toFixed(2)}.` : '';
          return { quantity: 1, price_data: {
            currency: 'usd',
            unit_amount: Math.round(context.totalAmount.toNumber() * 100),
            product_data: {
              name: context.description,
              description: context.type === PaymentType.INSTALLATION_DEPOSIT
                ? `${context.job?.depositTermsSnapshot || INSTALLATION_DEPOSIT_TERMS}${feeDescription ? ` ${feeDescription}` : ''}`
                : feeDescription || undefined,
            },
          } };
        }),
        metadata: {
          paymentId: String(payments[0].id),
          paymentIds: payments.map(p => p.id).join(','),
          checkoutRef,
          ...(params.payFullBalance ? { paymentScope: 'FULL_PROJECT_BALANCE' } : {}),
          ...(params.customAmount !== undefined ? { paymentScope: 'CUSTOM_PROJECT_AMOUNT' } : {}),
          estimateId: String(params.estimateId),
          userId: String(context.estimate.idUser),
          paymentType: contexts.every(c => c.type === firstType) ? firstType : 'MIXED',
          payerType: payer.payerType,
        },
        ...(payer.payerEmail ? { customer_email: payer.payerEmail } : {}),
      });
      if (!session.url) {
        throw new BadRequestException('Stripe session URL not returned.');
      }

      for (const payment of payments) {
        await tx.payment.update({ where: { id: payment.id }, data: { stripeSessionId: session.id } });
      }
      if (reservations.length) await tx.creditUse.updateMany({
        where: { id: { in: reservations } }, data: { stripeSessionId: session.id },
      });
      return { url: session.url };
    }, { timeout: 30_000 }).catch(async error => {
      // Roll back checkout writes, but don't keep quoting a session Stripe confirmed has expired.
      for (const stripeSessionId of expiredSessions) {
        await this.closeUnpaidCheckoutSession(stripeSessionId, PaymentStatus.EXPIRED);
      }
      throw error;
    });
  }

  async cancelCheckoutSessionForEstimate(params: {
    estimateId: number;
    type?: PaymentType;
    sequence?: number;
    checkoutRef?: string;
    user: AuthUser;
    publicToken?: string;
  }) {
    const type = params.type ?? PaymentType.MATERIAL;
    const estimate = await this.prisma.estimate.findUnique({
      where: { id: params.estimateId },
      include: {
        order: true,
        payments: {
          where: {
            type,
            ...(params.sequence ? { sequence: params.sequence } : {}),
          },
          orderBy: { sequence: 'desc' },
          take: 1,
        },
      },
    });
    const publicTokenMatches =
      !params.publicToken ||
      (estimate?.publicTokenEnabled === true &&
        estimate.dealerModeSnapshot === DealerMode.INTERNAL &&
        (estimate.publicToken === params.publicToken ||
          estimate.publicTotalToken === params.publicToken));
    if (
      !estimate ||
      billingAccountId(estimate) !== params.user.id ||
      !publicTokenMatches
    ) {
      throw new NotFoundException(`Estimate #${params.estimateId} not found.`);
    }

    const payment = estimate.payments[0];
    if (!payment?.stripeSessionId) {
      return {
        status:
          payment?.status === PaymentStatus.PAID
            ? ('paid' as const)
            : ('canceled' as const),
        orderId: estimate.order?.id ?? null,
      };
    }

    const finalizePaid = async (session: Stripe.Checkout.Session) => {
      const processed = await this.prisma.$transaction((tx) =>
        this.processPaidCheckoutSession(tx, session),
        { timeout: 30000 },
      );
      if (!processed)
        throw new BadRequestException('Paid checkout could not be processed.');
      const order = await this.prisma.order.findUnique({
        where: { idEst: params.estimateId },
        select: { id: true },
      });
      return { status: 'paid' as const, orderId: order?.id ?? null };
    };

    const stripeSessionId = payment.stripeSessionId;
    let session: Stripe.Checkout.Session;
    try {
      session = await this.stripe.checkout.sessions.retrieve(stripeSessionId);
    } catch (error: unknown) {
      const stripeError =
        typeof error === 'object' && error !== null
          ? (error as { code?: string })
          : null;
      if (stripeError?.code !== 'resource_missing') throw error;
      await this.closeUnpaidCheckoutSession(
        stripeSessionId,
        PaymentStatus.CANCELED,
      );
      return {
        status: 'canceled' as const,
        orderId: estimate.order?.id ?? null,
      };
    }

    // Una página de cancelación antigua no debe cerrar un checkout más reciente.
    if (params.checkoutRef && session.metadata?.checkoutRef !== params.checkoutRef) {
      return { status: 'canceled' as const, orderId: estimate.order?.id ?? null };
    }
    if (this.isCompletedCheckout(session)) return finalizePaid(session);
    if (session.status === 'open') {
      try {
        await this.stripe.checkout.sessions.expire(stripeSessionId);
      } catch (error) {
        const latest =
          await this.stripe.checkout.sessions.retrieve(stripeSessionId);
        if (this.isCompletedCheckout(latest)) return finalizePaid(latest);
        if (latest.status !== 'expired') throw error;
      }
    } else if (session.status === 'complete') {
      throw new ConflictException(
        'Checkout completed, but payment confirmation is pending.',
      );
    }

    await this.closeUnpaidCheckoutSession(
      stripeSessionId,
      PaymentStatus.CANCELED,
    );
    return { status: 'canceled' as const, orderId: estimate.order?.id ?? null };
  }

  async cancelCheckoutSessionForPublicToken(params: {
    token: string;
    type?: PaymentType;
    sequence?: number;
    checkoutRef?: string;
  }) {
    const owner = await this.prisma.estimate.findFirst({
      where: {
        publicTokenEnabled: true,
        dealerModeSnapshot: DealerMode.INTERNAL,
        OR: [{ publicToken: params.token }, { publicTotalToken: params.token }],
      },
      select: { id: true, idUser: true },
    });
    if (!owner) {
      throw new NotFoundException('Customer payment link not found.');
    }

    const result = await this.cancelCheckoutSessionForEstimate({
      estimateId: owner.id,
      type: params.type,
      sequence: params.sequence,
      checkoutRef: params.checkoutRef,
      user: { id: owner.idUser, role: { name: 'dealer' } },
      publicToken: params.token,
    });
    return { status: result.status };
  }

  private async closeStripeCheckoutBeforePaymentChange(
    payment: AccountedPayment & {
      id: number;
      status: PaymentStatus;
      stripeSessionId: string | null;
    },
    options: { requireConfirmedClosure?: boolean; manualEstimate?: SelectedPaymentContext['estimate'] },
  ) {
    const { requireConfirmedClosure, manualEstimate } = options;
    const allowRefundRecovery = manualEstimate && hasRefundHistory(payment) && !payment.refundReviewPending;
    if (payment.status === PaymentStatus.PAID && !allowRefundRecovery) {
      throw new ConflictException('This charge is already paid.');
    }
    if (!payment.stripeSessionId) return;

    let session: Stripe.Checkout.Session;
    try {
      session = await this.stripe.checkout.sessions.retrieve(
        payment.stripeSessionId,
      );
    } catch (error: unknown) {
      const stripeError =
        typeof error === 'object' && error !== null
          ? (error as { code?: string })
          : null;
      if (stripeError?.code === 'resource_missing' && !requireConfirmedClosure)
        return;
      throw error;
    }

    if (this.isCompletedCheckout(session)) {
      await this.prisma.$transaction((tx) =>
        this.processPaidCheckoutSession(tx, session),
        { timeout: 30000 },
      );
      throw new ConflictException(
        'Stripe already confirmed this charge as paid.',
      );
    }
    if (session.status === 'complete') {
      throw new ConflictException(
        'Stripe checkout completed and confirmation is still pending.',
      );
    }
    if (
      requireConfirmedClosure &&
      session.status !== 'open' &&
      session.status !== 'expired'
    ) {
      throw new ConflictException(
        'The deposit checkout status could not be confirmed. Try again before waiving it.',
      );
    }
    if (session.status === 'open') {
      if (manualEstimate) assertNewPaymentAllowed(manualEstimate);
      try {
        await this.stripe.checkout.sessions.expire(session.id);
      } catch (error) {
        const latest = await this.stripe.checkout.sessions.retrieve(session.id);
        if (this.isCompletedCheckout(latest)) {
          await this.prisma.$transaction((tx) =>
            this.processPaidCheckoutSession(tx, latest),
            { timeout: 30000 },
          );
          throw new ConflictException(
            'Stripe already confirmed this charge as paid.',
          );
        }
        if (latest.status !== 'expired') throw error;
      }
    }
  }

  async acceptDealerMeasurements(jobId: number, actor: AuthUser) {
    if (!['admin', 'dealer'].includes(actor.role?.name ?? '')) {
      throw new ForbiddenException(
        'Only administrators or the internal dealer who owns the estimate can waive the deposit.',
      );
    }
    const job = await this.installationWorkflow.findJob(jobId, actor);
    this.installationWorkflow.assertDealerMeasurementsCanBeAccepted(job, actor);
    if (job.dealerMeasurementsAcceptedAt) return job;

    for (const payment of job.estimate.payments) {
      if (
        payment.type !== PaymentType.INSTALLATION_DEPOSIT ||
        !payment.stripeSessionId
      )
        continue;
      // Reutiliza el cierre seguro: un pago confirmado o en procesamiento
      // impide continuar. No se elimina ni se modifica un pago realizado.
      await this.closeStripeCheckoutBeforePaymentChange(payment, { requireConfirmedClosure: true });
      await this.closeUnpaidCheckoutSession(
        payment.stripeSessionId,
        PaymentStatus.CANCELED,
      );
    }
    return this.installationWorkflow.acceptDealerMeasurements(jobId, actor);
  }

  private async manualPaymentOwner(db: Prisma.TransactionClient, estimateId: number, actor: AuthUser) {
    const owner = await db.estimate.findUnique({
      where: { id: estimateId },
      select: {
        id: true, idUser: true, dealerNetworkSnapshot: true, dealerModeSnapshot: true,
        user: { select: { role: { select: { name: true } } } },
      },
    });
    if (!owner) throw new NotFoundException(`Estimate #${estimateId} not found.`);
    const isInternalDealerOwner = actor.role?.name === 'dealer' &&
      ((actor.id === owner.idUser && owner.user.role.name === 'dealer' && owner.dealerModeSnapshot === DealerMode.INTERNAL) ||
       networkSnapshot(owner)?.nodes.some(node => node.id === actor.id && node.mode === 'INTERNAL'));
    if (actor.role?.name !== 'admin' && !isInternalDealerOwner) {
      throw new ForbiddenException(
        'Only administrators or the internal dealer who owns this estimate can record a manual payment.',
      );
    }
    return {
      id: billingAccountId(owner),
      role: { name: owner.user.role.name as AuthUser['role']['name'] },
    } satisfies AuthUser;
  }

  async recordManualPayment(params: RecordManualPaymentDto & { actor: AuthUser }) {
    if (params.fundsVerified !== true) {
      throw new BadRequestException(
        'Confirm that the funds are already available before recording a manual payment.',
      );
    }
    if ([PaymentMethod.CARD, PaymentMethod.BANK].includes(params.method as any)) {
      throw new BadRequestException(
        'Card and Stripe bank payments must be confirmed through Stripe. Use ACH or WIRE for a verified manual bank payment.',
      );
    }
    const reference = params.reference.trim();
    if (!reference) {
      throw new BadRequestException(
        'A check number, transfer confirmation, or receipt reference is required.',
      );
    }

    const paidAt = params.paidAt ? new Date(params.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime())) {
      throw new BadRequestException('Invalid payment date.');
    }
    if (paidAt.getTime() > Date.now() + 5 * 60 * 1000) {
      throw new BadRequestException('Payment date cannot be in the future.');
    }

    const ownerUser = await this.manualPaymentOwner(this.prisma, params.estimateId, params.actor);

    const previews = await this.prisma.$transaction(tx => this.selectedPaymentContexts(tx, params, ownerUser, true));
    // A manual payment must never replace an in-flight card payment after expiry.
    assertNewPaymentAllowed(previews[0].estimate);
    assertCheckoutFulfillment(previews[0].estimate, params);
    assertManualPaymentConfirmed(params, previews);
    if (previews.some(c => c.requiresCityFeeAcceptance) && params.cityFeeAccepted !== true) {
      throw new BadRequestException('Confirm customer acceptance of the City Fee adjustment.');
    }
    for (const preview of previews) {
      const existingPayment = await this.prisma.payment.findUnique({ where: { idEst_type_sequence: {
        idEst: params.estimateId, type: params.type, sequence: preview.paymentSequence,
      } } });
      if (existingPayment) {
        // A confirmed partial receipt is immutable history, not an open Stripe
        // checkout. Its next installment balance is revalidated under lock below.
        if (params.type === PaymentType.INSTALLMENT && preview.installmentBalance?.gt(0) &&
          canCollectInstallmentBalance(existingPayment, hasRetainedInstallationDeposit(preview.estimate))) continue;
        await this.closeStripeCheckoutBeforePaymentChange(existingPayment, { manualEstimate: preview.estimate });
        if (existingPayment.stripeSessionId) await this.closeUnpaidCheckoutSession(
          existingPayment.stripeSessionId, PaymentStatus.CANCELED,
        );
      }
    }

    return this.prisma.$transaction(async tx => {
      const contexts = await this.selectedPaymentContexts(tx, params, ownerUser);
      assertCheckoutFulfillment(contexts[0].estimate, params);
      // The estimate is now locked. Another payment or closing checkout may
      // have changed a balance since the preview. Never substitute that amount.
      assertManualPaymentConfirmed(params, contexts);
      await this.retainInstallationChoice(tx, contexts[0]);
      const priorPayments = new Map<number, Awaited<ReturnType<typeof tx.payment.findUnique>>>();
      // Verifica todo antes de escribir: ningún concepto puede quedar registrado parcialmente.
      for (const context of contexts) {
        await this.acceptCityFee(tx, context, params.cityFeeAccepted, params.estimateId, params.actor.id, true);
        const current = await tx.payment.findUnique({ where: { idEst_type_sequence: {
          idEst: params.estimateId, type: params.type, sequence: context.paymentSequence,
        } } });
        const confirmedInstallment = params.type === PaymentType.INSTALLMENT && context.installmentBalance?.gt(0) &&
          current && canCollectInstallmentBalance(current, hasRetainedInstallationDeposit(context.estimate));
        if (current?.refundReviewPending || (current && [PaymentStatus.PAID, PaymentStatus.REFUNDED].includes(current.status as any) && !hasRefundHistory(current) && !confirmedInstallment)) throw new ConflictException('This charge is already paid or requires refund review.');
        if (current?.stripeSessionId && !confirmedInstallment) throw new ConflictException('A new checkout was opened. Close it before recording a manual payment.');
        priorPayments.set(context.paymentSequence, current);
      }
      if (contexts.some(item => item.processingComponents?.allocationPolicy)) {
        await this.allocateCheckoutPrincipal(tx, contexts, [...priorPayments.values()]);
      }
      const before = await readInstallmentNoticeEligibility(tx, params.estimateId, [], { includePreOrder: true });
      assertNewPaymentAllowed(contexts[0].estimate);
      const paymentIds: number[] = [];
      let collectionSource: string | undefined;
      for (const context of contexts) {
        const payer = this.getPayerSnapshot(context.estimate);
        const baseAmount = new Prisma.Decimal(context.baseAmount.toFixed(2));
        const processingCostSnapshot = context.processingComponents ? freezeProcessingCostSnapshot({
          ...context, totalAmount: context.baseAmount, surchargeAmount: new Decimal(0),
        }) : Prisma.DbNull;
        const obligation = context.installmentBalance === undefined ? {} : {
          originalBaseAmount: new Prisma.Decimal(installmentObligation(context.installmentBalance, priorPayments.get(context.paymentSequence)).toFixed(2)),
        };
        const payment = await tx.payment.upsert({
          where: {
            idEst_type_sequence: {
              idEst: params.estimateId,
              type: params.type,
              sequence: context.paymentSequence,
            },
          },
          create: {
            idEst: params.estimateId,
            type: params.type,
            sequence: context.paymentSequence,
            installationJobId: context.job?.id ?? null,
            extraChargeId: context.extraCharge?.id ?? null,
            deliveryId: context.delivery?.id ?? null,
            userId: context.estimate.idUser,
            ...payer,
            ...obligation,
            processingCostSnapshot,
            baseAmount,
            surchargePercent: new Prisma.Decimal(0),
            surchargeAmount: new Prisma.Decimal(0),
            amount: baseAmount,
            currency: 'usd',
            status: PaymentStatus.PAID,
            paymentMethod: params.method,
            paymentMethodLabel: params.method === PaymentMethod.ACH ? 'Bank (ACH)' : params.method === PaymentMethod.WIRE ? 'Bank transfer' : params.method,
            stripeMethodType: null,
            stripeFundingSourceGroup: null,
            paidAt,
            manualReference: reference,
            manualNote: params.note?.trim() || null,
            recordedById: params.actor.id,
          },
          update: {
            installationJobId: context.job?.id ?? null,
            extraChargeId: context.extraCharge?.id ?? null,
            deliveryId: context.delivery?.id ?? null,
            userId: context.estimate.idUser,
            ...payer,
            ...obligation,
            processingCostSnapshot,
            baseAmount,
            surchargePercent: new Prisma.Decimal(0),
            surchargeAmount: new Prisma.Decimal(0),
            amount: baseAmount,
            currency: 'usd',
            status: PaymentStatus.PAID,
            paymentMethod: params.method,
            paymentMethodLabel: params.method === PaymentMethod.ACH ? 'Bank (ACH)' : params.method === PaymentMethod.WIRE ? 'Bank transfer' : params.method,
            stripeMethodType: null,
            stripeFundingSourceGroup: null,
            paidAt,
            manualReference: reference,
            manualNote: params.note?.trim() || null,
            recordedById: params.actor.id,
            stripeSessionId: null,
            stripePaymentIntentId: null,
            stripeCustomerId: null,
            // Un cobro manual no debe heredar la aceptación de otro checkout.
            materialAcceptanceText: null,
            materialAcceptedAt: null,
          },
        });
        const receiptSource = `manual:${randomUUID()}`;
        await recordManualReceipt(tx, payment, receiptSource);
        collectionSource ??= receiptSource;
        paymentIds.push(payment.id);
        await tx.eventLog.create({
          data: {
            action: 'CREATE',
            entityType: 'Payment',
            entityId: payment.id,
            userId: params.actor.id,
            message: `${params.type} payment recorded as paid by ${params.method}.`,
            tempLog: {
              create: {
                meta: {
                  source: 'manual',
                  fundsVerified: true,
                  reference,
                  paidAt: paidAt.toISOString(),
                  payerType: payer.payerType,
                },
              },
            },
          },
        });

      }
      const hadOrder = Boolean(contexts[0].estimate.order);
      const collection = await this.applyCollectedPaymentEffects(tx, params.estimateId, paymentIds, before,
        params.type === PaymentType.INSTALLATION_DEPOSIT ? paymentIds[0] : undefined);
      if (collectionSource) await this.notifyPaymentCollection(tx, collection, collectionSource);
      const recorded = await tx.payment.findUniqueOrThrow({
        where: { id: paymentIds[0] },
        include: { order: true },
      });
      // El último ajuste puede crear la orden aunque no sea el pago vinculado.
      if (!hadOrder && !recorded.order && recorded.type === PaymentType.INSTALLMENT && recorded.sequence !== 1) {
        return { ...recorded, order: await tx.order.findUnique({ where: { idEst: params.estimateId } }) };
      }
      return recorded;
    });
  }

  private async successfulCharge(intentId: string): Promise<Stripe.Charge> {
    const intent = await this.stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] });
    const charge = typeof intent.latest_charge === 'string'
      ? await this.stripe.charges.retrieve(intent.latest_charge) : intent.latest_charge;
    if (intent.status !== 'succeeded' || !charge?.paid || !charge.captured) {
      throw new ConflictException('Stripe has not confirmed the captured funds yet.');
    }
    return charge;
  }

  private async applyStripeRefunds(tx: Prisma.TransactionClient, charge: Stripe.Charge, verified?: Stripe.Refund[]) {
    const refunds = verified ?? await listChargeRefunds(this.stripe, charge.id);
    const result = await reconcileChargeRefunds(tx, charge, refunds, this.notifications);
    if (refunds.length && result.paymentIds.length && tx.creditLot) {
      const payment = await tx.payment.findUniqueOrThrow({ where: { id: result.paymentIds[0] }, select: { idEst: true } });
      await unlockReviewedCredit(tx, payment.idEst);
    }
    await reconcileStripeProcessingCost(tx, this.stripe, charge, refunds);
    if (result.newRefundIds.length && result.paymentIds.length) {
      const payment = await tx.payment.findUniqueOrThrow({ where: { id: result.paymentIds[0] }, include: { estimate: { select: { number: true } } } });
      for (const refundId of result.newRefundIds) await this.notifications.createAndSendToRoles(['admin'], {
        message: `Refund for Estimate #${payment.estimate.number} requires review of the remaining balance.`,
        actionUrl: `/estimates/${payment.idEst}/edit#payment-history`, actionLabel: 'Review refund',
        dedupeKey: `refund:${refundId}:review`,
      }, { db: tx });
    }
    return result;
  }

  // Se leen datos actuales de Stripe, no el estado antiguo de un webhook repetido.
  private async synchronizeStripeCharge(chargeId: string) {
    const knownReceipt = await this.prisma.paymentReceipt.findFirst({ where: { stripeChargeId: chargeId }, include: { payment: true } });
    const charge = await this.stripe.charges.retrieve(chargeId);
    const intentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    if (!intentId) return;
    let payment = knownReceipt?.payment ?? await this.prisma.payment.findFirst({ where: { stripePaymentIntentId: intentId } });
    if (!payment) {
      // Un reembolso puede llegar antes que checkout.session.completed.
      const sessions = await this.stripe.checkout.sessions.list({ payment_intent: intentId, limit: 100 });
      if (sessions.data.length) payment = await this.prisma.payment.findFirst({ where: { stripeSessionId: { in: sessions.data.map(s => s.id) } } });
    }
    if (!payment) return; // El cargo no pertenece a este portal.
    const estimateId = payment.idEst;
    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
      const existing = await tx.paymentReceipt.findFirst({ where: { stripeChargeId: chargeId } });
      if (!existing) {
        const current = await tx.payment.findUniqueOrThrow({ where: { id: payment!.id } });
        if (!current.stripeSessionId) throw new Error('Original Stripe checkout is missing; refund reconciliation requires review.');
        const session = await this.stripe.checkout.sessions.retrieve(current.stripeSessionId);
        await this.processPaidCheckoutSession(tx, session);
      } else {
        const latestCharge = await this.stripe.charges.retrieve(chargeId);
        const method = stripePaymentMethod(latestCharge);
        await tx.paymentReceipt.updateMany({ where: { stripeChargeId: chargeId }, data: method });
        await tx.payment.updateMany({ where: { idEst: estimateId, stripePaymentIntentId: intentId }, data: method });
        await this.applyStripeRefunds(tx, latestCharge);
        await reconcileCompanyProfit(tx, estimateId);
      }
      await refreshScheduledInstallation(tx, estimateId);
    }, { timeout: 30000 });
  }

  private async requireEstimateAccess(estimateId: number, actor: AuthUser) {
    const estimate = await this.prisma.estimate.findUnique({ where: { id: estimateId }, select: { id: true, idUser: true, dealerNetworkSnapshot: true } });
    if (!estimate || (actor.role?.name !== 'admin' && billingAccountId(estimate) !== actor.id && !networkSnapshot(estimate)?.nodes.some(node => node.id === actor.id && node.mode === 'INTERNAL'))) {
      throw new NotFoundException('Estimate not found.');
    }
    return estimate;
  }

  readCredit(actor: AuthUser, estimateId?: number) {
    return this.prisma.$transaction(tx => readOrderCredit(tx, actor, estimateId));
  }

  async reviewCreditRefund(actor: AuthUser, estimateId: number, requestId: string, dto?: ResolveCreditRefundDto) {
    const result = await this.prisma.$transaction(tx => reviewCreditRefund(
      tx, this.stripe, actor, estimateId, requestId, this.config.get<string>('JWT_SECRET_KEY'),
      async (charge, refunds) => {
        await this.applyStripeRefunds(tx, charge, refunds);
        await reconcileCompanyProfit(tx, estimateId);
        await refreshScheduledInstallation(tx, estimateId);
      }, dto,
    ), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 });
    return { ...result, summary: await this.readCredit(actor, estimateId) };
  }

  private async verifyCreditSources(actor: AuthUser, estimateId: number, dto: TransferCreditDto) {
    if (actor.role?.name !== 'admin') throw new ForbiddenException();
    const { project } = await this.readCredit(actor, estimateId);
    if (!project || project.version !== dto.version || project.review || Number(project.pending))
      throw new ConflictException('The available credit changed. Refresh and review the balance.');
    const receipts = await this.prisma.paymentReceipt.findMany({
      where: { payment: { idEst: estimateId, type: { in: ['MATERIAL', 'INSTALLMENT'] } }, stripeChargeId: { not: null } },
      select: { stripeChargeId: true },
    });
    for (const chargeId of new Set(receipts.map(row => row.stripeChargeId))) {
      if (chargeId) await this.synchronizeStripeCharge(chargeId);
    }
  }

  async transferCredit(actor: AuthUser, estimateId: number, dto: TransferCreditDto) {
    await this.verifyCreditSources(actor, estimateId, dto);
    await this.prisma.$transaction(async tx => {
      const { recipientId, orderNumber, amount } = await transferOrderCredit(tx, actor, estimateId, dto);
      await this.notifications.createAndSend({
        recipientId,
        actorId: actor.id,
        inAppOnly: true,
        dedupeKey: `account-credit:${dto.version}`,
        message: `+$${amount} · #${orderNumber}\nWe added this credit to your account after a material adjustment. You can use it on future orders.`,
        actionUrl: '/my-balance#account-credit',
        actionLabel: 'View credit history',
      }, tx);
    });
    return this.readCredit(actor, estimateId);
  }

  async refundCredit(actor: AuthUser, estimateId: number, dto: RefundCreditDto) {
    if (dto.fundsReturned || dto.manualReference) await this.verifyCreditSources(actor, estimateId, dto);
    const operation = await this.prisma.$transaction(tx => reserveOrderRefund(tx, actor, estimateId, dto));
    if (operation) await submitCreditRefunds(this.prisma, this.stripe, operation, id => this.synchronizeStripeCharge(id), this.notifications);
    return this.readCredit(actor, estimateId);
  }

  async getPaymentHistory(estimateId: number, actor: AuthUser) {
    const estimate = await this.requireEstimateAccess(estimateId, actor);
    const payments = await this.prisma.payment.findMany({ where: { idEst: estimateId }, orderBy: { id: 'asc' }, include: {
      receipts: { orderBy: { paidAt: 'asc' }, include: { allocations: { include: { refund: true } } } },
    } });
    const admin = actor.role?.name === 'admin';
    const refunds = new Map<string, { id: string; amount: string; status: string; createdAt: Date; reviewedAt: Date | null; note?: string | null; allocations: Array<{ id: number; title: string; amount: string; principal: string; creditAmount: string }> }>();
    const receipts = payments.flatMap(payment => payment.receipts.map(receipt => {
      for (const allocation of receipt.allocations) {
        const r = allocation.refund;
        if (!refunds.has(r.id)) refunds.set(r.id, { id: r.id, amount: r.amount.toFixed(2), status: r.status,
          createdAt: r.stripeCreatedAt, reviewedAt: r.reviewedAt, ...(admin ? { note: r.reviewNote } : {}), allocations: [] });
        refunds.get(r.id)!.allocations.push({ id: allocation.id,
          title: this.paymentNotificationCopy(payment.type, payment.sequence).label,
          amount: allocation.amount.toFixed(2), principal: allocation.baseAmount.toFixed(2), creditAmount: allocation.creditAmount.toFixed(2) });
      }
      return { id: receipt.id, title: this.paymentNotificationCopy(payment.type, payment.sequence).label,
        amount: receipt.amount.toFixed(2), principal: receipt.baseAmount.toFixed(2), fee: receipt.surchargeAmount.toFixed(2),
        method: receipt.paymentMethodLabel ?? receipt.paymentMethod, paidAt: receipt.paidAt,
        refunded: receipt.allocations.filter(a => a.refund.status === 'succeeded').reduce((sum, a) => sum.add(a.amount), new Prisma.Decimal(0)).toFixed(2) };
    }));
    // Recibos anteriores a esta migración siguen visibles mientras se sincroniza Stripe.
    for (const payment of payments.filter(p => !p.receipts.length && p.paidAt && !cents(p.creditApplied))) receipts.push({
      id: -payment.id, title: this.paymentNotificationCopy(payment.type, payment.sequence).label,
      amount: payment.amount.toFixed(2), principal: payment.baseAmount.toFixed(2), fee: payment.surchargeAmount.toFixed(2),
      method: payment.stripeSessionId ? 'Stripe — pending verification' : payment.paymentMethodLabel ?? payment.paymentMethod,
      paidAt: payment.paidAt!, refunded: payment.refundedAmount.toFixed(2),
    });
    const history = [...refunds.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const creditApplied = payments.reduce((sum, p) => sum.add(p.creditApplied ?? 0), new Prisma.Decimal(0));
    return { receipts: receipts.filter(receipt => Number(receipt.amount) > 0 ||
      !payments.some(p => cents(p.creditApplied) && p.receipts.some(r => r.id === receipt.id))),
      ...(creditApplied.gt(0) && (admin || billingAccountId(estimate) === actor.id) && { creditApplied: creditApplied.toFixed(2) }),
      refunds: history.map(refund => ({
      ...refund,
      approvedReduction: refund.allocations.reduce((sum, item) => sum.add(item.creditAmount), new Decimal(0)).toFixed(2),
    })),
      reviewPending: payments.some(p => p.refundReviewPending), canReview: admin };
  }

  async synchronizeEstimatePayments(estimateId: number, actor: AuthUser) {
    if (actor.role?.name !== 'admin') throw new ForbiddenException('Only administrators can reconcile Stripe payments.');
    await this.requireEstimateAccess(estimateId, actor);
    const payments = await this.prisma.payment.findMany({ where: { idEst: estimateId }, include: { receipts: true } });
    const sessions = new Set(payments.filter(p => p.stripeSessionId).map(p => p.stripeSessionId!));
    for (const sessionId of sessions) {
      const session = await this.stripe.checkout.sessions.retrieve(sessionId);
      if (this.isCompletedCheckout(session)) await this.prisma.$transaction(tx => this.processPaidCheckoutSession(tx, session), { timeout: 30000 });
    }
    const charges = new Set(payments.flatMap(p => p.receipts.map(r => r.stripeChargeId).filter((id): id is string => Boolean(id))));
    for (const chargeId of charges) await this.synchronizeStripeCharge(chargeId);
    return this.getPaymentHistory(estimateId, actor);
  }

  async reviewRefund(estimateId: number, refundId: string, dto: ReviewRefundDto, actor: AuthUser) {
    if (actor.role?.name !== 'admin') throw new ForbiddenException('Only administrators can review refunds.');
    await this.requireEstimateAccess(estimateId, actor);
    const note = dto.note?.trim();
    if (!note || note.length < 3 || note.length > 1000) throw new BadRequestException('Explain the refund decision.');
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
      const refund = await tx.paymentRefund.findUnique({ where: { id: refundId }, include: {
        allocations: { include: { receipt: { include: { payment: true } } } },
      } });
      if (!refund || !refund.allocations.length || refund.allocations.some(a => a.receipt.payment.idEst !== estimateId)) {
        throw new NotFoundException('Refund not found.');
      }
      if (!['pending', 'requires_action', 'succeeded'].includes(refund.status)) throw new ConflictException('This refund failed or was canceled.');
      if (!dto.allocations?.length || dto.allocations.length !== refund.allocations.length || new Set(dto.allocations.map(a => a.id)).size !== dto.allocations.length) {
        throw new BadRequestException('Review every refund allocation once.');
      }
      for (const input of dto.allocations) {
        const allocation = refund.allocations.find(a => a.id === input.id);
        if (!allocation || !Number.isFinite(input.creditAmount) || input.creditAmount < 0 || new Prisma.Decimal(input.creditAmount).decimalPlaces() > 2 ||
            new Prisma.Decimal(input.creditAmount).gt(allocation.baseAmount)) throw new BadRequestException('The approved reduction must be between zero and the refunded principal.');
      }
      if (refund.reviewedAt) {
        if (refund.reviewNote === note && dto.allocations.every(input => refund.allocations.find(a => a.id === input.id)!.creditAmount.eq(input.creditAmount))) return { reviewed: true };
        throw new ConflictException('This refund has already been reviewed. Its audit record cannot be overwritten.');
      }
      if (await tx.payment.count({ where: { idEst: estimateId, status: PaymentStatus.PENDING, stripeSessionId: { not: null } } })) {
        throw new ConflictException('Finish or cancel the active checkout before reviewing the refund.');
      }
      const before = await readInstallmentNoticeEligibility(tx, estimateId);
      for (const input of dto.allocations) await tx.paymentRefundAllocation.update({ where: { id: input.id }, data: { creditAmount: input.creditAmount } });
      await tx.paymentRefund.update({ where: { id: refund.id }, data: { reviewedAt: new Date(), reviewedById: actor.id, reviewNote: note } });
      for (const paymentId of new Set(refund.allocations.map(a => a.receipt.paymentId))) await refreshPaymentAccounting(tx, paymentId);
      await unlockReviewedCredit(tx, estimateId);
      await reconcileCompanyProfit(tx, estimateId);
      await refreshScheduledInstallation(tx, estimateId);
      const estimate = await tx.estimate.findUnique({ where: { id: estimateId }, include: { order: true, status: true } });
      const schedule = await getPaymentSchedule(tx, estimateId);
      if (estimate && !estimate.order && estimate.status.name === 'Active' && schedule &&
        schedule.rows.some(row => row.sequence === schedule.initialSequence && row.status === 'PAID')) {
        // Si el reembolso llegó antes de crear la orden, la decisión comercial deja
        // la creación en manos del admin, incluso cuando la cuota queda cubierta.
        const pending = await tx.estimateStatus.upsert({ where: { name: PENDING_ORDER_REVIEW }, update: {}, create: { name: PENDING_ORDER_REVIEW } });
        await tx.estimate.update({ where: { id: estimateId }, data: { statusId: pending.id } });
      }
      await tx.eventLog.create({ data: { action: 'UPDATE', entityType: 'Payment', entityId: refund.allocations[0].receipt.paymentId,
        userId: actor.id, message: `Refund ${refund.id} reviewed. Approved additional principal reduction: $${dto.allocations.reduce((sum, a) => sum.add(a.creditAmount), new Prisma.Decimal(0)).toFixed(2)}. ${note}` } });
      // Reopening a previously collected balance is not a new installment.
      const excludeKeys = refund.allocations.map(({ receipt: { payment } }) => `${payment.type.toLowerCase()}:${payment.sequence}`);
      await sendNewInstallmentNotices(tx, this.notifications, before, await readInstallmentNoticeEligibility(tx, estimateId), { excludeKeys });
      return { reviewed: true };
    });
  }

  async handleStripeWebhook(rawBody: Buffer, signature: string | undefined) {
    const secret = this.config.get<string>('STRIPE_WEBHOOK_SECRET');
    if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is not set in .env');
    if (!signature) throw new BadRequestException('Missing Stripe signature');

    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(rawBody, signature, secret);
    } catch {
      throw new BadRequestException('Invalid Stripe signature');
    }

    if (this.materialsSales && await this.materialsSales.handleVerifiedStripeEvent(event)) {
      return { received: true };
    }

    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object as Stripe.Checkout.Session;
      await this.prisma.$transaction((tx) =>
        this.processPaidCheckoutSession(tx, session), { timeout: 30000 },
      );
    } else if (event.type === 'checkout.session.async_payment_failed') {
      const eventSession = event.data.object as Stripe.Checkout.Session;
      const session = await this.stripe.checkout.sessions.retrieve(eventSession.id);
      if (this.isCompletedCheckout(session)) {
        await this.prisma.$transaction(tx => this.processPaidCheckoutSession(tx, session), { timeout: 30000 });
      } else {
        await this.closeUnpaidCheckoutSession(session.id, PaymentStatus.FAILED);
      }
    } else if (['refund.created', 'refund.updated', 'refund.failed', 'charge.refunded', 'charge.updated'].includes(event.type)) {
      const object = event.data.object as Stripe.Refund | Stripe.Charge;
      const chargeId = object.object === 'charge' ? object.id : typeof object.charge === 'string' ? object.charge : object.charge?.id;
      if (chargeId) await this.synchronizeStripeCharge(chargeId);
    }
    return { received: true };
  }
}
