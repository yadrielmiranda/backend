import { Controller, Get, Header, Injectable, Module, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { personalEarningsBalance } from '@/company-profits/company-profits.module';
import { accountCreditBalance } from '@/payments/account-credit';
import { PrismaModule } from '@/prisma/prisma.module';
import { PrismaService } from '@/prisma/prisma.service';
import { ReferralsModule } from '@/referrals/referrals.module';
import { ReferralsService } from '@/referrals/referrals.service';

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

      // A requested referral payout is still owed but already deducted from available.
      // Reserved store credit is committed to a purchase or a refund.
      const total = new Prisma.Decimal(credit?.available ?? 0)
        .plus(referrals?.available ?? 0).plus(referrals?.reserved ?? 0)
        .plus(earnings?.payable ?? 0).toFixed(2);
      return { visible: true, total, credit, referrals, earnings } as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15000 });
  }
}

@Controller('my-balance')
export class MyBalanceController {
  constructor(private readonly service: MyBalanceService) {}

  @Get()
  @Roles('admin', 'operator', 'client', 'dealer')
  @Header('Cache-Control', 'private, no-store')
  mine(@Req() req: { user: AuthUser }) {
    return this.service.mine(req.user);
  }
}

@Module({
  imports: [PrismaModule, ReferralsModule],
  controllers: [MyBalanceController],
  providers: [MyBalanceService],
})
export class MyBalanceModule {}
