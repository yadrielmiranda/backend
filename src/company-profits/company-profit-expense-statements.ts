import { ServiceUnavailableException } from '@nestjs/common';
import { CompanyProfitExpense, CompanyProfitExpenseAllocation, Prisma } from '@prisma/client';

export type ExpenseTerms = Pick<CompanyProfitExpense, 'date' | 'scope' | 'concept' | 'amount' | 'authenticAmount' | 'impactPlusAmount'>;
export type ExpenseAllocation = Pick<CompanyProfitExpenseAllocation, 'beneficiary' | 'userId' | 'amount'>;
type RecordedExpense = ExpenseTerms & Pick<CompanyProfitExpense, 'id' | 'recordedById' | 'createdAt'> & { allocations: ExpenseAllocation[] };

export function expenseDetails(terms: ExpenseTerms, allocations: ExpenseAllocation[]) {
  return {
    date: terms.date.toISOString().slice(0, 10), concept: terms.concept, scope: terms.scope, amount: terms.amount.toFixed(2),
    authenticAmount: terms.authenticAmount.toFixed(2), impactPlusAmount: terms.impactPlusAmount.toFixed(2),
    allocations: allocations.map(a => ({ beneficiary: a.beneficiary, userId: a.userId, amount: a.amount.toFixed(2) })),
  };
}

export function recordedExpense(row: RecordedExpense) {
  return { id: row.id, recordedById: row.recordedById, createdAt: row.createdAt, ...expenseDetails(row, row.allocations) };
}

// The previous schema has earned balances and payouts but no expenses. If deployment
// is partway through creating the two tables, never authorize a payout from a partial view.
export async function hasExpenseTables(db: Prisma.TransactionClient) {
  const [row] = await db.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS total FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name IN ('company_profit_expenses', 'company_profit_expense_allocations')`;
  const count = Number(row.total);
  if (count === 1) throw new ServiceUnavailableException('The expense migration is incomplete.');
  return count === 2;
}

export async function adminExpenseHistory(db: Prisma.TransactionClient, skip: number, take: number) {
  const expenses = await db.companyProfitExpense.findMany({ skip, take, orderBy: [{ date: 'desc' }, { id: 'desc' }],
    select: { id: true, date: true, concept: true, scope: true, amount: true, authenticAmount: true, impactPlusAmount: true,
      recordedById: true, createdAt: true, allocations: { orderBy: { beneficiary: 'asc' },
        select: { beneficiary: true, userId: true, amount: true } } },
  });
  return expenses.map(recordedExpense);
}

// The personal and per-account views select only that account's portion. Neither totals
// for the company nor the IDs or shares of other people are part of this response.
export async function accountExpenseHistory(db: Prisma.TransactionClient, where: Prisma.CompanyProfitExpenseAllocationWhereInput,
  skip: number, take: number) {
  const entries = await db.companyProfitExpenseAllocation.findMany({ where, skip, take,
    orderBy: [{ expense: { date: 'desc' } }, { expenseId: 'desc' }],
    select: { beneficiary: true, amount: true, expense: { select: { id: true, date: true, concept: true } } },
  });
  return entries.map(({ expense, beneficiary, amount }) => ({ id: expense.id, date: expense.date.toISOString().slice(0, 10),
    concept: expense.concept, beneficiary, amount: amount.toFixed(2) }));
}
