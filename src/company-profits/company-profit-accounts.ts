import { Prisma } from '@prisma/client';
import type { AuthUser } from '@/auth/types/auth-user.type';
import { referralRole } from '@/referrals/referral-terms';

export const companyProfitPartnerRoles = ['admin', 'operator', 'client'];

export async function confirmedCompanyProfitAccounts(db: Prisma.TransactionClient) {
  const enrollment = await db.companyProfitEnrollment.findUnique({ where: { id: 1 }, select: {
    firstConfirmedPlan: { select: { validatedAt: true, yadrielUserId: true, anthonyUserId: true } },
  } });
  const plan = enrollment?.firstConfirmedPlan;
  if (!plan?.validatedAt || !plan.yadrielUserId || !plan.anthonyUserId || plan.yadrielUserId === plan.anthonyUserId) return null;
  return { yadrielUserId: plan.yadrielUserId, anthonyUserId: plan.anthonyUserId };
}

export async function canViewMyEarnings(db: Prisma.TransactionClient, user: AuthUser): Promise<boolean> {
  // The authentication guard loads the current role for each request. Dealers also
  // require their current mode and position in the network, including the parent's depth.
  if (user.role?.name === 'dealer') {
    const dealer = await db.user.findUnique({ where: { id: user.id }, select: {
      role: { select: { name: true } }, dealerMode: true, parentDealerId: true,
      parentDealer: { select: { parentDealerId: true } },
    } });
    const classification = dealer && referralRole(dealer);
    return classification === 'DEALER_INTERNAL' || classification === 'SUBDEALER_INTERNAL';
  }
  if (!user.role || !companyProfitPartnerRoles.includes(user.role.name)) return false;
  try {
    const accounts = await confirmedCompanyProfitAccounts(db);
    return accounts?.yadrielUserId === user.id || accounts?.anthonyUserId === user.id;
  } catch (error) {
    // Older schemas have no confirmed account binding. Internal dealer access above
    // is independent of the company plan and remains available during an upgrade.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2021' &&
        /company_profit_(enrollment|plans)`?$/.test(String(error.meta?.table))) return false;
    throw error;
  }
}
