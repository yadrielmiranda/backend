import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { buildPaymentSchedule, scheduleInclude } from '@/payment-plans/payment-schedule';
import { reconcileCompanyProfit } from '@/company-profits/company-profit-ledger';
import { activeCreditRefundStatuses as active, creditAccountId, creditMoney } from './account-credit';
import { cents } from './payment-accounting';
import { recordManualCreditRefund } from './credit-refunds';
import type { RefundCreditDto, TransferCreditDto } from './dto/order-credit.dto';

const estimateLabel = { number: true, order: { select: { number: true } } };
const projectInclude = {
  ...scheduleInclude,
  materialRevisions: { where: { OR: [{ activeSlot: 1 }, { status: 'APPLIED' }] },
    select: { id: true, activeSlot: true, status: true, originalSummary: true, revisedSummary: true },
    orderBy: { id: 'asc' } },
  payments: { orderBy: { id: 'asc' }, include: {
    receipts: { orderBy: { id: 'desc' }, include: {
      allocations: { include: { refund: { select: { status: true } } } },
      creditLots: { orderBy: { id: 'asc' } },
    } },
    creditUses: { where: { status: 'APPLIED' }, include: { restorations: true, lot: true }, orderBy: { id: 'asc' } },
  } },
  creditRefundRequests: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] },
} satisfies Prisma.EstimateInclude;
type Project = Prisma.EstimateGetPayload<{ include: typeof projectInclude }>;
type Receipt = Project['payments'][number]['receipts'][number];
const money = (value: number) => creditMoney(value).toFixed(2);
const changed = () => new ConflictException('The available credit changed. Refresh and review the balance.');

export async function accountHistory(tx: Prisma.TransactionClient, accountId: number) {
  const lots = await tx.creditLot.findMany({
    where: { accountId }, orderBy: { createdAt: 'desc' },
    include: {
      estimate: { select: estimateLabel },
      uses: { include: { estimate: { select: estimateLabel }, restorations: true } },
      refunds: true,
    },
  });
  let available = 0, reserved = 0;
  const entries: Array<{
    id: string; kind: string; amount: string; estimateNumber: string; orderNumber: string | null; createdAt: Date;
  }> = [];
  function add(kind: string, row: { id: string; amount: Prisma.Decimal; createdAt: Date },
    estimate: { number: string; order: { number: string } | null }) {
    entries.push({ id: row.id, kind, amount: row.amount.toFixed(2), estimateNumber: estimate.number,
      orderNumber: estimate.order?.number ?? null, createdAt: row.createdAt });
  }
  for (const lot of lots) {
    if (!lot.frozen) available += cents(lot.available);
    add('TRANSFER', lot, lot.estimate);
    if (lot.frozen) add('REVIEW', { ...lot, id: 'hold-' + lot.id, amount: lot.available, createdAt: lot.updatedAt }, lot.estimate);
    for (const use of lot.uses) {
      if (use.status === 'RESERVED') reserved += cents(use.amount);
      add(use.status, use, use.estimate);
      for (const reversal of use.restorations) add('TRANSFER', reversal, use.estimate);
    }
    for (const refund of lot.refunds) {
      if (active.includes(refund.status)) reserved += cents(refund.amount);
      const kind = refund.status === 'SUCCEEDED' ? 'REFUND' : refund.status === 'FAILED' ? 'REFUND_FAILED'
        : refund.status === 'RELEASED' ? 'REFUND_RELEASED' : refund.status === 'REVIEW' ? 'REVIEW' : 'REFUND_PENDING';
      add(kind, refund, lot.estimate);
    }
  }
  entries.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return { available: money(available), reserved: money(reserved), entries };
}

// Principal of the material portion only. Old unsplit receipts are safe only
// when the entire project was material. Never refund a surcharge or a deposit.
function materialCapacity(receipt: Receipt, materialOnly: boolean) {
  const saved = receipt.processingCostSnapshot as {
    version?: number; allocationPending?: boolean; total?: string;
    components?: { material?: string }; materialSurcharge?: string;
  } | null;
  const base = cents(receipt.baseAmount);
  let material = materialOnly ? base : 0;
  if (saved?.version === 1 && !saved.allocationPending && saved.components?.material != null &&
      saved.materialSurcharge != null && cents(saved.total) === cents(receipt.amount)) {
    material = Math.min(base, cents(saved.components.material) - cents(saved.materialSurcharge));
  }
  for (const allocation of receipt.allocations) {
    if (!['failed', 'canceled'].includes(allocation.refund.status)) material -= cents(allocation.baseAmount);
  }
  return Math.max(0, material);
}

function reduction(project: Project) {
  return project.materialRevisions.reduce((sum, row) => {
    if (row.status !== 'APPLIED') return sum;
    const before = row.originalSummary as { material?: string } | null;
    const after = row.revisedSummary as { material?: string } | null;
    if (before?.material == null || after?.material == null) return sum;
    return sum + Math.max(0, cents(before.material) - cents(after.material));
  }, 0);
}

export function projectDecision(project: Project) {
  const schedule = buildPaymentSchedule(project);
  const requests = project.creditRefundRequests;
  const pending = requests.reduce((sum, r) => sum + (active.includes(r.status) ? cents(r.amount) : 0), 0);
  const payments = project.payments.filter(p => p.type === 'MATERIAL' || p.type === 'INSTALLMENT');
  const transferred = payments.reduce((sum, p) => sum + cents(p.creditTransferred), 0);
  const restored = payments.flatMap(p => p.creditUses.flatMap(u => u.restorations))
    .reduce((sum, r) => sum + cents(r.amount), 0);
  const settled = requests.reduce((sum, r) => sum + (r.status === 'SUCCEEDED' ? cents(r.amount) : 0), 0);
  const ceiling = Math.max(0, reduction(project) - transferred - restored - settled);
  const excess = Math.min(cents(schedule?.creditBalance), ceiling);
  if (!project.order || (!excess && !transferred && !restored && !requests.length)) return null;
  const account = creditAccountId(project);
  const materialOnly = !project.installationJob && !project.customerCharges.length;
  const accountPaid = account && payments.every(p => !p.receipts.length || p.payerType === 'ACCOUNT_OWNER');
  const accountId = accountPaid ? account : null;
  let review = !schedule || schedule.estimateCanceled || schedule.materialRevisionPending ||
    schedule.refundReviewPending || schedule.provisional || ['Canceled', 'Cancelled'].includes(project.order.status.name) ||
    schedule.rows.some(row => row.status === 'REVIEW' || cents(row.balance) > 0) ||
    requests.some(r => r.status === 'REVIEW') ||
    project.payments.some(p => (p.status === 'PENDING' && p.stripeSessionId) || p.refundReviewPending);
  const sources: Array<{receiptId: number; lotId: string | null; available: string; method: string;
    manual: boolean; paidAt: Date; paymentId: number; paidAmount: string; installment: number | null }> = [];
  const restores = payments.flatMap(payment => payment.creditUses.flatMap(use => {
    const amount = cents(use.amount) - use.restorations.reduce((sum, r) => sum + cents(r.amount), 0);
    return use.lot.accountId === accountId && !use.lot.frozen && amount > 0
      ? [{ useId: use.id, paymentId: payment.id, lotId: use.lotId, amount }] : [];
  }));
  for (const payment of payments) {
    if (schedule?.rows.some(row => row.sequence === payment.sequence && row.kind === 'CITY_FEE') && payment.type === 'INSTALLMENT') continue;
    for (const receipt of payment.receipts) {
      const manual = receipt.sourceKey.startsWith('manual:') && !receipt.stripeChargeId &&
        !receipt.stripePaymentIntentId && !receipt.stripeSessionId;
      if (receipt.currency.toLowerCase() !== 'usd' || (!manual && (!receipt.stripeChargeId || !receipt.stripePaymentIntentId))) continue;
      const source = { paymentId: payment.id, receiptId: receipt.id, method: receipt.paymentMethodLabel ?? receipt.paymentMethod,
        manual, paidAt: receipt.paidAt, paidAmount: receipt.amount.toFixed(2),
        installment: payment.type === 'INSTALLMENT' ? payment.sequence : null };
      let capacity = materialCapacity(receipt, materialOnly);
      if (receipt.allocations.some(a => ['pending', 'requires_action'].includes(a.refund.status))) review = true;
      for (const lot of receipt.creditLots) {
        capacity -= cents(lot.amount) - cents(lot.returned);
        if (lot.frozen || lot.accountId !== accountId) review = true;
        if (lot.available.gt(0)) sources.push({ ...source, lotId: lot.id, available: lot.available.toFixed(2) });
      }
      if (capacity < 0 && receipt.creditLots.length) review = true;
      if (excess && capacity > 0) sources.push({ ...source, lotId: null, available: money(Math.min(capacity, excess)) });
    }
  }
  sources.sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime() || b.receiptId - a.receiptId);
  const available = sources.filter(s => !s.lotId).reduce((sum, s) => sum + cents(s.available), 0)
    + restores.reduce((sum, use) => sum + use.amount, 0);
  const canTransfer = Boolean(accountId && excess && excess <= available && !review && !pending);
  const version = createHash('sha256').update(JSON.stringify({
    id: project.id, accountId, excess, transferred, restored, pending, review, sources, restores,
    requests: requests.map(r => [r.id, r.status]), revisions: project.materialRevisions.map(r => [r.id, r.status]),
  })).digest('hex');
  const results = requests.filter(r => r.operationId === requests[0]?.operationId)
    .map(r => ({ receiptId: r.receiptId, amount: r.amount.toFixed(2), status: r.status }));
  const reviews = requests.filter(r => r.status === 'REVIEW' && !r.manualReference)
    .map(r => ({ id: r.id, receiptId: r.receiptId, amount: r.amount.toFixed(2), createdAt: r.createdAt, fromCredit: !!r.lotId }));
  return { accountId, restores, sources, version, review, canTransfer, excess, transferred: transferred + restored, pending, results, reviews };
}

export async function loadProject(tx: Prisma.TransactionClient, estimateId: number) {
  const estimate = await tx.estimate.findUnique({ where: { id: estimateId }, include: projectInclude });
  if (!estimate) throw new NotFoundException('Estimate not found.');
  return estimate;
}

export async function readOrderCredit(tx: Prisma.TransactionClient, actor: AuthUser, estimateId?: number) {
  const empty = { account: null, project: null };
  if (estimateId == null) return ['client', 'dealer'].includes(actor.role?.name)
    ? { account: await accountHistory(tx, actor.id), project: null } : empty;
  if (actor.role?.name !== 'admin') {
    if (!['client', 'dealer'].includes(actor.role?.name)) return empty;
    const estimate = await tx.estimate.findUnique({ where: { id: estimateId }, select: {
      id: true, idUser: true, dealerNetworkSnapshot: true, dealerModeSnapshot: true, user: scheduleInclude.user,
    } });
    return estimate && creditAccountId(estimate) === actor.id
      ? { account: await accountHistory(tx, actor.id), project: null } : empty;
  }
  const decision = projectDecision(await loadProject(tx, estimateId));
  if (!decision) return empty;
  const { accountId, restores, sources, pending, excess, transferred, ...data } = decision;
  const payer = accountId ? await tx.user.findUnique({ where: { id: accountId }, select: { username: true } }) : null;
  return { account: accountId ? await accountHistory(tx, accountId) : null,
    project: { ...data, billingAccountName: payer?.username ?? null, pending: money(pending), excess: money(excess),
      transferred: money(transferred), sources: sources.map(({ paymentId, ...item }) => item) } };
}

async function lockDecision(tx: Prisma.TransactionClient, actor: AuthUser, estimateId: number, dto: TransferCreditDto) {
  if (actor.role?.name !== 'admin') throw new ForbiddenException();
  if (!dto.reason?.trim() || dto.reason.length > 500) throw new BadRequestException('Explain the credit decision.');
  await tx.$queryRaw`SELECT id FROM Estimate WHERE id = ${estimateId} FOR UPDATE`;
  const project = await loadProject(tx, estimateId);
  const decision = projectDecision(project);
  if (!project.order || !decision || decision.review || decision.pending || decision.version !== dto.version) throw changed();
  return { ...decision, orderNumber: project.order.number };
}

// After external refunds are reviewed (or an unsuccessful refund is
// reversed), release only lots which are still backed by collected principal.
export async function unlockReviewedCredit(tx: Prisma.TransactionClient, estimateId: number) {
  if (!tx.creditLot || !await tx.creditLot.findFirst({ where: { estimateId, frozen: true }, select: { id: true } })) return;
  const project = await loadProject(tx, estimateId);
  const schedule = buildPaymentSchedule(project);
  if (!schedule || schedule.refundReviewPending || schedule.estimateCanceled || schedule.materialRevisionPending ||
      schedule.provisional || cents(schedule.balance) || project.creditRefundRequests.some(r => active.includes(r.status))) return;
  const materialOnly = !project.installationJob && !project.customerCharges.length;
  const lotsToUnlock = await tx.creditLot.findMany({ where: { estimateId, frozen: true }, include: {
    uses: { where: { status: { in: ['APPLIED', 'RESERVED'] } }, include: { restorations: true } },
  } });
  for (const lot of lotsToUnlock) {
    const committed = lot.uses.reduce((sum, use) => sum + cents(use.amount) -
      use.restorations.reduce((restored, r) => restored + cents(r.amount), 0), 0);
    if (committed + cents(lot.available) + cents(lot.returned) !== cents(lot.amount)) return;
  }
  for (const payment of project.payments) {
    const lots = payment.receipts.flatMap(r => r.creditLots);
    if (!lots.length) continue;
    if (payment.refundReviewPending || payment.status === 'PENDING' ||
        lots.reduce((sum, l) => sum + cents(l.amount) - cents(l.returned), 0) !== cents(payment.creditTransferred)) return;
    for (const receipt of payment.receipts) {
      if (receipt.allocations.some(a => ['pending', 'requires_action'].includes(a.refund.status))) return;
      const committed = receipt.creditLots.reduce((sum, l) => sum + cents(l.amount) - cents(l.returned), 0);
      if (committed > materialCapacity(receipt, materialOnly) ||
          receipt.creditLots.some(l => cents(l.available) + cents(l.returned) > cents(l.amount))) return;
    }
  }
  await tx.creditLot.updateMany({ where: { estimateId, frozen: true }, data: { frozen: false } });
}

export async function transferOrderCredit(tx: Prisma.TransactionClient, actor: AuthUser, estimateId: number, dto: TransferCreditDto) {
  const decision = await lockDecision(tx, actor, estimateId, dto);
  if (!decision.canTransfer || !decision.accountId) throw changed();
  const audit = { actorId: actor.id, reason: dto.reason.trim() };
  let remaining = decision.excess;
  for (const restore of decision.restores) {
    if (!remaining) break;
    const part = Math.min(remaining, restore.amount);
    const amount = creditMoney(part);
    const credited = await tx.creditLot.updateMany({
      where: { id: restore.lotId, frozen: false }, data: { available: { increment: amount } },
    });
    if (!credited.count) throw changed();
    await tx.creditRestoration.create({ data: { ...audit, useId: restore.useId, amount } });
    await tx.payment.update({ where: { id: restore.paymentId }, data: { creditApplied: { decrement: amount } } });
    remaining -= part;
  }
  for (const source of decision.sources) {
    if (!remaining) break;
    if (source.lotId) continue;
    const part = Math.min(remaining, cents(source.available));
    const amount = creditMoney(part);
    await tx.creditLot.create({ data: { ...audit, estimateId, receiptId: source.receiptId, accountId: decision.accountId, amount, available: amount } });
    await tx.payment.update({ where: { id: source.paymentId }, data: { creditTransferred: { increment: amount } } });
    remaining -= part;
  }
  if (remaining) throw changed();
  await reconcileCompanyProfit(tx, estimateId);
  return { recipientId: decision.accountId, orderNumber: decision.orderNumber, amount: money(decision.excess) };
}

export async function reserveOrderRefund(tx: Prisma.TransactionClient, actor: AuthUser, estimateId: number, dto: RefundCreditDto) {
  const decision = await lockDecision(tx, actor, estimateId, dto);
  const reference = dto.manualReference?.trim();
  const items = dto.allocations;
  if (!items?.length || new Set(items.map(item => item.receiptId)).size !== items.length)
    throw new BadRequestException('Select each original receipt once.');
  const fromAccount = Boolean(items[0].lotId);
  const selected = items.map(item => {
    const source = decision.sources.find(s => s.receiptId === item.receiptId && s.lotId === (item.lotId ?? null));
    if (!source || Boolean(item.lotId) !== fromAccount || !Number.isFinite(item.amount) ||
        item.amount <= 0 || new Prisma.Decimal(item.amount).decimalPlaces() > 2 || cents(item.amount) > cents(source.available)) throw changed();
    return source;
  });
  const manual = selected[0].manual;
  if (selected.some(item => item.manual !== manual) ||
      (manual ? !reference || reference.length > 500 || dto.fundsReturned !== true : Boolean(reference || dto.fundsReturned)))
    throw new BadRequestException('Verify the original refund method and reference.');
  if (!fromAccount && items.reduce((sum, item) => sum + cents(item.amount), 0) > decision.excess) throw changed();
  const operationId = randomUUID();
  for (const item of items) {
    const amount = new Prisma.Decimal(item.amount);
    if (item.lotId) {
      const result = await tx.creditLot.updateMany({
        where: { id: item.lotId, frozen: false, available: { gte: amount } }, data: { available: { decrement: amount } },
      });
      if (!result.count) throw changed();
    }
    const request = await tx.creditRefundRequest.create({ data: {
      operationId, actorId: actor.id, estimateId, reason: dto.reason.trim(), receiptId: item.receiptId,
      amount, status: 'RESERVED', lotId: item.lotId, manualReference: manual ? reference : null,
    } });
    if (manual) await recordManualCreditRefund(tx, request);
  }
  if (manual) await reconcileCompanyProfit(tx, estimateId);
  return manual ? null : operationId;
}
