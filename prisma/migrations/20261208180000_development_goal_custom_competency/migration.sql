-- v2-07 (Mati 7.12.2026): a development goal's competency is picked from the cycle catalogue
-- (competency_id) OR typed by hand (competency_custom). The length limit and "one of the two is
-- required" live in src/domain/development-goal.ts (COMPETENCY_CUSTOM_MAX_LENGTH, COMPETENCY_REQUIRED);
-- existing rows only ever have competency_id, so nothing is backfilled.
ALTER TABLE "development_goal" ADD COLUMN "competency_custom" TEXT;

-- Never both. The goal schema refuses it with COMPETENCY_BOTH first; this stops a hand-written row
-- or an import bug.
ALTER TABLE "development_goal" ADD CONSTRAINT "development_goal_competency_one_source"
  CHECK ("competency_id" IS NULL OR "competency_custom" IS NULL);
