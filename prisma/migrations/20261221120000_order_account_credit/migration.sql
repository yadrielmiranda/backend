-- AlterTable
ALTER TABLE `payments` ADD COLUMN `creditApplied` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `creditReserved` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `creditTransferred` DECIMAL(12, 2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `payment_refunds` MODIFY `stripeChargeId` VARCHAR(255) NULL,
    MODIFY `stripePaymentIntentId` VARCHAR(255) NULL;

-- CreateTable
CREATE TABLE `credit_lots` (
    `id` CHAR(36) NOT NULL,
    `accountId` INTEGER NOT NULL,
    `estimateId` INTEGER NOT NULL,
    `receiptId` INTEGER NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `available` DECIMAL(12, 2) NOT NULL,
    `returned` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `frozen` BOOLEAN NOT NULL DEFAULT false,
    `actorId` INTEGER NOT NULL,
    `reason` VARCHAR(500) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `credit_lots_accountId_createdAt_idx`(`accountId`, `createdAt`),
    INDEX `credit_lots_estimateId_idx`(`estimateId`),
    INDEX `credit_lots_receiptId_idx`(`receiptId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `credit_uses` (
    `id` CHAR(36) NOT NULL,
    `lotId` CHAR(36) NOT NULL,
    `estimateId` INTEGER NOT NULL,
    `paymentId` INTEGER NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `status` VARCHAR(20) NOT NULL,
    `stripeSessionId` VARCHAR(255) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `credit_uses_paymentId_status_idx`(`paymentId`, `status`),
    INDEX `credit_uses_estimateId_idx`(`estimateId`),
    INDEX `credit_uses_lotId_idx`(`lotId`),
    INDEX `credit_uses_stripeSessionId_idx`(`stripeSessionId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `credit_restorations` (
    `id` CHAR(36) NOT NULL,
    `useId` CHAR(36) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `actorId` INTEGER NOT NULL,
    `reason` VARCHAR(500) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `credit_restorations_useId_idx`(`useId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `credit_refund_requests` (
    `id` CHAR(36) NOT NULL,
    `operationId` CHAR(36) NOT NULL,
    `estimateId` INTEGER NOT NULL,
    `receiptId` INTEGER NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `actorId` INTEGER NOT NULL,
    `reason` VARCHAR(500) NOT NULL,
    `lotId` CHAR(36) NULL,
    `status` VARCHAR(20) NOT NULL,
    `stripeRefundId` VARCHAR(255) NULL,
    `manualReference` VARCHAR(500) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `credit_refund_requests_stripeRefundId_key`(`stripeRefundId`),
    INDEX `credit_refund_requests_operationId_idx`(`operationId`),
    INDEX `credit_refund_requests_estimateId_status_idx`(`estimateId`, `status`),
    INDEX `credit_refund_requests_receiptId_idx`(`receiptId`),
    INDEX `credit_refund_requests_lotId_idx`(`lotId`),
    INDEX `credit_refund_requests_status_updatedAt_idx`(`status`, `updatedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `credit_lots` ADD CONSTRAINT `credit_lots_accountId_fkey` FOREIGN KEY (`accountId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `credit_lots` ADD CONSTRAINT `credit_lots_estimateId_fkey` FOREIGN KEY (`estimateId`) REFERENCES `Estimate`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `credit_lots` ADD CONSTRAINT `credit_lots_receiptId_fkey` FOREIGN KEY (`receiptId`) REFERENCES `payment_receipts`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `credit_uses` ADD CONSTRAINT `credit_uses_lotId_fkey` FOREIGN KEY (`lotId`) REFERENCES `credit_lots`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `credit_uses` ADD CONSTRAINT `credit_uses_estimateId_fkey` FOREIGN KEY (`estimateId`) REFERENCES `Estimate`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `credit_uses` ADD CONSTRAINT `credit_uses_paymentId_fkey` FOREIGN KEY (`paymentId`) REFERENCES `payments`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `credit_restorations` ADD CONSTRAINT `credit_restorations_useId_fkey` FOREIGN KEY (`useId`) REFERENCES `credit_uses`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `credit_refund_requests` ADD CONSTRAINT `credit_refund_requests_estimateId_fkey` FOREIGN KEY (`estimateId`) REFERENCES `Estimate`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `credit_refund_requests` ADD CONSTRAINT `credit_refund_requests_receiptId_fkey` FOREIGN KEY (`receiptId`) REFERENCES `payment_receipts`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `credit_refund_requests` ADD CONSTRAINT `credit_refund_requests_lotId_fkey` FOREIGN KEY (`lotId`) REFERENCES `credit_lots`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
