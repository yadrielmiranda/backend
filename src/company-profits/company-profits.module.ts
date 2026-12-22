import {
  BadRequestException, Body, ConflictException, Controller, DefaultValuePipe, ForbiddenException, Get, Header,
  Injectable, Logger, Module, Param, ParseIntPipe, Post, Query, Req,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { PrismaModule } from '@/prisma/prisma.module';
import { PrismaService } from '@/prisma/prisma.service';
import { originalRates, reconcileCompanyProfit } from './company-profit-ledger';
import { CompanyProfitPlanController, CompanyProfitPlanService, profitDisplayRules } from './company-profit-plans';
import { automaticProfitCutoff, CompanyProfitRecovery, recoverCompanyProfitReceipts } from './company-profit-recovery';
import { CompanyProfitExpensesController, CompanyProfitExpensesService } from './company-profit-expenses';
import { accountExpenseHistory, adminExpenseHistory, hasExpenseTables } from './company-profit-expense-statements';
import { canViewMyEarnings, type EarningsUser, eligibleEarningsUsers } from './company-profit-accounts';

const beneficiaries = ['IMPACT_PLUS', 'YADRIEL', 'ANTHONY', 'DEALER'] as const;
type Beneficiary = typeof beneficiaries[number];
type Account = { beneficiary: Beneficiary; userId: number | null };
type Request = { user: AuthUser };
const pageSize = 40;

class RecordPayoutDto {
  @IsIn(beneficiaries) beneficiary: Beneficiary;
  @IsOptional() @IsInt() @Min(1) @Max(2147483647) userId?: number;
  @IsString() @Matches(/^\d{1,10}(?:\.\d{1,2})?$/) amount: string;
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @MinLength(1) @MaxLength(150) reference: string;
  @IsUUID('4') requestKey: string;
}

// Only the IDs frozen on the order own these amounts. The organization has no login.
const shares = [
  { beneficiary: 'IMPACT_PLUS', column: 'impactPlus', owner: null },
  { beneficiary: 'YADRIEL', column: 'yadriel', owner: 'yadrielUserId' },
  { beneficiary: 'ANTHONY', column: 'anthony', owner: 'anthonyUserId' },
  { beneficiary: 'DEALER', column: 'dealer', owner: 'dealerUserId' },
  { beneficiary: 'DEALER', column: 'subdealer', owner: 'subdealerUserId' },
] as const;

function personalShares(user: { role?: { name: string } }) {
  return shares.filter(s => s.owner && (user.role?.name !== 'dealer' || s.beneficiary === 'DEALER'));
}

function pageOffset(page: number) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) throw new BadRequestException('Invalid page.');
  return (page - 1) * pageSize;
}

function pageOf<T>(rows: T[]) {
  return rows.slice(0, pageSize);
}

function awaitingMigration(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === 'P2021') return String(error.meta?.table).includes('company_profit_');
  return error.code === 'P2010' && String(error.meta?.code) === '1146' && String(error.meta?.message).includes('company_profit_');
}

function missingPercentages(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2022' &&
    /materialImpactBps|authenticYadrielBps|installationImpactBps/.test(String(error.meta?.column));
}

async function readPlans(db: Prisma.TransactionClient, legacySchema: boolean) {
  const orderBy = { version: 'desc' } as const;
  if (!legacySchema) return db.companyProfitPlan.findMany({ orderBy });
  const legacy = await db.companyProfitPlan.findMany({ orderBy, select: {
    id: true, version: true, ruleVersion: true, effectiveAt: true, validatedAt: true, retiredAt: true,
    enabled: true, yadrielUserId: true, anthonyUserId: true,
  } });
  return legacy.map(plan => ({ ...plan, ...originalRates }));
}

// Aggregate in MySQL so balances cover the complete ledger, independently of history pagination.
async function balances(db: Prisma.TransactionClient, expensesAvailable: boolean, user?: AuthUser, account?: Account) {
  const lines = (user ? personalShares(user) : shares)
    .filter(s => !account || s.beneficiary === account.beneficiary)
    .map(s => {
      // Identifiers come exclusively from the static list above.
      const owner = s.owner ? Prisma.raw('o.' + s.owner) : Prisma.sql`NULL`;
      const id = user?.id ?? account?.userId;
      const condition = id != null ? Prisma.sql`WHERE ${owner} = ${id}` :
        s.owner ? Prisma.sql`WHERE ${owner} IS NOT NULL` : Prisma.empty;
      const group = s.owner ? Prisma.sql`GROUP BY ${owner}` : Prisma.empty;
      return Prisma.sql`SELECT ${s.beneficiary} AS beneficiary, ${owner} AS userId,
        SUM(${Prisma.raw('c.' + s.column)}) AS earned
        FROM company_profit_captures c JOIN company_profit_orders o ON o.estimateId = c.estimateId
        ${condition} ${group} HAVING COUNT(*) > 0`;
    });
  const scope = account ? account : user ? {
    userId: user.id, ...(user.role?.name === 'dealer' ? { beneficiary: 'DEALER' as const } : {}),
  } : {};
  const [earned, paid, expenses] = await Promise.all([
    db.$queryRaw<(Account & { earned: Prisma.Decimal })[]>(Prisma.join(lines, ' UNION ALL ')),
    db.companyProfitPayout.groupBy({ by: ['beneficiary', 'userId'], where: scope, _sum: { amount: true } }),
    expensesAvailable ? db.companyProfitExpenseAllocation.groupBy({ by: ['beneficiary', 'userId'], where: scope,
      _sum: { amount: true } }) : [],
  ]);
  const totals = new Map<string, Account & { earned: Prisma.Decimal; paid: Prisma.Decimal; expenses: Prisma.Decimal }>();
  function row(a: Account) {
    const key = a.beneficiary + '/' + a.userId;
    if (!totals.has(key)) totals.set(key, {
      beneficiary: a.beneficiary, userId: a.userId, earned: new Prisma.Decimal(0), paid: new Prisma.Decimal(0), expenses: new Prisma.Decimal(0),
    });
    return totals.get(key)!;
  }
  for (const a of earned) row(a).earned = row(a).earned.plus(a.earned);
  for (const a of paid) row(a).paid = a._sum.amount;
  for (const a of expenses) row(a).expenses = a._sum.amount;
  return Array.from(totals.values(), a => {
    const net = a.earned.minus(a.expenses).minus(a.paid);
    return { ...a, earned: a.earned.toFixed(2), expenses: a.expenses.toFixed(2), paid: a.paid.toFixed(2),
      balance: Prisma.Decimal.max(0, net).toFixed(2), carryforward: Prisma.Decimal.max(0, net.negated()).toFixed(2) };
  }).sort((a, b) => beneficiaries.indexOf(a.beneficiary) - beneficiaries.indexOf(b.beneficiary) || a.userId - b.userId);
}

// Sum only the balances already authorized for this statement. An account's
// carryforward cannot reduce another account's payable amount.
function statementSummary(rows: Awaited<ReturnType<typeof balances>>) {
  const sum = (field: 'earned' | 'expenses' | 'paid' | 'balance' | 'carryforward') =>
    rows.reduce((total, row) => total.plus(row[field]), new Prisma.Decimal(0)).toFixed(2);
  return {
    earned: sum('earned'), expenses: sum('expenses'), paid: sum('paid'),
    payable: sum('balance'), carryforward: sum('carryforward'),
  };
}

type BalanceRows = Awaited<ReturnType<typeof balances>>;

function earningsBalance(rows: BalanceRows) {
  const { payable, carryforward } = statementSummary(rows);
  return { payable, carryforward };
}

export async function personalEarningsBalance(db: Prisma.TransactionClient, user: AuthUser) {
  if (!await canViewMyEarnings(db, user)) return null;
  try {
    return earningsBalance(await balances(db, await hasExpenseTables(db), user));
  } catch (error) {
    if (awaitingMigration(error)) return null;
    throw error;
  }
}

// Read the ledger once for the admin list. Apply the same ownership checks as
// the personal statement before combining a user's beneficiary accounts.
export async function userEarningsBalances(db: Prisma.TransactionClient, users: readonly EarningsUser[]) {
  const eligible = await eligibleEarningsUsers(db, users);
  const result = new Map<number, ReturnType<typeof earningsBalance>>();
  if (!eligible.length) return result;
  const byUser = new Map<number, BalanceRows>();
  try {
    for (const row of await balances(db, await hasExpenseTables(db))) {
      if (row.userId == null) continue;
      const rows = byUser.get(row.userId) ?? [];
      rows.push(row);
      byUser.set(row.userId, rows);
    }
  } catch (error) {
    if (awaitingMigration(error)) return result;
    throw error;
  }
  for (const user of eligible) {
    const allowed = personalShares(user);
    const rows = (byUser.get(user.id) ?? []).filter(row => allowed.some(s => s.beneficiary === row.beneficiary));
    result.set(user.id, earningsBalance(rows));
  }
  return result;
}

async function personalActivity(db: Prisma.TransactionClient, user: AuthUser, skip: number, expensesAvailable?: boolean) {
  const includeExpenses = user.role?.name !== 'dealer' && (expensesAvailable ?? await hasExpenseTables(db));
  const [payouts, expenses] = await Promise.all([
    db.companyProfitPayout.findMany({
      where: { userId: user.id, ...(user.role?.name === 'dealer' ? { beneficiary: 'DEALER' as const } : {}) },
      orderBy: { id: 'desc' }, skip, take: pageSize + 1,
      select: { id: true, beneficiary: true, amount: true, createdAt: true, reference: true },
    }),
    includeExpenses ? accountExpenseHistory(db, { userId: user.id }, skip, pageSize + 1) : [],
  ]);
  return { payouts: pageOf(payouts), expenses: pageOf(expenses), hasMore: payouts.length > pageSize || expenses.length > pageSize };
}

const personalAmounts = { yadriel: true, anthony: true, dealer: true, subdealer: true } as const;
const personalOrder = {
  yadrielUserId: true, anthonyUserId: true, dealerUserId: true, subdealerUserId: true,
  estimate: { select: { number: true, order: { select: { number: true } } } },
} as const;

// User Balances retains the audit history for administrators, including zero-value reviews.
export async function personalEarningsHistory(db: Prisma.TransactionClient, user: AuthUser, page: number) {
  const skip = pageOffset(page);
  const ownShares = personalShares(user);
  const ownOrder = { OR: ownShares.map(s => ({ [s.owner]: user.id })) };
  const [entries, activity] = await Promise.all([
    db.companyProfitEntry.findMany({
      where: { capture: { order: ownOrder } }, orderBy: { id: 'desc' }, skip, take: pageSize + 1,
      select: { id: true, kind: true, createdAt: true, evidence: true, ...personalAmounts,
        capture: { select: { estimateId: true, effectiveAt: true, order: { select: personalOrder } } } },
    }),
    personalActivity(db, user, skip),
  ]);
  return { ...activity,
    entries: pageOf(entries).flatMap(e => ownShares.filter(s => e.capture.order[s.owner] === user.id).map(s => ({
      id: e.id, kind: e.kind, createdAt: e.createdAt, estimateId: e.capture.estimateId,
      orderNumber: e.capture.order.estimate.order?.number, estimateNumber: e.capture.order.estimate.number,
      effectiveAt: e.capture.effectiveAt, status: (e.evidence as Prisma.JsonObject)?.status,
      servicesUnderReview: s.beneficiary === 'DEALER' &&
        String((e.evidence as Prisma.JsonObject)?.reason ?? '').split(',').includes('DEALER_SERVICES_REVIEW'),
      beneficiary: s.beneficiary, amount: e[s.column].toFixed(2),
    }))), hasMore: entries.length > pageSize || activity.hasMore };
}

async function earningsByOrder(db: Prisma.TransactionClient, user: AuthUser, skip: number) {
  const allowed = personalShares(user);
  // The estimate is the stable ledger key, even before an order number exists.
  // Page whole orders, keeping pending ones and real movements that later netted to zero.
  const groups = await db.companyProfitCapture.groupBy({
    by: ['estimateId'],
    where: { OR: allowed.map(({ owner, column }) => ({
      order: { [owner]: user.id },
      OR: [{ status: 'PROVISIONAL' }, { [column]: { not: 0 } }, { entries: { some: { [column]: { not: 0 } } } }],
    })) },
    orderBy: [{ _max: { effectiveAt: 'desc' } }, { estimateId: 'desc' }], skip, take: pageSize + 1,
  });
  const ids = pageOf(groups).map(group => group.estimateId);
  const rows = ids.length ? await db.companyProfitOrder.findMany({
    where: { estimateId: { in: ids }, OR: allowed.map(s => ({ [s.owner]: user.id })) },
    select: { estimateId: true, ...personalOrder, captures: {
      orderBy: [{ effectiveAt: 'asc' }, { stripeChargeId: 'asc' }],
      select: { effectiveAt: true, status: true, ...personalAmounts, entries: {
        where: { OR: allowed.map(s => ({ [s.column]: { not: 0 } })) },
        orderBy: { revision: 'asc' }, select: { id: true, createdAt: true, kind: true, ...personalAmounts },
      } },
    } },
  }) : [];

  const byId = new Map(rows.map(row => [row.estimateId, row]));
  const orders = ids.map(id => {
    const row = byId.get(id)!;
    const owned = allowed.filter(s => row[s.owner] === user.id);
    const amountOf = (values: Record<keyof typeof personalAmounts, Prisma.Decimal>) =>
      owned.reduce((amount, s) => amount.plus(values[s.column]), new Prisma.Decimal(0));
    // Captures are current amounts, entries are deltas explaining those amounts.
    let amount = new Prisma.Decimal(0);
    const charges = row.captures.flatMap(capture => {
      const current = amountOf(capture);
      amount = amount.plus(current);
      const movements: { id: number; createdAt: Date; kind: 'RECOGNITION' | 'ADJUSTMENT' | 'REFUND'; amount: string }[] = [];
      for (const entry of capture.entries) {
        const delta = amountOf(entry);
        if (delta.isZero()) continue;
        // A first credit can follow several technical reviews. Later reviews
        // that move money still belong in the user's breakdown as adjustments.
        const firstCredit = !movements.length && delta.isPositive();
        const kind = entry.kind === 'REFUND' ? 'REFUND' : firstCredit ? 'RECOGNITION' : 'ADJUSTMENT';
        movements.push({ id: entry.id, createdAt: entry.createdAt, kind, amount: delta.toFixed(2) });
      }
      if (current.isZero() && !movements.length) return [];
      return [{ effectiveAt: capture.effectiveAt, amount: current.toFixed(2), movements }];
    });
    return { estimateId: id, estimateNumber: row.estimate.number, orderNumber: row.estimate.order?.number ?? null,
      status: row.captures.some(c => c.status === 'PROVISIONAL') ? 'PROVISIONAL' : 'SETTLED',
      amount: amount.toFixed(2), charges };
  });
  return { orders, hasMore: groups.length > pageSize };
}

@Injectable()
export class CompanyProfitsService {
  private readonly logger = new Logger(CompanyProfitsService.name);
  constructor(private readonly prisma: PrismaService) {}

  async admin(page = 1) {
    const skip = pageOffset(page);
    const cutoffAt = await automaticProfitCutoff(this.prisma);
    let recoveryIncomplete = false;
    if (cutoffAt) {
      try { await recoverCompanyProfitReceipts(this.prisma); }
      catch (error) {
        recoveryIncomplete = true;
        this.logger.error('Could not finish receipt recovery before reading the company profit statement.', error);
      }
    }
    const read = (legacySchema: boolean) => this.prisma.$transaction(async db => {
      const expensesAvailable = await hasExpenseTables(db);
      const [plans, captures, entries, payouts, accountBalances, expenses, pending, pendingCount, reviews, receiptReviewCount, unverified] = await Promise.all([
        readPlans(db, legacySchema),
        db.companyProfitCapture.findMany({ skip, take: pageSize + 1, orderBy: [{ effectiveAt: 'desc' }, { stripeChargeId: 'desc' }],
          include: { order: { select: { planVersion: true,
            estimate: { select: { number: true, order: { select: { id: true, number: true } } } },
          } } } }),
        db.companyProfitEntry.findMany({ skip, take: pageSize + 1, orderBy: { id: 'desc' },
          include: { capture: { select: { estimateId: true, effectiveAt: true } } } }),
        db.companyProfitPayout.findMany({ skip, take: pageSize + 1, orderBy: { id: 'desc' } }),
        balances(db, expensesAvailable),
        expensesAvailable ? adminExpenseHistory(db, skip, pageSize + 1) : [],
        cutoffAt ? db.companyProfitPendingCapture.findMany({ skip, take: pageSize + 1,
          orderBy: [{ effectiveAt: 'desc' }, { stripeChargeId: 'asc' }],
          select: { stripeChargeId: true, estimateId: true, effectiveAt: true,
            estimate: { select: { number: true, order: { select: { number: true } } } } },
        }) : [],
        cutoffAt ? db.companyProfitPendingCapture.count() : 0,
        cutoffAt ? db.companyProfitReceiptReview.findMany({ skip, take: pageSize + 1, orderBy: { receiptId: 'desc' } }) : [],
        cutoffAt ? db.companyProfitReceiptReview.count() : 0,
        // Show unresolved observations, including a checkout no longer referenced by the mutable installment.
        cutoffAt ? db.$queryRaw<{ paymentId: number; estimateId: number; stripeReference: string }[]>`
          SELECT v.paymentId, v.estimateId, v.stripeReference FROM company_profit_unverified_payments v
          WHERE NOT EXISTS (SELECT 1 FROM payment_receipts r WHERE r.paymentId = v.paymentId AND r.stripeChargeId IS NOT NULL
            AND (r.stripePaymentIntentId = v.stripeReference OR r.stripeSessionId = v.stripeReference))
          ORDER BY v.observedAt DESC, v.paymentId DESC, v.stripeReference LIMIT ${pageSize + 1} OFFSET ${skip}` : [],
      ]);
      return { plans: plans.map(plan => ({ ...plan, displayRules: profitDisplayRules(plan) })),
        cutoffAt, recoveryIncomplete, pendingCount, receiptReviewCount, expensesAvailable, expenses: pageOf(expenses),
        pendingCaptures: pageOf(pending), receiptReviews: pageOf(reviews), unverifiedPayments: pageOf(unverified),
        captures: pageOf(captures).map(c => ({ ...c, authenticSubtotal: c.yadriel.plus(c.anthony).toFixed(2) })),
        entries: pageOf(entries), payouts: pageOf(payouts), balances: accountBalances, summary: statementSummary(accountBalances),
        hasMore: [captures, entries, payouts, expenses, pending, reviews, unverified].some(rows => rows.length > pageSize) };
    });
    try {
      return await read(false);
    } catch (error) {
      // Retry the entire read so the prior transaction and its queued queries have finished.
      if (missingPercentages(error)) return read(true);
      if (!awaitingMigration(error)) throw error;
      return { schemaPending: true, summary: null, cutoffAt: null, pendingCount: 0, receiptReviewCount: 0, pendingCaptures: [],
        receiptReviews: [], unverifiedPayments: [], plans: [], balances: [], captures: [], entries: [], payouts: [], expenses: [], expensesAvailable: false, hasMore: false };
    }
  }

  async payoutHistory(beneficiary: string, userIdParam: string | undefined, page = 1) {
    const match = beneficiaries.find(value => value === beneficiary);
    const userId = userIdParam === undefined ? null : Number(userIdParam);
    if (!match || (match === 'IMPACT_PLUS') !== (userId === null) ||
      (userId !== null && (typeof userIdParam !== 'string' || !/^[1-9]\d{0,9}$/.test(userIdParam) || userId > 2147483647))) {
      throw new BadRequestException('Invalid payout account.');
    }
    const account: Account = { beneficiary: match, userId };
    const skip = pageOffset(page);
    return this.prisma.$transaction(async db => {
      const expensesAvailable = await hasExpenseTables(db);
      const [accountBalances, payouts, owner, expenses] = await Promise.all([
        balances(db, expensesAvailable, undefined, account),
        db.companyProfitPayout.findMany({ where: account, orderBy: { id: 'desc' }, skip, take: pageSize + 1,
          select: { id: true, beneficiary: true, userId: true, amount: true, reference: true, createdAt: true, recordedById: true } }),
        userId === null ? null : db.user.findUnique({ where: { id: userId },
          select: { firstName: true, lastName: true, username: true } }),
        expensesAvailable ? accountExpenseHistory(db, account, skip, pageSize + 1) : [],
      ]);
      return { account, owner, balances: accountBalances, summary: statementSummary(accountBalances),
        payouts: pageOf(payouts), expenses: pageOf(expenses), expensesAvailable,
        hasMore: payouts.length > pageSize || expenses.length > pageSize };
    }).catch(error => {
      if (!awaitingMigration(error)) throw error;
      return { account, owner: null, schemaPending: true, summary: null, balances: [], payouts: [], expenses: [], expensesAvailable: false, hasMore: false };
    });
  }

  async myEarningsAccess(user: AuthUser) {
    return { canViewMyEarnings: await canViewMyEarnings(this.prisma, user) };
  }

  mine(user: AuthUser, page = 1) {
    let authorized = false;
    return this.prisma.$transaction(async db => {
      authorized = await canViewMyEarnings(db, user);
      if (!authorized) throw new ForbiddenException('My earnings is unavailable for this account.');
      const expensesAvailable = await hasExpenseTables(db);
      const skip = pageOffset(page);
      const [history, activity, accountBalances] = await Promise.all([
        earningsByOrder(db, user, skip),
        personalActivity(db, user, skip, expensesAvailable),
        balances(db, expensesAvailable, user),
      ]);
      return { balances: accountBalances, summary: statementSummary(accountBalances), expensesAvailable, ...activity,
        orders: history.orders, hasMore: history.hasMore || activity.hasMore };
    }).catch(error => {
      if (!authorized || !awaitingMigration(error)) throw error;
      return { schemaPending: true, summary: null, balances: [], orders: [], payouts: [], expenses: [], expensesAvailable: false, hasMore: false };
    });
  }

  async refresh(estimateId: number) {
    // Only charges already enrolled for this estimate can be adjusted here.
    await this.prisma.$transaction(db => reconcileCompanyProfit(db, estimateId), { timeout: 30000 });
    return { estimateId };
  }

  recordPayout(dto: RecordPayoutDto, actorId: number) {
    const account: Account = { beneficiary: dto.beneficiary, userId: dto.userId ?? null };
    if ((account.beneficiary === 'IMPACT_PLUS') !== (account.userId == null))
      throw new BadRequestException('Invalid payout account.');
    const amount = new Prisma.Decimal(dto.amount);
    if (amount.lte(0)) throw new BadRequestException('Enter a positive payout.');
    return this.prisma.$transaction(async db => {
      // Expenses can precede the first plan. Lock the singleton before the earnings lock
      // and inspect the schema under that lock, including during the expense migration.
      const lock = await db.$queryRaw<{ id: number }[]>`SELECT id FROM company_profit_plan_lock WHERE id = 1 FOR UPDATE`.catch(error => {
        // Installations on the original ledger migration used only the plan row below.
        if (awaitingMigration(error) && String(error.meta?.message).includes('company_profit_plan_lock')) return [];
        throw error;
      });
      const expensesAvailable = await hasExpenseTables(db);
      if (expensesAvailable && !lock.length) throw new ConflictException('The settlement lock is unavailable.');
      await db.$queryRaw`SELECT id FROM company_profit_plans ORDER BY id LIMIT 1 FOR UPDATE`;
      const previous = await db.companyProfitPayout.findUnique({ where: { requestKey: dto.requestKey } });
      if (previous) {
        if (previous.userId !== account.userId || previous.beneficiary !== account.beneficiary ||
          previous.recordedById !== actorId || previous.reference !== dto.reference || !previous.amount.eq(amount))
          throw new ConflictException('Payout request already used with different details.');
        return previous;
      }
      const [available] = await balances(db, expensesAvailable, undefined, account);
      if (!available || amount.gt(available.balance)) throw new BadRequestException('Amount exceeds available balance.');
      return db.companyProfitPayout.create({ data: { ...account, amount, recordedById: actorId,
        reference: dto.reference, requestKey: dto.requestKey } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }
}

@Controller('company-profits')
export class CompanyProfitsController {
  constructor(private readonly service: CompanyProfitsService) {}
  @Get('admin') @Roles('admin')
  admin(@Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number) { return this.service.admin(page); }

  @Get('me/access') @Header('Cache-Control', 'private, no-store')
  @Roles('admin', 'operator', 'dealer', 'client', 'technician')
  myEarningsAccess(@Req() req: Request) { return this.service.myEarningsAccess(req.user); }

  @Get('me') @Header('Cache-Control', 'private, no-store')
  mine(@Req() req: Request, @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number) {
    return this.service.mine(req.user, page);
  }

  @Get('admin/payouts') @Roles('admin')
  payoutHistory(@Query('beneficiary') beneficiary: string, @Query('userId') userId: string | undefined,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number) {
    return this.service.payoutHistory(beneficiary, userId, page);
  }

  @Post('payouts') @Roles('admin')
  payout(@Body() dto: RecordPayoutDto, @Req() req: Request) { return this.service.recordPayout(dto, req.user.id); }

  @Post('review/:estimateId') @Roles('admin')
  refresh(@Param('estimateId', ParseIntPipe) estimateId: number) { return this.service.refresh(estimateId); }
}

@Module({ imports: [PrismaModule], controllers: [CompanyProfitsController, CompanyProfitPlanController, CompanyProfitExpensesController],
  providers: [CompanyProfitsService, CompanyProfitPlanService, CompanyProfitRecovery, CompanyProfitExpensesService] })
export class CompanyProfitsModule {}
