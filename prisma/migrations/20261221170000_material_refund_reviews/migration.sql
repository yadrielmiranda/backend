-- Only confirmed refunds of delivered material sales enter this table.
CREATE TABLE `material_refund_reviews` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `paymentId` INTEGER NOT NULL,
    `stripeRefundId` VARCHAR(255) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `refundedAt` DATETIME(3) NOT NULL,
    `decision` VARCHAR(20) NULL,
    `reductionAmount` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `reviewedAt` DATETIME(3) NULL,
    `reviewedById` INTEGER NULL,
    `note` VARCHAR(1000) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `material_refund_reviews_stripeRefundId_key`(`stripeRefundId`),
    INDEX `material_refund_reviews_paymentId_idx`(`paymentId`),
    PRIMARY KEY (`id`),
    CONSTRAINT `material_refund_reviews_paymentId_fkey` FOREIGN KEY (`paymentId`)
      REFERENCES `material_payments`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
