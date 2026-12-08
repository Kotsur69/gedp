-- v2-06 (decision D6): a performance goal runs from a start date to its due date, both inside the
-- cycle year (checked in src/domain/performance-goal.ts). due_date stays the end date; no rename.
-- Nothing is backfilled: a null start_date reads as "from the start of the cycle".
ALTER TABLE "performance_goal" ADD COLUMN "start_date" DATE;

-- The range cannot run backwards. The goal schema refuses it with DATE_RANGE_INVALID first; this
-- only stops a hand-written row or an import bug.
ALTER TABLE "performance_goal" ADD CONSTRAINT "performance_goal_date_range"
  CHECK ("start_date" IS NULL OR "due_date" IS NULL OR "start_date" <= "due_date");
