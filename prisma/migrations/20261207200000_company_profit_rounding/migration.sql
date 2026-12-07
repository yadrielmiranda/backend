-- Do not update accounting rows. These three tables hold the independent rounding decisions.
CREATE TABLE company_profit_rounding_state (
    scope VARCHAR(80) NOT NULL PRIMARY KEY,
    newBias BIGINT NOT NULL DEFAULT 0,
    historicalBias BIGINT NOT NULL DEFAULT 0,
    historyReliable BOOLEAN NOT NULL DEFAULT TRUE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE company_profit_rounding_captures (
    stripeChargeId VARCHAR(255) NOT NULL PRIMARY KEY,
    materialBefore BIGINT NOT NULL DEFAULT 0,
    authenticBefore BIGINT NOT NULL DEFAULT 0,
    oldMaterial BIGINT NOT NULL DEFAULT 0,
    oldImpact BIGINT NOT NULL DEFAULT 0,
    oldAuthentic BIGINT NOT NULL DEFAULT 0,
    oldYadriel BIGINT NOT NULL DEFAULT 0,
    oldMaterialHigh BIGINT NOT NULL DEFAULT 0,
    oldMaterialLow BIGINT NOT NULL DEFAULT 0,
    oldAuthenticHigh BIGINT NOT NULL DEFAULT 0,
    oldAuthenticLow BIGINT NOT NULL DEFAULT 0,
    outerPrefixKnown BOOLEAN NOT NULL DEFAULT FALSE,
    innerPrefixKnown BOOLEAN NOT NULL DEFAULT FALSE,
    outerLots JSON NULL,
    innerLots JSON NULL,
    CONSTRAINT company_rounding_capture_fkey FOREIGN KEY (stripeChargeId)
        REFERENCES company_profit_captures(stripeChargeId) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE company_profit_expense_rounding (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    nextBeneficiary ENUM('YADRIEL','ANTHONY') NOT NULL,
    CONSTRAINT company_profit_expense_rounding_singleton CHECK (id = 1)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Define temporary work tables before the data transaction, including on hosts with GTID
-- consistency enforcement. Pricing journals and snapshots below share one transactional view.
CREATE TEMPORARY TABLE profit_rounding_journal_checks (
    stripeChargeId VARCHAR(255) NOT NULL PRIMARY KEY, outerJournal BOOLEAN NOT NULL, innerJournal BOOLEAN NOT NULL
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE TEMPORARY TABLE profit_rounding_prefixes (
    stripeChargeId VARCHAR(255) NOT NULL, shareLevel TINYINT NOT NULL, opening BIGINT NOT NULL,
    highAmount BIGINT NOT NULL, lowAmount BIGINT NOT NULL,
    fits BOOLEAN NOT NULL, sameCurve BOOLEAN NOT NULL, PRIMARY KEY (stripeChargeId, shareLevel)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE TEMPORARY TABLE profit_rounding_openings (
    stripeChargeId VARCHAR(255) NOT NULL PRIMARY KEY, materialBefore BIGINT, authenticBefore BIGINT,
    materialHigh BIGINT, materialLow BIGINT, authenticHigh BIGINT, authenticLow BIGINT,
    outerFits BOOLEAN, innerFits BOOLEAN, outerCurve BOOLEAN, innerCurve BOOLEAN
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

SET TRANSACTION ISOLATION LEVEL REPEATABLE READ;
START TRANSACTION WITH CONSISTENT SNAPSHOT;

-- Entry IDs order the old writer's revisions within one estimate: it held the estimate
-- lock, processed captures in effective order, and inserted each delta before moving on.
-- A predecessor with a missing journal makes the opening basis unprovable for later
-- captures too. Snapshot the evidence without editing the earlier accounting tables.
INSERT INTO profit_rounding_journal_checks (stripeChargeId, outerJournal, innerJournal)
WITH checked AS (
    SELECT c.estimateId, c.effectiveAt, c.stripeChargeId,
           COUNT(e.id) = c.revision
             AND (c.revision = 0 OR (MIN(e.revision) = 1 AND MAX(e.revision) = c.revision)) AS complete,
           c.material = c.impactPlus - c.installation + c.yadriel + c.anthony
             AND COALESCE(MIN(e.material = e.impactPlus - e.installation + e.yadriel + e.anthony), TRUE) AS conserved,
           COALESCE(SUM(e.material), 0) = c.material AS materialMatches,
           COALESCE(SUM(e.impactPlus - e.installation), 0) = c.impactPlus - c.installation AS impactMatches,
           COALESCE(SUM(e.yadriel + e.anthony), 0) = c.yadriel + c.anthony AS authenticMatches,
           COALESCE(SUM(e.yadriel), 0) = c.yadriel AND COALESCE(SUM(e.anthony), 0) = c.anthony AS peopleMatch
    FROM company_profit_captures c JOIN company_profit_orders o ON o.estimateId = c.estimateId
    LEFT JOIN company_profit_entries e ON e.stripeChargeId = c.stripeChargeId
    WHERE o.materialImpactBps = 5000 OR o.authenticYadrielBps = 5000
    GROUP BY c.stripeChargeId, c.estimateId, c.effectiveAt, c.revision,
             c.material, c.impactPlus, c.installation, c.yadriel, c.anthony
), prefixed AS (
    SELECT checked.*, COALESCE(MIN(complete AND materialMatches) OVER (PARTITION BY estimateId
           ORDER BY effectiveAt, stripeChargeId ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), TRUE) AS priorMaterialKnown
    FROM checked
)
SELECT stripeChargeId, priorMaterialKnown AND complete AND conserved AND materialMatches AND impactMatches AND authenticMatches,
       priorMaterialKnown AND complete AND conserved AND authenticMatches AND peopleMatch
FROM prefixed;

-- A later refund on A may change its material from 1 to 0 after B was recognized.
-- An even B may still show the same totals with either opening, but a partial return
-- would remove a different person's cent. Rebuild the opening at B's economic entry ID.
INSERT INTO profit_rounding_prefixes (stripeChargeId, shareLevel, opening, highAmount, lowAmount, fits, sameCurve)
WITH entries AS (
    SELECT c.estimateId, c.effectiveAt, c.stripeChargeId, e.id AS entryId, o.materialImpactBps, o.authenticYadrielBps,
           (e.material <> 0 OR e.impactPlus <> e.installation) AS outerChanged,
           (e.yadriel <> 0 OR e.anthony <> 0) AS innerChanged,
           SUM(e.material) OVER revisions * 100 AS material,
           SUM(e.impactPlus - e.installation) OVER revisions * 100 AS impact,
           SUM(e.yadriel + e.anthony) OVER revisions * 100 AS authentic,
           SUM(e.yadriel) OVER revisions * 100 AS yadriel
    FROM company_profit_captures c JOIN company_profit_orders o ON o.estimateId = c.estimateId
    JOIN company_profit_entries e ON e.stripeChargeId = c.stripeChargeId
    WHERE (o.materialImpactBps = 5000 OR o.authenticYadrielBps = 5000)
      AND (e.material <> 0 OR e.impactPlus <> e.installation OR e.yadriel <> 0 OR e.anthony <> 0)
    WINDOW revisions AS (PARTITION BY c.stripeChargeId ORDER BY e.revision ROWS UNBOUNDED PRECEDING)
), openings AS (
    SELECT j.*, COALESCE((
        SELECT SUM(pe.material) * 100 FROM company_profit_captures p
        JOIN company_profit_entries pe ON pe.stripeChargeId = p.stripeChargeId
        WHERE p.estimateId = j.estimateId AND pe.id < j.entryId AND
              (p.effectiveAt < j.effectiveAt OR (p.effectiveAt = j.effectiveAt AND p.stripeChargeId < j.stripeChargeId))
    ), 0) AS materialBefore
    FROM entries j
), levels AS (
    SELECT stripeChargeId, 1 AS shareLevel, materialBefore AS opening, material AS amount, impact AS firstShare,
           materialImpactBps AS bps FROM openings WHERE outerChanged
    UNION ALL
    SELECT stripeChargeId, 2, materialBefore - ROUND(materialBefore * materialImpactBps / 10000),
           authentic, yadriel, authenticYadrielBps FROM openings WHERE innerChanged
)
SELECT stripeChargeId, shareLevel, MIN(opening) AS opening, GREATEST(MAX(amount), 0), LEAST(MIN(amount), 0),
       MIN(firstShare = ROUND((opening + amount) * bps / 10000) - ROUND(opening * bps / 10000)) AS fits,
       -- Equal offsets reproduce the entire original curve, including signed zero crossings.
       -- In a single sign range equivalent percentage phases reproduce the same prefixes too.
       MIN(opening) = MAX(opening) OR (
           ((MIN(opening) >= 0 AND MIN(amount) >= 0) OR (MAX(opening) <= 0 AND MAX(amount) <= 0))
           AND MIN(MOD(opening * bps, 10000)) = MAX(MOD(opening * bps, 10000))
       ) AS sameCurve
FROM levels GROUP BY stripeChargeId, shareLevel;

-- Pivot the two independently checked levels once for MySQL temporary-table reuse.
INSERT INTO profit_rounding_openings (stripeChargeId, materialBefore, authenticBefore, materialHigh, materialLow,
                                      authenticHigh, authenticLow, outerFits, innerFits, outerCurve, innerCurve)
SELECT stripeChargeId,
       MAX(CASE WHEN shareLevel = 1 THEN opening END) AS materialBefore,
       MAX(CASE WHEN shareLevel = 2 THEN opening END) AS authenticBefore,
       MAX(CASE WHEN shareLevel = 1 THEN highAmount END) AS materialHigh,
       MAX(CASE WHEN shareLevel = 1 THEN lowAmount END) AS materialLow,
       MAX(CASE WHEN shareLevel = 2 THEN highAmount END) AS authenticHigh,
       MAX(CASE WHEN shareLevel = 2 THEN lowAmount END) AS authenticLow,
       MAX(CASE WHEN shareLevel = 1 THEN fits END) AS outerFits,
       MAX(CASE WHEN shareLevel = 2 THEN fits END) AS innerFits,
       MAX(CASE WHEN shareLevel = 1 THEN sameCurve END) AS outerCurve,
       MAX(CASE WHEN shareLevel = 2 THEN sameCurve END) AS innerCurve
FROM profit_rounding_prefixes GROUP BY stripeChargeId;

INSERT INTO company_profit_rounding_captures
    (stripeChargeId, materialBefore, authenticBefore, oldMaterial, oldImpact, oldAuthentic, oldYadriel,
     oldMaterialHigh, oldMaterialLow, oldAuthenticHigh, oldAuthenticLow,
     outerPrefixKnown, innerPrefixKnown)
SELECT c.stripeChargeId, COALESCE(p.materialBefore, 0), COALESCE(p.authenticBefore, 0),
       c.material * 100, (c.impactPlus - c.installation) * 100, (c.yadriel + c.anthony) * 100, c.yadriel * 100,
       -- These are observed extents, not proof of ownership. With an unverified curve
       -- they identify retired historical cents that require review before reactivation.
       GREATEST(COALESCE(p.materialHigh, 0), c.material * 100),
       LEAST(COALESCE(p.materialLow, 0), c.material * 100),
       GREATEST(COALESCE(p.authenticHigh, 0), (c.yadriel + c.anthony) * 100),
       LEAST(COALESCE(p.authenticLow, 0), (c.yadriel + c.anthony) * 100),
       j.outerJournal AND COALESCE(p.outerFits AND p.outerCurve, c.material = 0 AND c.impactPlus = c.installation),
       j.innerJournal AND COALESCE(p.innerFits AND p.innerCurve, c.yadriel = 0 AND c.anthony = 0)
FROM company_profit_captures c JOIN profit_rounding_journal_checks j USING (stripeChargeId)
LEFT JOIN profit_rounding_openings p USING (stripeChargeId);

INSERT INTO company_profit_rounding_state (scope, historicalBias, historyReliable)
SELECT CONCAT('AUTHENTIC:', o.yadrielUserId, ':', o.anthonyUserId),
       SUM(r.oldYadriel - (r.oldAuthentic - r.oldYadriel)),
       MIN(j.innerJournal AND COALESCE(p.innerFits, TRUE))
FROM company_profit_rounding_captures r JOIN company_profit_captures c USING (stripeChargeId)
JOIN profit_rounding_journal_checks j USING (stripeChargeId) LEFT JOIN profit_rounding_openings p USING (stripeChargeId)
JOIN company_profit_orders o ON o.estimateId = c.estimateId
WHERE o.authenticYadrielBps = 5000 GROUP BY o.yadrielUserId, o.anthonyUserId;

INSERT INTO company_profit_rounding_state (scope, historicalBias, historyReliable)
SELECT 'MATERIAL', COALESCE(SUM(r.oldImpact - r.oldAuthentic), 0),
       COALESCE(MIN(j.outerJournal AND COALESCE(p.outerFits, TRUE)), TRUE)
FROM company_profit_rounding_captures r JOIN company_profit_captures c USING (stripeChargeId)
JOIN profit_rounding_journal_checks j USING (stripeChargeId) LEFT JOIN profit_rounding_openings p USING (stripeChargeId)
JOIN company_profit_orders o ON o.estimateId = c.estimateId WHERE o.materialImpactBps = 5000;

INSERT INTO company_profit_expense_rounding (id, nextBeneficiary) VALUES (1, 'YADRIEL');
COMMIT;
DROP TEMPORARY TABLE profit_rounding_openings, profit_rounding_prefixes, profit_rounding_journal_checks;
