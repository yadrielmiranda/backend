CREATE TABLE `installation_deposit_references` (
  `jobId` INTEGER NOT NULL,
  `paymentId` INTEGER NOT NULL,
  `snapshot` JSON NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`jobId`),
  CONSTRAINT `installation_deposit_references_jobId_fkey` FOREIGN KEY (`jobId`)
    REFERENCES `installation_jobs` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
