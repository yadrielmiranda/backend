import { CallHandler, ExecutionContext, Injectable, NestInterceptor, SetMetadata } from '@nestjs/common';
import { map } from 'rxjs/operators';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { networkSnapshot, networkPresentation, networkMaterialProfit } from '@/dealer-network/dealer-network';
import { materialPricingColumns } from '@/dealer-network/material-pricing';
import { presentInstallationPricing } from '@/installation/installation-pricing.interceptor';
import { installationDisplayAmounts, installationSummaryAmounts } from '@/installation/installation-display-amounts';
import { buildInstallationDepositSummary } from '@/installation/installation-deposit-summary';
import { addOrderDeliveryAmounts } from '@/deliveries/order-delivery-amounts';
import { orderMaterialAmounts } from '@/orders/order-material-amounts';
import { networkAccessBlocked, networkSalesBlocked, hasExistingBusiness } from '@/dealer-network/network-access';
import { dealerParticipantProfits } from './network-profit-breakdown';
import { dealerCompanyMaterialProfit } from './material-profit-presentation';
import { dealerReportViewer } from '@/estimates/reporting/dealer-report-viewer';
import { buildPrivateReportAmounts } from '@/estimates/reporting/estimate-report-amounts';
import { buildEditorAmounts } from '@/estimates/reporting/estimate-editor-amounts';
import { addEstimateDisplayAmounts, type ListBilling } from '@/estimates/reporting/estimate-display-amounts';
import { dealerServiceProfits } from '@/estimates/reporting/dealer-service-profits';

// The discount response forwards an already filtered network through the global interceptor.
// This server-only marker preserves its rows for the same viewer on that second pass.
const participantProfitViewer = Symbol('participantProfitViewer');
const companyProfitViewer = Symbol('companyProfitViewer');
const materialPricingViewer = Symbol('materialPricingViewer');
const editorViewer = Symbol('editorViewer');
const privateProfitDetail = Symbol('privateProfitDetail');
export const PrivateProfitDetail = (mode: true | 'estimateOwner' = true) => SetMetadata(privateProfitDetail, mode);

const credentials = new Set([
  'password', 'passwordHash', 'refreshTokenHash', 'passwordResetTokens',
  'sessions', 'passwordUpdatedAt',
  'encryptedDetails', 'encryptedDestination', 'referralReward',
]);
// Referral formulas belong exclusively to the admin, including on nested account responses.
const referralAdministration = new Set([
  'referralProfile', 'referralTerms', 'roleDefaults', 'referralRoleDefaults',
]);
const paymentPlanAdministration = new Set([
  'materialOnlyUpfront', 'materialOnlyUpfrontApplied',
]);
const orderBillingFields = new Set(['amount', 'price', 'saleSubtotal', 'payment', 'paymentId', 'materialReleasePaymentStatus', 'paymentAnchor']);
const installationAdministration = new Set([
  'earningsReview',
  'networkProfitBreakdown',
  'installationProcessingSummary', 'installationProcessing',
  'installationShare', 'installationSharePending',
  'providerCostSnapshot', 'profileRateAdjustmentsSnapshot', 'rateAdjustmentSnapshot',
  'profileIncrease', 'companyGrossMargin',
]);
const companyFinancials = new Set([
  'referralCosts',
  'materialProfits',
  'materialProcessingCost', 'materialProcessingCostPending',
  'processingCostSnapshot', 'processingCosts', 'processingCostSummary', 'processingComponents',
  'processingCost', 'processingCostStatus', 'netRealProfit',
  'materialFee', 'materialSurcharge', 'balanceTransactionId', 'allocationSnapshot', 'capturedAmount',
  'dealerNetworkSnapshot', 'networkPricing', 'networkBillingPriceT', 'networkRootPriceT', 'networkSubdealerPriceT', 'networkMarkup', 'networkTaxRate', 'subdealerEarnings',
  'rate', 'rateT', 'rateReal', 'netProfit', 'netProfitReal', 'markup',
  'markupOverride', 'ownerMarkupSnapshot', 'poNumber', 'pendingFactoryPo',
  'costoA', 'costoB', 'costoC', 'costPerInch',
  'installationPriceProfileId', 'installationPriceProfile',
]);
const dealerFinancials = new Set(['netProfitD', 'dealerMarkup', 'dealerMarkupDecimal', 'dealerEarnings', 'dealerEarningsPlanSnapshot', 'dealerEarningsPlanId', 'dealerEarningsPlan', 'dealerEarningsType', 'dealerEarningsPercent']);
const userFields = new Set([
  'id', 'username', 'firstName', 'lastName', 'email', 'contactEmail', 'phone', 'street', 'addressLine2',
  'parentDealerId', 'parentDealer', 'dealerLevel',
  'networkSuspended', 'networkAccessBlocked', 'networkSalesBlocked',
  'city', 'state', 'postalCode', 'role', 'idRole', 'dealerMode',
  'isActive', 'deletedAt', 'isTaxExempt', 'noInstallationDeposit',
  'createdAt', 'updatedAt',
  'markupOverride', 'paymentPlanId', 'paymentPlan',
  'dealerEarningsPlanId', 'dealerEarningsPlan',
  'installationPriceProfileId', 'installationPriceProfile',
]);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

// Se aplica al límite HTTP, nunca a los objetos usados para calcular o guardar importes.
export function presentApiResponse(value: unknown, user?: AuthUser, privateDetail = false): any {
  const staff = user?.role?.name === 'admin' || user?.role?.name === 'operator';
  const dealer = user?.role?.name === 'dealer';
  const technician = user?.role?.name === 'technician';
  let orderBillingNetwork: ReturnType<typeof networkSnapshot> = null;
  // Kept outside the response. Only the matching top-level row can use its billing terms.
  const listBilling: ListBilling[] = [];
  // Se resuelve antes del filtrado para no perder los datos internos de la cadena.
  const prepareNetwork = (input: any, listIndex?: number): any => {
    if (Array.isArray(input)) return input.map((child, i) => prepareNetwork(child, input === value ? i : undefined));
    if (!record(input)) return input;
    let source: any = { ...input };
    if ('idUser' in source) delete source.reportAmounts;
    const priorViewer = source.dealerNetwork?.[participantProfitViewer];
    if (source.dealerNetwork?.participantProfits && (!dealer || !priorViewer || priorViewer.id !== user?.id || priorViewer.parentDealerId !== user?.parentDealerId)) {
      const { participantProfits: _discarded, ...network } = source.dealerNetwork;
      source.dealerNetwork = network;
    }
    if (source.idUser != null && source.user && Array.isArray(source.payments)) {
      source.networkPaymentBlocked = networkSalesBlocked(source.user) && !hasExistingBusiness(source);
    }
    const estimate: any = source.dealerNetworkSnapshot ? source : source.estimate?.dealerNetworkSnapshot ? source.estimate : null;
    const snapshot = estimate ? networkSnapshot(estimate) : null;
    let canSeeOrderBilling = staff || ((dealer || user?.role?.name === 'client') && user.id === source.userId);
    if (snapshot) {
      const canPay = snapshot.payerType === 'ACCOUNT_OWNER' && user?.id === snapshot.billingAccountId;
      const internalMember = snapshot.nodes.some(node => node.id === user?.id && node.mode === 'INTERNAL');
      if (source.dealerNetworkSnapshot || source.estimate?.dealerNetworkSnapshot) {
        const participantProfits = dealer ? dealerParticipantProfits(source.networkProfitBreakdown, snapshot, user.id, user.parentDealerId) : undefined;
        source.dealerNetwork = { ...networkPresentation(estimate), canPay,
          ...(participantProfits ? { participantProfits } : {}),
          canAssist: staff || snapshot.nodes.some(node => node.id === user?.id),
          viewerIsOwner: user?.id === estimate.idUser,
          materialProfit: networkMaterialProfit(estimate, user?.id, (source.manualDiscountSummary ?? estimate.manualDiscountSummary)?.material?.netDiscount ?? 0),
          canRecordManualPayment: user?.role?.name === 'admin' || internalMember };
      }
      if (source.user?.id === estimate.idUser) source.user = { ...source.user, dealerLevel: snapshot.nodes.at(-1)!.level };
      if (!staff) {
        if (user?.id === snapshot.nodes[1].id && snapshot.subdealerPlan) source.dealerEarnings = source.subdealerEarnings ?? null;
        else if (user?.id !== snapshot.nodes[0].id) source.dealerEarnings = null;
      }
      const canSeeBilling = staff || canPay || internalMember;
      canSeeOrderBilling = canSeeBilling;
      if (input === value && canSeeBilling && 'idEst' in source) orderBillingNetwork = snapshot;
      if (listIndex != null && (staff || dealer) && canSeeBilling && snapshot.payerType === 'ACCOUNT_OWNER') {
        const order = 'idEst' in source ? source : estimate.order;
        listBilling[listIndex] = { snapshot, subtotal: order?.saleSubtotal ?? estimate.networkBillingPriceT };
      }
      if (!canSeeBilling) {
        source.paymentSchedule = null;
        delete source.legacyPaymentSummary;
        source.paymentPlanSnapshot = null;
        source.manualDiscount = null;
        source.manualDiscountSummary = null;
        source.payments = Array.isArray(source.payments) ? source.payments.map((payment: any) => ({
          id: payment.id, status: payment.status, type: payment.type, sequence: payment.sequence,
          paidAt: payment.paidAt, stripeSessionId: payment.stripeSessionId,
          refundReviewPending: payment.refundReviewPending,
        })) : source.payments;
        if (record(source.order)) {
          // The estimate links to the order. Its purchase price and first payment belong to the billing account.
          source.order = Object.fromEntries(Object.entries(source.order).filter(([key]) => !orderBillingFields.has(key)));
        }
        if (source.estimate) {
          source.amount = estimate.totalPayable;
          source.price = estimate.priceT;
          source.saleSubtotal = estimate.priceT;
          source.payment = undefined;
        }
      }
    }
    if (!canSeeOrderBilling && 'idEst' in source) {
      delete source.materialReleasePaymentStatus;
      // Keep the list marker used by addEstimateDisplayAmounts, but not the billing link.
      if ('paymentAnchor' in source) source.paymentAnchor = null;
    }
    if ('username' in source && source.role?.name === 'dealer') {
      source.networkAccessBlocked = networkAccessBlocked(source);
      source.networkSalesBlocked = networkSalesBlocked(source);
      source.dealerLevel = source.dealerLevel ?? (source.parentDealerId == null ? 'DEALER'
        : source.parentDealer?.parentDealerId == null ? 'SUBDEALER' : 'DISTRIBUTOR');
    }
    return Object.fromEntries(Object.entries(source).map(([key, child]) => [key, prepareNetwork(child)]));
  };
  const prepared = prepareNetwork(value);
  const source = staff ? prepared : presentInstallationPricing(prepared, user);
  const visit = (input: unknown, field?: string): any => {
    if (Array.isArray(input)) return input.map(item => visit(item, field));
    // Conserva Decimal, Date, Buffer y respuestas de archivos sin transformarlos.
    if (!record(input)) return input;
    const isUser = 'username' in input && ('idRole' in input || 'password' in input);
    const output = Object.fromEntries(Object.entries(input)
      .filter(([key]) => !credentials.has(key) && (!isUser || userFields.has(key)) &&
        // Account movements are scoped by the credit endpoints. Never expose
        // internal tender counters via embedded payment records or public views.
        key !== 'creditReserved' && key !== 'creditTransferred' &&
        !(key === 'creditApplied' && 'baseAmount' in input) &&
        (key !== 'contactEmail' || staff) &&
        (user?.role?.name === 'admin' || !referralAdministration.has(key)) &&
        (user?.role?.name === 'admin' || !paymentPlanAdministration.has(key)) &&
        (staff || field !== 'doorDesignSnapshot' || key !== 'unitPrice') &&
        (staff || key !== 'installationPaymentReadiness') &&
        (staff || dealer || key !== 'internalNote') &&
        (key !== 'participantProfits' || (dealer && field === 'dealerNetwork')) &&
        key !== 'listAmounts' && key !== 'editorRevision' && key !== 'editorAmounts' &&
        key !== 'orderMaterialAmounts' && key !== 'depositSummary' && key !== 'installationAmounts' &&
        !(field === 'installationSummary' && key === 'amounts') &&
        key !== 'dealerCompanyMaterialProfit' && key !== 'materialPricing' &&
        key !== 'noteAttachments' && // Private file metadata is served only by the estimate-scoped attachment routes.
        (user?.role?.name === 'admin' || !installationAdministration.has(key)) &&
        (user?.role?.name === 'admin' || (key !== 'coverageSnapshot' && key !== 'estimatedMinutes' && key !== 'timeSnapshot')) &&
        (staff || (technician && key === 'poNumber') || !companyFinancials.has(key)) &&
        (staff || dealer || !dealerFinancials.has(key)))
      .map(([key, child]) => [key, visit(child, key)]));
    if (field === 'dealerNetwork' && output.participantProfits) {
      Object.defineProperty(output, participantProfitViewer, { value: { id: user?.id, parentDealerId: user?.parentDealerId } });
    }
    return output;
  };
  const output = visit(source);
  // The same job is returned by detail reads and by actions. Build summaries
  // from the visible payments and discounts only, never from nested snapshots.
  if (record(value) && Number.isInteger(user?.id) && (staff || dealer || user.role?.name === 'client') &&
      'estimateId' in value && output.estimate && Array.isArray(output.quotes) && Array.isArray(output.payments)) {
    output.installationAmounts = installationDisplayAmounts(output);
    if ('canCancelPaidInstallation' in value) {
      Object.assign(output, buildInstallationDepositSummary(output, user));
    }
  }
  if (privateDetail && record(value) && Number.isInteger(user?.id) && (user.role.name === 'admin' || dealer)) {
    if ('idUser' in value) {
      const columns = materialPricingColumns(value, user);
      if (columns) {
        Object.defineProperty(columns, materialPricingViewer, { value: { id: user.id, role: user.role.name, parentDealerId: user.parentDealerId } });
        output.materialPricing = columns;
      }
    } else if (Array.isArray(value.materialPricing)) {
      // The discount controller already projected these columns for this viewer.
      const viewer = value.materialPricing[materialPricingViewer];
      if (viewer?.id === user.id && viewer.role === user.role.name && viewer.parentDealerId === user.parentDealerId) {
        output.materialPricing = value.materialPricing;
      }
    }
  }
  if (privateDetail && dealer && Number.isInteger(user.id) && user.parentDealerId === null && record(value)) {
    const raw = record(value.estimate) && 'idEst' in value
      ? { ...value.estimate, order: value, materialProfits: value.materialProfits,
          referralCosts: value.referralCosts, networkProfitBreakdown: value.networkProfitBreakdown }
      : 'idUser' in value ? value : null;
    if (raw) {
      const share = dealerCompanyMaterialProfit(raw as Parameters<typeof dealerCompanyMaterialProfit>[0], user.id, user.parentDealerId);
      if (share) {
        Object.defineProperty(share, companyProfitViewer, { value: user.id });
        output.dealerCompanyMaterialProfit = share;
      }
    } else if (value.dealerCompanyMaterialProfit && (value.dealerCompanyMaterialProfit as any)[companyProfitViewer] === user.id) {
      // A private discount refresh forwards the detail that was just projected for this dealer.
      output.dealerCompanyMaterialProfit = value.dealerCompanyMaterialProfit;
    }
  }
  // Derive display amounts only from the current viewer's projection. The
  // discount endpoint forwards that projection through this interceptor again.
  if (privateDetail && record(value) && Number.isInteger(user?.id) &&
      ['admin', 'operator', 'dealer', 'client'].includes(user.role?.name)) {
    if ('idUser' in value && 'priceT' in value && Array.isArray(value.pieces)) {
      output.reportAmounts = buildPrivateReportAmounts(output, user);
      const revision = user.role.name === 'admin' || user.role.name === 'dealer' || user.id === value.idUser
        ? value.editorRevision : undefined;
      output.editorAmounts = buildEditorAmounts(output, user, record(revision) ? revision : undefined);
      Object.defineProperty(output.editorAmounts, editorViewer, {
        value: { id: user.id, role: user.role.name, parentDealerId: user.parentDealerId },
      });
    } else if (record(value.editorAmounts)) {
      const viewer = (value.editorAmounts as { [editorViewer]?: { id: number; role: string; parentDealerId?: number | null } })[editorViewer];
      if (viewer?.id === user.id && viewer.role === user.role.name && viewer.parentDealerId === user.parentDealerId) {
        output.editorAmounts = value.editorAmounts;
      }
    } else if ('idEst' in value && output.estimate) {
      if (output.saleSubtotal != null) {
        const pieces = record(value.estimate) && Array.isArray(value.estimate.pieces) ? value.estimate.pieces : undefined;
        output.orderMaterialAmounts = orderMaterialAmounts(output, orderBillingNetwork, pieces);
      }
      // The order query includes per-level prices solely to identify promotions.
      if (Array.isArray(output.estimate.pieces)) {
        for (const piece of output.estimate.pieces) delete piece.networkPricing;
      }
      addOrderDeliveryAmounts(output);
      const summary = output.estimate.installationSummary;
      if (summary) summary.amounts = installationSummaryAmounts(summary, output.estimate.manualDiscountSummary);
      if (user.role.name !== 'client') {
        output.serviceEarnings = dealerServiceProfits({
          ...output.estimate,
          dealerModeSnapshot: output.estimate.dealerModeSnapshot ?? output.dealerModeSnapshot,
          dealerEarnings: output.dealerEarnings,
          subdealerEarnings: output.subdealerEarnings,
        });
      }
    }
  }
  addEstimateDisplayAmounts(output, user, listBilling);
  return output;
}

@Injectable()
export class ResponsePrivacyInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType() !== 'http') return next.handle();
    const { user } = context.switchToHttp().getRequest<{ user?: AuthUser }>();
    const detailMode = Reflect.getMetadata(privateProfitDetail, context.getHandler());
    return next.handle().pipe(map((value) => {
      const viewer = detailMode === 'estimateOwner' ? dealerReportViewer(value, user) : user;
      return presentApiResponse(value, viewer, detailMode === true || detailMode === 'estimateOwner');
    }));
  }
}
