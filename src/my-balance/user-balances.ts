import {
  BadRequestException, Controller, ForbiddenException, Get, Header, Injectable,
  NotFoundException, Param, ParseIntPipe, Query, Req,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser, RoleName } from '@/auth/types/auth-user.type';
import { personalEarningsBalance, personalEarningsHistory, userEarningsBalances } from '@/company-profits/company-profits.module';
import { accountCreditBalance } from '@/payments/account-credit';
import { accountHistory } from '@/payments/project-credit';
import { PrismaService } from '@/prisma/prisma.service';
import { referralRole, referralRoles } from '@/referrals/referral-terms';
import { ReferralsService } from '@/referrals/referrals.service';
import { balanceAmounts, sumBalances, type BalanceAmounts } from './balance-amounts';

const pageSize = 25;
const historyPageSize = 40;
const snapshot = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30000 };
const accountSelect = {
  id: true, firstName: true, lastName: true, username: true, companyName: true,
  isActive: true, deletedAt: true, networkSuspended: true, networkSuspendedByAdmin: true,
  role: { select: { name: true } }, dealerMode: true, parentDealerId: true,
  parentDealer: { select: { parentDealerId: true } },
} satisfies Prisma.UserSelect;
type Account = Prisma.UserGetPayload<{ select: typeof accountSelect }>;
const accountScope = { deletedAt: null, role: { name: { in: ['client', 'dealer', 'admin', 'operator'] } } };
const roles = new Set<string>(['ADMIN', 'OPERATOR', ...referralRoles]);
type Filters = { q?: string; role?: string; positive?: string; page?: string };

function adminOnly(actor: AuthUser) {
  if (actor?.role?.name !== 'admin') throw new ForbiddenException();
}

function pageNumber(value = '1') {
  if (typeof value !== 'string' || !/^[1-9]\d{0,6}$/.test(value) || Number(value) > 1000000)
    throw new BadRequestException('Invalid balance page.');
  return Number(value);
}

function identity(user: Account) {
  const { id, username, firstName, lastName, companyName, isActive } = user;
  return { id, username, firstName, lastName, companyName, isActive,
    role: referralRole(user) ?? user.role.name.toUpperCase() };
}

type Row = ReturnType<typeof identity> & { amounts: BalanceAmounts };
const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

@Injectable()
export class UserBalancesService {
  constructor(private readonly prisma: PrismaService, private readonly referrals: ReferralsService) {}

  async list(actor: AuthUser, filters: Filters) {
    adminOnly(actor);
    const { q = '', role = '', positive = 'false' } = filters;
    if (typeof q !== 'string' || q.length > 120 || (role !== '' && !roles.has(role)) ||
        (positive !== 'true' && positive !== 'false'))
      throw new BadRequestException('Invalid balance filters.');
    const requestedPage = pageNumber(filters.page);
    const words = normalize(q.trim()).split(/\s+/).filter(Boolean);
    return this.prisma.$transaction(async db => {
      const users = (await db.user.findMany({ where: accountScope, select: accountSelect })).filter(user => {
        if (role && identity(user).role !== role) return false;
        if (!words.length) return true;
        const name = normalize([user.firstName, user.lastName, user.username, user.companyName].join(' '));
        return words.every(word => name.includes(word));
      });
      const earnings = await userEarningsBalances(db, users);
      const rows: Row[] = [];
      // Compute the whole filtered balance before pagination, without reading individual histories.
      for (let start = 0; start < users.length; start += 1000) {
        const batch = users.slice(start, start + 1000);
        const commercial = batch.filter(u => u.role.name === 'client' || u.role.name === 'dealer');
        const credits = commercial.length ? await db.creditLot.groupBy({
          by: ['accountId'], where: { accountId: { in: commercial.map(u => u.id) }, frozen: false },
          _sum: { available: true },
        }) : [];
        const byAccount = new Map(credits.map(lot => [lot.accountId, { available: lot._sum.available.toFixed(2) }]));
        const rewards = await this.referrals.personalBalances(db, commercial);
        for (const user of batch) {
          const amounts = balanceAmounts(byAccount.get(user.id), rewards.get(user.id), earnings.get(user.id));
          if (positive === 'true' && !new Prisma.Decimal(amounts.total).gt(0)) continue;
          rows.push({ ...identity(user), amounts });
        }
      }
      rows.sort((a, b) => new Prisma.Decimal(b.amounts.total).cmp(a.amounts.total) ||
        a.username.localeCompare(b.username) || a.id - b.id);
      const pages = Math.max(1, Math.ceil(rows.length / pageSize));
      const page = Math.min(requestedPage, pages);
      return { page, pages, count: rows.length, totals: sumBalances(rows),
        users: rows.slice((page - 1) * pageSize, page * pageSize) };
    }, snapshot);
  }

  async detail(actor: AuthUser, id: number, requestedPage?: string) {
    adminOnly(actor);
    const page = pageNumber(requestedPage);
    if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) throw new BadRequestException('Invalid user.');
    return this.prisma.$transaction(async db => {
      const user = await db.user.findFirst({ where: { id, ...accountScope }, select: accountSelect });
      if (!user) throw new NotFoundException('User not found.');
      const target: AuthUser = { id, role: { name: user.role.name as RoleName } };
      const commercial = user.role.name === 'client' || user.role.name === 'dealer';
      const [credit, referrals, earnings] = await Promise.all([
        commercial ? accountCreditBalance(db, id) : null,
        commercial ? this.referrals.personalBalance(db, id) : null,
        personalEarningsBalance(db, target),
      ]);
      const [account, referralHistory, earningsHistory] = await Promise.all([
        credit?.hasHistory ? accountHistory(db, id) : null,
        referrals ? this.referrals.balanceHistory(db, id, page) : null,
        earnings ? personalEarningsHistory(db, target, page) : null,
      ]);
      const offset = (page - 1) * historyPageSize;
      const creditEntries = account?.entries.slice(offset, offset + historyPageSize) ?? [];
      return {
        user: identity(user), amounts: balanceAmounts(credit, referrals, earnings),
        credit: credit && { available: credit.available, reserved: credit.reserved },
        referrals, earnings, creditEntries, referralHistory, earningsHistory, page,
        hasMore: Boolean(account?.entries.length > offset + historyPageSize || referralHistory?.hasMore || earningsHistory?.hasMore),
      };
    }, snapshot);
  }
}

@Controller('user-balances')
@Roles('admin')
export class UserBalancesController {
  constructor(private readonly balances: UserBalancesService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Req() req: { user: AuthUser }, @Query() filters: Filters) {
    return this.balances.list(req.user, filters);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  detail(@Req() req: { user: AuthUser }, @Param('id', ParseIntPipe) id: number, @Query() filters: Pick<Filters, 'page'>) {
    return this.balances.detail(req.user, id, filters.page);
  }
}
