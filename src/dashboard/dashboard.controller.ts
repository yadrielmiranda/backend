import { Controller, Get, Header, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Roles } from '@/auth/roles.decorator';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { isPrivileged } from '@/auth/utils/is-privileged';
import { descendantIds } from '@/dealer-network/dealer-network';
import { isPendingFactoryPo } from '@/orders/order-po';
import { PrismaService } from '@/prisma/prisma.service';

const valueStatuses = new Set(['active', 'signed', 'approved', 'ordered']);

@Controller('dashboard')
@Roles('admin', 'operator', 'dealer', 'client')
export class DashboardController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('summary')
  @Header('Cache-Control', 'private, no-store')
  summary(@Req() { user }: { user: AuthUser }) {
    return this.prisma.$transaction(async db => {
      const staff = isPrivileged(user);
      const owners = staff ? undefined : await descendantIds(db, user);
      const scope = owners ? { idUser: { in: owners } } : {};
      const statuses = await db.estimateStatus.findMany({ select: { id: true, name: true } });
      const active = statuses.filter(s => s.name.trim().toLowerCase() === 'active');
      const activeEstimatesCount = await db.estimate.count({
        where: { ...scope, statusId: { in: active.map(s => s.id) } },
      });

      const orderCounts = staff
        ? await this.factoryOrderCounts(db)
        : { ordersCount: await db.order.count({ where: { userId: { in: owners } } }) };
      const counts = { activeEstimatesCount, ...orderCounts };
      if (!staff && user.role?.name !== 'dealer') return counts;

      // This card measures customer material value, including tax, once per estimate.
      const included = statuses.filter(s => valueStatuses.has(s.name.trim().toLowerCase()));
      const { _sum } = await db.estimate.aggregate({
        where: {
          ...scope,
          OR: [{ statusId: { in: included.map(s => s.id) } }, { order: { isNot: null } }],
        },
        _sum: { customerTotalPayable: true },
      });
      return { ...counts, estimatesValue: _sum.customerTotalPayable?.toFixed(2) ?? '0.00' };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  private async factoryOrderCounts(db: Prisma.TransactionClient) {
    const orders = await db.order.findMany({
      select: { poNumber: true, status: { select: { name: true } } },
    });
    return {
      ordersCount: orders.length,
      pendingPoCount: orders.filter(isPendingFactoryPo).length,
    };
  }
}
