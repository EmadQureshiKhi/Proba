-- Approved steps a builder asks new testers to have. 0: everybody can join. It is no term of the testers who joined before.
ALTER TABLE campaign ADD COLUMN min_approved int NOT NULL DEFAULT 0 CHECK (min_approved BETWEEN 0 AND 100);
-- Proba's own practice campaigns, opened again whenever one ends (services/standing.ts): which of them this one is.
-- Steps done in several of the same kind count once in a tester's record.
ALTER TABLE campaign ADD COLUMN standing_key text;
CREATE UNIQUE INDEX campaign_standing_open ON campaign (standing_key) WHERE standing_key IS NOT NULL AND status IN ('draft', 'funding', 'live') AND deleted_at IS NULL;
