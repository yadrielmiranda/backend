-- CreateTable
CREATE TABLE `company_profit_plans` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `version` INTEGER NOT NULL,
    `ruleVersion` INTEGER NOT NULL DEFAULT 1,
    `effectiveAt` DATETIME(3) NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT false,
    `validatedAt` DATETIME(3) NULL,
    `retiredAt` DATETIME(3) NULL,
    `yadrielUserId` INTEGER NULL,
    `anthonyUserId` INTEGER NULL,

    UNIQUE INDEX `company_profit_plans_version_key`(`version`),
    INDEX `company_profit_plans_enabled_effectiveAt_idx`(`enabled`, `effectiveAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `company_profit_orders` (
    `estimateId` INTEGER NOT NULL,
    `planId` INTEGER NOT NULL,
    `planVersion` INTEGER NOT NULL,
    `ruleVersion` INTEGER NOT NULL DEFAULT 1,
    `effectiveAt` DATETIME(3) NOT NULL,
    `yadrielUserId` INTEGER NOT NULL,
    `anthonyUserId` INTEGER NOT NULL,
    `dealerUserId` INTEGER NULL,
    `subdealerUserId` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`estimateId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `company_profit_captures` (
    `stripeChargeId` VARCHAR(255) NOT NULL,
    `estimateId` INTEGER NOT NULL,
    `effectiveAt` DATETIME(3) NOT NULL,
    `revision` INTEGER NOT NULL DEFAULT 0,
    `status` VARCHAR(20) NOT NULL DEFAULT 'PROVISIONAL',
    `reason` VARCHAR(255) NULL,
    `material` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    `installation` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    `impactPlus` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    `yadriel` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    `anthony` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    `dealer` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    `subdealer` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    `evidence` JSON NULL,

    INDEX `company_profit_captures_estimateId_effectiveAt_idx`(`estimateId`, `effectiveAt`),
    PRIMARY KEY (`stripeChargeId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `company_profit_entries` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `stripeChargeId` VARCHAR(255) NOT NULL,
    `revision` INTEGER NOT NULL,
    `kind` VARCHAR(20) NOT NULL,
    `material` DECIMAL(15, 2) NOT NULL,
    `installation` DECIMAL(15, 2) NOT NULL,
    `impactPlus` DECIMAL(15, 2) NOT NULL,
    `yadriel` DECIMAL(15, 2) NOT NULL,
    `anthony` DECIMAL(15, 2) NOT NULL,
    `dealer` DECIMAL(15, 2) NOT NULL,
    `subdealer` DECIMAL(15, 2) NOT NULL,
    `evidence` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `company_profit_entries_stripeChargeId_revision_key`(`stripeChargeId`, `revision`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `company_profit_payouts` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `requestKey` VARCHAR(80) NOT NULL,
    `beneficiary` ENUM('DEALER', 'IMPACT_PLUS', 'YADRIEL', 'ANTHONY') NOT NULL,
    `userId` INTEGER NULL,
    `amount` DECIMAL(15, 2) NOT NULL,
    `reference` VARCHAR(150) NOT NULL,
    `recordedById` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `company_profit_payouts_requestKey_key`(`requestKey`),
    INDEX `company_profit_payouts_beneficiary_userId_idx`(`beneficiary`, `userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `company_profit_plans` ADD CONSTRAINT `company_profit_plans_yadrielUserId_fkey` FOREIGN KEY (`yadrielUserId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_plans` ADD CONSTRAINT `company_profit_plans_anthonyUserId_fkey` FOREIGN KEY (`anthonyUserId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_orders` ADD CONSTRAINT `company_profit_orders_estimateId_fkey` FOREIGN KEY (`estimateId`) REFERENCES `Estimate`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_orders` ADD CONSTRAINT `company_profit_orders_planId_fkey` FOREIGN KEY (`planId`) REFERENCES `company_profit_plans`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_orders` ADD CONSTRAINT `company_profit_orders_yadrielUserId_fkey` FOREIGN KEY (`yadrielUserId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_orders` ADD CONSTRAINT `company_profit_orders_anthonyUserId_fkey` FOREIGN KEY (`anthonyUserId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_orders` ADD CONSTRAINT `company_profit_orders_dealerUserId_fkey` FOREIGN KEY (`dealerUserId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_orders` ADD CONSTRAINT `company_profit_orders_subdealerUserId_fkey` FOREIGN KEY (`subdealerUserId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_captures` ADD CONSTRAINT `company_profit_captures_estimateId_fkey` FOREIGN KEY (`estimateId`) REFERENCES `company_profit_orders`(`estimateId`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_entries` ADD CONSTRAINT `company_profit_entries_stripeChargeId_fkey` FOREIGN KEY (`stripeChargeId`) REFERENCES `company_profit_captures`(`stripeChargeId`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_payouts` ADD CONSTRAINT `company_profit_payouts_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `company_profit_payouts` ADD CONSTRAINT `company_profit_payouts_recordedById_fkey` FOREIGN KEY (`recordedById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

