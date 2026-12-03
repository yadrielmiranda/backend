import { BadRequestException } from '@nestjs/common';
import type { AuthUser } from '@/auth/types/auth-user.type';

type ReportEstimate = {
  idUser?: number;
  user?: { id?: number; parentDealerId?: number | null; role?: { name?: string } };
};

// Access is checked for the signed-in user. Only the private report presentation
// uses the estimate owner's current identity and parent, just as their login would.
export function dealerReportViewer(estimate: ReportEstimate, actor: AuthUser): AuthUser {
  if (actor?.role?.name !== 'admin') return actor;
  const owner = estimate?.user;
  if (owner?.role?.name !== 'dealer' || !Number.isInteger(owner.id) || owner.id !== estimate.idUser) {
    throw new BadRequestException('Dealer reports are only available for dealer estimates.');
  }
  return { id: owner.id, role: { name: 'dealer' }, parentDealerId: owner.parentDealerId };
}
