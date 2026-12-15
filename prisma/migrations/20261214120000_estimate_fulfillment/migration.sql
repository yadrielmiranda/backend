CREATE TABLE `estimate_fulfillments` (
  `estimateId` INT NOT NULL,
  `orderId` INT NULL,
  `choice` ENUM('PICKUP','DELIVERY','INSTALLATION') NOT NULL,
  `quote` JSON NULL,
  `revision` CHAR(36) NOT NULL,
  `acceptedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `acceptedById` INT NOT NULL,
  PRIMARY KEY (`estimateId`),
  UNIQUE INDEX `estimate_fulfillments_orderId_key` (`orderId`),
  CONSTRAINT `estimate_fulfillments_estimateId_fkey` FOREIGN KEY (`estimateId`) REFERENCES `Estimate` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `estimate_fulfillments_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `Order` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
