import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, Injectable, Module, Patch, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { canViewMyEarnings } from '@/company-profits/company-profit-accounts';
import { personalEarningsBalance } from '@/company-profits/company-profits.module';
import { accountCreditBalance } from '@/payments/account-credit';
import { PrismaModule } from '@/prisma/prisma.module';
import { PrismaService } from '@/prisma/prisma.service';
import { ReferralsModule } from '@/referrals/referrals.module';
import { ReferralsService } from '@/referrals/referrals.service';
import { balanceAmounts } from './balance-amounts';
import { UserBalancesController, UserBalancesService } from './user-balances';

@Injectable()
export class MyBalanceService {
  constructor(private readonly prisma: PrismaService, private readonly referrals: ReferralsService) {}

  async mine(user: AuthUser) {
    const role = user.role?.name;
    if (!role || role === 'technician') return { visible: false } as const;
    const commercial = role === 'client' || role === 'dealer';
    return this.prisma.$transaction(async db => {
      const [credit, referrals, earnings] = await Promise.all([
        commercial ? accountCreditBalance(db, user.id) : null,
        commercial ? this.referrals.personalBalance(db, user.id) : null,
        personalEarningsBalance(db, user),
      ]);
      if (!credit && !referrals && !earnings) return { visible: false } as const;

      const { hideBalanceInHeader } = await db.user.findUniqueOrThrow({
        where: { id: user.id }, select: { hideBalanceInHeader: true },
      });
      const { total } = balanceAmounts(credit, referrals, earnings);
      return { visible: true, hidden: hideBalanceInHeader, total, credit, referrals, earnings } as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15000 });
  }

  async setVisibility(user: AuthUser, hidden: boolean) {
    const role = user.role?.name;
    if (role !== 'client' && role !== 'dealer' && !await canViewMyEarnings(this.prisma, user)) {
      throw new ForbiddenException();
    }
    const saved = await this.prisma.user.update({
      where: { id: user.id, isActive: true, deletedAt: null },
      data: { hideBalanceInHeader: hidden },
      select: { hideBalanceInHeader: true },
    });
    return { hidden: saved.hideBalanceInHeader };
  }
}

@Controller('my-balance')
@Roles('admin', 'operator', 'client', 'dealer')
export class MyBalanceController {
  constructor(private readonly service: MyBalanceService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  mine(@Req() req: { user: AuthUser }) {
    return this.service.mine(req.user);
  }

  @Patch('visibility')
  @Header('Cache-Control', 'private, no-store')
  setVisibility(@Req() req: { user: AuthUser }, @Body() body: { hidden?: unknown }) {
    // Keep the boolean strict even when the global validation pipe converts primitive values.
    if (typeof body?.hidden !== 'boolean' || Object.keys(body).length !== 1) {
      throw new BadRequestException('Expected a boolean hidden preference.');
    }
    return this.service.setVisibility(req.user, body.hidden);
  }
}

@Module({
  imports: [PrismaModule, ReferralsModule],
  controllers: [MyBalanceController, UserBalancesController],
  providers: [MyBalanceService, UserBalancesService],
})
export class MyBalanceModule {}
