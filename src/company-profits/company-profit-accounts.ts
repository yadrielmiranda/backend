import { Prisma, type User } from '@prisma/client';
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

function hasDealerEarnings(dealer: Parameters<typeof referralRole>[0] | null) {
  const classification = dealer && referralRole(dealer);
  return classification === 'DEALER_INTERNAL' || classification === 'SUBDEALER_INTERNAL';
}

async function earningsPartners(db: Prisma.TransactionClient) {
  try {
    const accounts = await confirmedCompanyProfitAccounts(db);
    return accounts ? [accounts.yadrielUserId, accounts.anthonyUserId] : [];
  } catch (error) {
    // Older schemas have no confirmed account binding. Internal dealer access
    // is independent of the company plan and remains available during an upgrade.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2021' &&
        /company_profit_(enrollment|plans)`?$/.test(String(error.meta?.table))) return [];
    throw error;
  }
}

export type EarningsUser = Pick<User, 'id' | 'dealerMode' | 'parentDealerId'> & {
  role: { name: string };
  parentDealer: Pick<User, 'parentDealerId'> | null;
};

export async function eligibleEarningsUsers(db: Prisma.TransactionClient, users: readonly EarningsUser[]) {
  const canBePartner = (user: EarningsUser) => companyProfitPartnerRoles.includes(user.role.name);
  const partners = users.some(canBePartner) ? await earningsPartners(db) : [];
  return users.filter(user => user.role.name === 'dealer'
    ? hasDealerEarnings(user)
    : canBePartner(user) && partners.includes(user.id));
}

export async function canViewMyEarnings(db: Prisma.TransactionClient, user: AuthUser): Promise<boolean> {
  // The authentication guard loads the current role for each request. Dealers also
  // require their current mode and position in the network, including the parent's depth.
  if (user.role?.name === 'dealer') {
    const dealer = await db.user.findUnique({ where: { id: user.id }, select: {
      role: { select: { name: true } }, dealerMode: true, parentDealerId: true,
      parentDealer: { select: { parentDealerId: true } },
    } });
    return hasDealerEarnings(dealer);
  }
  if (!user.role || !companyProfitPartnerRoles.includes(user.role.name)) return false;
  return (await earningsPartners(db)).includes(user.id);
}
