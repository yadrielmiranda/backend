import {
  BadRequestException, Body, ConflictException, Controller, Injectable, Post, Req, ServiceUnavailableException,
} from '@nestjs/common';
import { CompanyProfitExpenseScope, Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { PrismaService } from '@/prisma/prisma.service';
import { ExpenseAllocation, ExpenseTerms, expenseDetails, hasExpenseTables, recordedExpense } from './company-profit-expense-statements';
import { confirmedCompanyProfitAccounts } from './company-profit-accounts';

const jsonValue = () => Transform(({ obj, key }) => obj[key]);
const whenPresent = () => ValidateIf((_obj, value) => value !== undefined);
const usd = /^\d{1,10}(?:\.\d{1,2})?$/;
const zero = new Prisma.Decimal(0);

class PreviewExpenseDto {
  @jsonValue() @Matches(/^[1-9]\d{3}-\d{2}-\d{2}$/) date: string;
  @Transform(({ obj, key }) => typeof obj[key] === 'string' ? obj[key].trim() : obj[key])
  @IsString() @MinLength(1) @MaxLength(200) concept: string;
  @jsonValue() @IsIn(Object.values(CompanyProfitExpenseScope)) scope: CompanyProfitExpenseScope;
  @jsonValue() @Matches(usd) amount: string;
  @whenPresent() @jsonValue() @Matches(usd) authenticAmount?: string;
  @whenPresent() @jsonValue() @Matches(usd) impactPlusAmount?: string;
}

class RecordExpenseDto extends PreviewExpenseDto {
  @jsonValue() @IsUUID('4') requestKey: string;
  @whenPresent() @jsonValue() @IsInt() @Min(1) @Max(2147483647) expectedYadrielUserId?: number;
  @whenPresent() @jsonValue() @IsInt() @Min(1) @Max(2147483647) expectedAnthonyUserId?: number;
  @whenPresent() @jsonValue() @IsIn(['YADRIEL', 'ANTHONY']) expectedOddCentBeneficiary?: ExpensePartner;
}

type ExpensePartner = 'YADRIEL' | 'ANTHONY';

function invalid() {
  return new BadRequestException({ code: 'EXPENSE_INVALID', message: 'Invalid expense details.' });
}

function schemaPending() {
  return new ServiceUnavailableException({ code: 'EXPENSE_SCHEMA_PENDING', message: 'The expense migration is pending.' });
}

function previewChanged() {
  return new ConflictException({ code: 'EXPENSE_PREVIEW_CHANGED', message: 'Review the updated deductions before recording the expense.' });
}

function expenseTerms(input: PreviewExpenseDto): ExpenseTerms {
  const date = new Date(input.date + 'T00:00:00.000Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== input.date) throw invalid();
  const amount = new Prisma.Decimal(input.amount);
  let authenticAmount = input.scope === 'AUTHENTIC' ? amount : zero;
  let impactPlusAmount = input.scope === 'IMPACT_PLUS' ? amount : zero;
  if (input.scope === 'SHARED') {
    if (input.authenticAmount === undefined || input.impactPlusAmount === undefined) throw invalid();
    authenticAmount = new Prisma.Decimal(input.authenticAmount);
    impactPlusAmount = new Prisma.Decimal(input.impactPlusAmount);
    if (authenticAmount.lte(0) || impactPlusAmount.lte(0)) throw invalid();
  } else if (input.authenticAmount !== undefined || input.impactPlusAmount !== undefined) throw invalid();
  if (amount.lte(0) || !amount.eq(authenticAmount.plus(impactPlusAmount))) throw invalid();
  return { date, concept: input.concept, scope: input.scope, amount, authenticAmount, impactPlusAmount };
}

const withAllocations = { allocations: { orderBy: { beneficiary: 'asc' } } } satisfies Prisma.CompanyProfitExpenseInclude;

// Only actual odd Authentic portions consume a turn. The plan/settlement lock
// serializes writers; previews read the committed turn without reserving it.
async function nextExpensePartner(db: Prisma.TransactionClient): Promise<ExpensePartner> {
  let rows: { nextBeneficiary: ExpensePartner }[];
  try {
    rows = await db.$queryRaw`SELECT nextBeneficiary FROM company_profit_expense_rounding WHERE id = 1`;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' && error.meta?.code === '1146') throw schemaPending();
    throw error;
  }
  if (!rows[0]) throw schemaPending();
  return rows[0].nextBeneficiary;
}

async function expenseAllocations(db: Prisma.TransactionClient, terms: ExpenseTerms) {
  const allocations: ExpenseAllocation[] = [];
  let oddCentBeneficiary: ExpensePartner | undefined;
  if (terms.impactPlusAmount.gt(0)) {
    allocations.push({ beneficiary: 'IMPACT_PLUS', userId: null, amount: terms.impactPlusAmount });
  }
  if (terms.authenticAmount.gt(0)) {
    const plan = await confirmedCompanyProfitAccounts(db);
    if (!plan) {
      throw new ConflictException({ code: 'EXPENSE_ACCOUNTS_REQUIRED', message: 'Confirm both beneficiary accounts to charge Authentic.' });
    }
    if (!terms.authenticAmount.mod('0.02').isZero()) oddCentBeneficiary = await nextExpensePartner(db);
    const half = terms.authenticAmount.dividedBy(2).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
    const yadriel = oddCentBeneficiary === 'YADRIEL' ? half.plus('0.01') : half;
    allocations.push({ beneficiary: 'YADRIEL', userId: plan.yadrielUserId, amount: yadriel },
      { beneficiary: 'ANTHONY', userId: plan.anthonyUserId, amount: terms.authenticAmount.minus(yadriel) });
  }
  return { allocations, oddCentBeneficiary };
}

function previewAccountsMatch(allocations: ExpenseAllocation[], input: RecordExpenseDto) {
  return allocations.find(a => a.beneficiary === 'YADRIEL')?.userId === input.expectedYadrielUserId &&
    allocations.find(a => a.beneficiary === 'ANTHONY')?.userId === input.expectedAnthonyUserId;
}

@Injectable()
export class CompanyProfitExpensesService {
  constructor(private readonly prisma: PrismaService) {}

  async preview(input: PreviewExpenseDto) {
    const terms = expenseTerms(input);
    return this.prisma.$transaction(async db => {
      if (!await hasExpenseTables(db)) throw schemaPending();
      const { allocations, oddCentBeneficiary } = await expenseAllocations(db, terms);
      return { ...expenseDetails(terms, allocations), oddCentBeneficiary };
    });
  }

  async record(input: RecordExpenseDto, actorId: number) {
    const terms = expenseTerms(input);
    return this.prisma.$transaction(async db => {
      if (!await hasExpenseTables(db)) throw schemaPending();
      // This singleton also orders manual settlements and the first account confirmation.
      const mutex = await db.$queryRaw<{ id: number }[]>`SELECT id FROM company_profit_plan_lock WHERE id = 1 FOR UPDATE`;
      if (mutex.length !== 1) throw schemaPending();
      const prior = await db.companyProfitExpense.findUnique({ where: { requestKey: input.requestKey }, include: withAllocations });
      if (prior) {
        const expectedPartner = input.expectedOddCentBeneficiary;
        const priorPartner = expectedPartner && prior.allocations.find(a => a.beneficiary === expectedPartner);
        if (prior.recordedById !== actorId || +prior.date !== +terms.date || prior.concept !== terms.concept ||
            prior.scope !== terms.scope || !prior.amount.eq(terms.amount) || !prior.authenticAmount.eq(terms.authenticAmount) ||
            !prior.impactPlusAmount.eq(terms.impactPlusAmount) || !previewAccountsMatch(prior.allocations, input) ||
            (expectedPartner && !priorPartner?.amount.times(2).gt(prior.authenticAmount))) {
          throw new ConflictException({ code: 'EXPENSE_REQUEST_CONFLICT', message: 'Expense request already used with different details.' });
        }
        return recordedExpense(prior);
      }
      const { allocations, oddCentBeneficiary } = await expenseAllocations(db, terms);
      if (!previewAccountsMatch(allocations, input)) {
        throw new ConflictException({ code: 'EXPENSE_ACCOUNTS_CHANGED', message: 'Review beneficiary accounts before recording the expense.' });
      }
      if (oddCentBeneficiary !== input.expectedOddCentBeneficiary) throw previewChanged();
      const row = await db.companyProfitExpense.create({ data: { ...terms, recordedById: actorId,
        requestKey: input.requestKey, allocations: { create: allocations } }, include: withAllocations });
      if (oddCentBeneficiary) {
        const next = oddCentBeneficiary === 'YADRIEL' ? 'ANTHONY' : 'YADRIEL';
        const advanced = await db.$executeRaw`UPDATE company_profit_expense_rounding SET nextBeneficiary = ${next}
          WHERE id = 1 AND nextBeneficiary = ${oddCentBeneficiary}`;
        if (advanced !== 1) throw previewChanged();
      }
      return recordedExpense(row);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 });
  }
}

@Controller('company-profits/expenses')
@Roles('admin')
export class CompanyProfitExpensesController {
  constructor(private readonly service: CompanyProfitExpensesService) {}

  @Post('preview')
  preview(@Body() input: PreviewExpenseDto) { return this.service.preview(input); }

  @Post()
  record(@Body() input: RecordExpenseDto, @Req() req: { user: AuthUser }) {
    return this.service.record(input, req.user.id);
  }
}
