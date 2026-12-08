CREATE TABLE `bulk_notification_deliveries` (
  `id` CHAR(36) NOT NULL,
  `draftId` CHAR(36) NOT NULL,
  `channel` VARCHAR(8) NOT NULL,
  `destinationToken` CHAR(64) NOT NULL,
  `userId` INT NOT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  `providerSid` VARCHAR(64) NULL,
  `errorCode` VARCHAR(48) NULL,
  `attemptedAt` DATETIME(3) NULL,
  `nextCheckAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `bulk_notification_delivery_destination_key` (`draftId`, `channel`, `destinationToken`),
  INDEX `bulk_notification_delivery_pending_idx` (`channel`, `status`, `createdAt`),
  INDEX `bulk_notification_delivery_quota_idx` (`channel`, `attemptedAt`),
  INDEX `bulk_notification_delivery_poll_idx` (`status`, `nextCheckAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `bulk_notification_delivery_draft_fk` FOREIGN KEY (`draftId`) REFERENCES `bulk_notification_drafts` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `bulk_notification_dispatch_slots` (
  `channel` VARCHAR(8) NOT NULL,
  `availableAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`channel`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
INSERT INTO `bulk_notification_dispatch_slots` (`channel`, `availableAt`) VALUES ('EMAIL','2000-01-01'),('SMS','2000-01-01');
