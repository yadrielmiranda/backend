-- Existing plans and frozen order terms retain their original material and installation split.
ALTER TABLE company_profit_plans
    ADD COLUMN materialImpactBps INTEGER NOT NULL DEFAULT 5000,
    ADD COLUMN authenticYadrielBps INTEGER NOT NULL DEFAULT 5000,
    ADD COLUMN installationImpactBps INTEGER NOT NULL DEFAULT 10000,
    ADD CONSTRAINT company_plan_percentages CHECK (materialImpactBps BETWEEN 0 AND 10000 AND authenticYadrielBps BETWEEN 0 AND 10000 AND installationImpactBps = 10000);

ALTER TABLE company_profit_orders
    ADD COLUMN materialImpactBps INTEGER NOT NULL DEFAULT 5000,
    ADD COLUMN authenticYadrielBps INTEGER NOT NULL DEFAULT 5000,
    ADD COLUMN installationImpactBps INTEGER NOT NULL DEFAULT 10000,
    ADD CONSTRAINT company_order_percentages CHECK (materialImpactBps BETWEEN 0 AND 10000 AND authenticYadrielBps BETWEEN 0 AND 10000 AND installationImpactBps = 10000);

CREATE TABLE company_profit_plan_lock (
    id INTEGER NOT NULL PRIMARY KEY
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
-- This mutex contains no plan, cutoff, account or activation flag.
INSERT INTO company_profit_plan_lock (id) VALUES (1);

CREATE TABLE company_profit_plan_drafts (
    id INTEGER NOT NULL AUTO_INCREMENT,
    revision INTEGER NOT NULL DEFAULT 1,
    yadrielUserId INTEGER NOT NULL,
    anthonyUserId INTEGER NOT NULL,
    materialImpactBps INTEGER NOT NULL DEFAULT 5000,
    authenticYadrielBps INTEGER NOT NULL DEFAULT 5000,
    installationImpactBps INTEGER NOT NULL DEFAULT 10000,
    publishedPlanId INTEGER NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updatedAt DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE INDEX company_profit_plan_drafts_publishedPlanId_key (publishedPlanId),
    CONSTRAINT company_draft_percentages CHECK (materialImpactBps BETWEEN 0 AND 10000 AND authenticYadrielBps BETWEEN 0 AND 10000 AND installationImpactBps = 10000),
    CONSTRAINT company_profit_plan_drafts_yadrielUserId_fkey FOREIGN KEY (yadrielUserId) REFERENCES `User`(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT company_profit_plan_drafts_anthonyUserId_fkey FOREIGN KEY (anthonyUserId) REFERENCES `User`(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT company_profit_plan_drafts_publishedPlanId_fkey FOREIGN KEY (publishedPlanId) REFERENCES company_profit_plans(id) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE company_profit_plan_actions (
    id INTEGER NOT NULL AUTO_INCREMENT,
    requestKey CHAR(36) NOT NULL,
    action VARCHAR(20) NOT NULL,
    actorId INTEGER NOT NULL,
    draftId INTEGER NOT NULL,
    planId INTEGER NULL,
    payload JSON NOT NULL,
    result JSON NOT NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE INDEX company_profit_plan_actions_requestKey_key (requestKey),
    INDEX company_profit_plan_actions_draftId_id_idx (draftId, id),
    CONSTRAINT company_profit_plan_actions_actorId_fkey FOREIGN KEY (actorId) REFERENCES `User`(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT company_profit_plan_actions_draftId_fkey FOREIGN KEY (draftId) REFERENCES company_profit_plan_drafts(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT company_profit_plan_actions_planId_fkey FOREIGN KEY (planId) REFERENCES company_profit_plans(id) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
