-- Keep the existing plans, receipts, earnings and both previous migrations intact.
CREATE TABLE company_profit_enrollment (
    id INTEGER NOT NULL PRIMARY KEY,
    cutoffAt DATETIME(3) NOT NULL,
    firstConfirmedPlanId INTEGER NULL,
    reviewAfterEstimateId INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT company_profit_enrollment_singleton CHECK (id = 1),
    CONSTRAINT company_profit_enrollment_firstConfirmedPlanId_fkey
        FOREIGN KEY (firstConfirmedPlanId) REFERENCES company_profit_plans(id) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE company_profit_pending_captures (
    stripeChargeId VARCHAR(255) NOT NULL PRIMARY KEY,
    estimateId INTEGER NOT NULL,
    effectiveAt DATETIME(3) NOT NULL,
    INDEX company_profit_pending_captures_estimateId_effectiveAt_idx (estimateId, effectiveAt),
    CONSTRAINT company_profit_pending_captures_estimateId_fkey
        FOREIGN KEY (estimateId) REFERENCES Estimate(id) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE INDEX payment_receipts_paidAt_stripeChargeId_idx ON payment_receipts (paidAt, stripeChargeId);
CREATE INDEX payments_paidAt_idx ON payments (paidAt);

CREATE TABLE company_profit_receipt_reviews (
    receiptId INTEGER NOT NULL PRIMARY KEY,
    stripeChargeId VARCHAR(255) NULL,
    recordedChargeAt DATETIME(3) NULL,
    reason VARCHAR(255) NOT NULL,
    observedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT company_profit_receipt_reviews_receiptId_fkey
        FOREIGN KEY (receiptId) REFERENCES payment_receipts(id) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Keep this observation even when an installment is later reopened or changes Stripe reference.
CREATE TABLE company_profit_unverified_payments (
    paymentId INTEGER NOT NULL,
    stripeReference VARCHAR(255) NOT NULL,
    estimateId INTEGER NOT NULL,
    recordedPaidAt DATETIME(3) NOT NULL,
    observedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (paymentId, stripeReference),
    INDEX company_profit_unverified_payments_observedAt_paymentId_idx (observedAt, paymentId)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Inclusive from midnight in Miami, 7 December 2026. A DATETIME literal stores the agreed
-- UTC instant independently of session time zone and when this migration is actually run.
INSERT INTO company_profit_enrollment (id, cutoffAt) VALUES (1, '2026-12-07 05:00:00.000');
