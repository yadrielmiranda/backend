import { DeliveryStatus, DeliveryType, type InstallationJob, type OrderDelivery } from '@prisma/client';
import { isInstallationCanceled } from '@/installation/installation-flow-policy';

// Only this charge requires the installation appointment to fulfill the delivery.
// A separate pre-delivery retains its own scheduling and payment rules.
export function requiresInstallationDeliveryReview(
  delivery: Pick<OrderDelivery, 'type' | 'status' | 'canceledAt'> | null | undefined,
  job: Pick<InstallationJob, 'status' | 'canceledAt'> | null,
) {
  return delivery?.type === DeliveryType.INSTALLATION_OVERRIDE &&
    (!job || isInstallationCanceled(job) || delivery.status === DeliveryStatus.CANCELED || delivery.canceledAt != null);
}
