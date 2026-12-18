import type { AuthUser } from '@/auth/types/auth-user.type';
import { isPrivileged } from '@/auth/utils/is-privileged';
import { netInstallationDeposit, type AccountedPayment } from '@/payments/payment-accounting';
import { installationPaymentCredits } from './checkout-payment-context';

type VisibleJob = {
  payments: (AccountedPayment & { type: string })[];
  canCancelPaidInstallation?: boolean;
  paidInstallationCancellationBlock?: string | null;
};

// Use the viewer's filtered payments. Credits count toward the installation,
// but only net deposit principal can be retained for remeasurement.
export function buildInstallationDepositSummary(job: VisibleJob, viewer?: AuthUser) {
  const credited = job.payments.filter(p => p.status === 'PAID' || p.netPaidBaseAmount != null);
  const { deposit, installation } = installationPaymentCredits(credited);
  const netDeposit = netInstallationDeposit(job.payments);
  const staff = isPrivileged(viewer);
  return {
    // This display guard only narrows the existing workflow permission.
    canCancelPaidInstallation: staff && job.canCancelPaidInstallation === true &&
      !job.paidInstallationCancellationBlock && deposit.gt(0) && installation.isZero(),
    depositSummary: {
      hasDepositCredit: deposit.gt(0),
      hasNetDeposit: netDeposit.gt(0),
      ...(staff && {
        netDeposit: netDeposit.toFixed(2),
        depositCredited: deposit.toFixed(2),
        installationCredited: installation.toFixed(2),
      }),
    },
  };
}
