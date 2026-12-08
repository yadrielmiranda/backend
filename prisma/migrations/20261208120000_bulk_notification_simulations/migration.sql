CREATE TABLE `bulk_notification_labels` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(80) NOT NULL,
  `active` BOOLEAN NOT NULL DEFAULT true,
  `createdById` INTEGER NOT NULL,
  `updatedById` INTEGER NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `bulk_notification_labels_name_key` (`name`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `bulk_notification_drafts` (
  `id` CHAR(36) NOT NULL,
  `title` VARCHAR(160) NOT NULL,
  `purpose` VARCHAR(16) NULL,
  `labelId` INTEGER NULL,
  `audience` JSON NOT NULL,
  `content` JSON NOT NULL,
  `revision` INTEGER NOT NULL DEFAULT 1,
  `createdById` INTEGER NOT NULL,
  `updatedById` INTEGER NOT NULL,
  `confirmedById` INTEGER NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  `confirmedAt` DATETIME(3) NULL,
  `confirmedSummary` JSON NULL,
  PRIMARY KEY (`id`),
  INDEX `bulk_notification_drafts_confirmedAt_updatedAt_idx` (`confirmedAt`, `updatedAt`),
  CONSTRAINT `bulk_notification_drafts_labelId_fkey` FOREIGN KEY (`labelId`) REFERENCES `bulk_notification_labels` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `bulk_notification_reviews` (
  `id` CHAR(36) NOT NULL,
  `draftId` CHAR(36) NOT NULL,
  `revision` INTEGER NOT NULL,
  `reviewedById` INTEGER NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `summary` JSON NOT NULL,
  `tokenKey` CHAR(64) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `bulk_notification_reviews_draftId_key` (`draftId`),
  CONSTRAINT `bulk_notification_reviews_draftId_fkey` FOREIGN KEY (`draftId`) REFERENCES `bulk_notification_drafts` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `bulk_notification_recipients` (
  `reviewId` CHAR(36) NOT NULL,
  `channel` VARCHAR(8) NOT NULL,
  `destinationToken` CHAR(64) NOT NULL,
  `userId` INTEGER NOT NULL,
  `simulatedAt` DATETIME(3) NULL,
  PRIMARY KEY (`reviewId`, `channel`, `destinationToken`),
  CONSTRAINT `bulk_notification_recipients_reviewId_fkey` FOREIGN KEY (`reviewId`) REFERENCES `bulk_notification_reviews` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `bulk_notification_self_tests` (
  `actorId` INTEGER NOT NULL,
  `requestKey` CHAR(36) NOT NULL,
  `fingerprint` CHAR(64) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`actorId`, `requestKey`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `bulk_notification_photos` (
  `id` CHAR(36) NOT NULL,
  `bytes` MEDIUMBLOB NOT NULL,
  `createdById` INTEGER NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
