import { InstallationJobStatus, PaymentType } from '@prisma/client';

export function resolveNextPaymentRequest(estimate: {
  status: { name: string };
  order: {
    extraCharges: Array<{ sequence: number }>;
    deliveries: Array<{ sequence: number }>;
  } | null;
  installationJob: {
    status: InstallationJobStatus;
  } | null;
}): { type: PaymentType; sequence?: number } | null {
  const job =
    estimate.installationJob?.status === InstallationJobStatus.CANCELED
      ? null
      : estimate.installationJob;

  if (!job && !estimate.order && estimate.status.name === 'Active') {
    return { type: PaymentType.MATERIAL };
  }

  if (job?.status === InstallationJobStatus.DEPOSIT_PAYMENT_PENDING) {
    return { type: PaymentType.INSTALLATION_DEPOSIT };
  }
  if (job?.status === InstallationJobStatus.PERMIT_PAYMENT_PENDING) {
    return { type: PaymentType.PERMIT };
  }
  if (job?.status === InstallationJobStatus.MATERIAL_PAYMENT_PENDING) {
    return { type: PaymentType.MATERIAL };
  }
  if (job?.status === InstallationJobStatus.INSTALLATION_PAYMENT_PENDING) {
    return { type: PaymentType.INSTALLATION };
  }

  const delivery = estimate.order?.deliveries[0];
  if (delivery) {
    return { type: PaymentType.DELIVERY, sequence: delivery.sequence };
  }
  const extraCharge = estimate.order?.extraCharges[0];
  return extraCharge
    ? { type: PaymentType.EXTRA, sequence: extraCharge.sequence }
    : null;
}

export function publicPaymentTitle(type: PaymentType, sequence: number) {
  if (type === PaymentType.INSTALLATION_DEPOSIT) {
    return 'Installation deposit';
  }
  if (type === PaymentType.PERMIT) return 'Permit Fee';
  if (type === PaymentType.MATERIAL) return 'Material payment';
  if (type === PaymentType.INSTALLATION) return 'Installation balance';
  if (type === PaymentType.DELIVERY) return `Delivery #${sequence}`;
  return `Extra charge #${sequence}`;
}
