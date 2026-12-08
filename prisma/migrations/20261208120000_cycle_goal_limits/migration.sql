-- v2-05 (decision D8, Q-03): per-cycle limits HR sets in the cycle panel.
--   max_performance_goals / max_development_goals: at most this many goals in the plan; NULL = no limit.
--   min_goal_weight: every performance goal in the plan weighs at least this much; 0 = no minimum
--   beyond the 1-100 range of performance_goal.weight.
ALTER TABLE "cycle"
  ADD COLUMN "max_performance_goals" INTEGER,
  ADD COLUMN "max_development_goals" INTEGER,
  ADD COLUMN "min_goal_weight" INTEGER NOT NULL DEFAULT 0;

-- A maximum below the minimum could never be met.
ALTER TABLE "cycle" ADD CONSTRAINT "cycle_max_goals_not_below_min"
  CHECK (
    ("max_performance_goals" IS NULL OR "max_performance_goals" >= "min_performance_goals")
    AND ("max_development_goals" IS NULL OR "max_development_goals" >= "min_development_goals")
  );

ALTER TABLE "cycle" ADD CONSTRAINT "cycle_min_goal_weight_range"
  CHECK ("min_goal_weight" BETWEEN 0 AND 100);

-- The required minimum of goals, each at the smallest weight it may have (the cycle minimum, never
-- below 1: performance_goal.weight is 1-100), must fit in the required weight sum; and when a
-- maximum is set, that many goals at 100% each must be able to reach it. Otherwise no plan could
-- ever close. src/domain/cycle-config.ts (goalLimitIssues) refuses these and the remaining
-- unreachable combinations with a message before they get here. bigint: no int4 overflow on a
-- hand-written row.
ALTER TABLE "cycle" ADD CONSTRAINT "cycle_min_goal_weight_reachable"
  CHECK (GREATEST(1, "min_goal_weight")::bigint * "min_performance_goals" <= "required_weight_sum");

ALTER TABLE "cycle" ADD CONSTRAINT "cycle_max_goals_reach_weight_sum"
  CHECK ("max_performance_goals" IS NULL OR "max_performance_goals"::bigint * 100 >= "required_weight_sum");

-- RPT-12: the Power BI completeness flags follow the app's closing conditions (closing-conditions.ts),
-- which now include "at most max_*_goals in the plan" when HR set a maximum. Same columns, same
-- order, so CREATE OR REPLACE keeps the view's grants to gedp_bi.
CREATE OR REPLACE VIEW bi.document_completeness AS
WITH perf AS (
  SELECT document_id, count(*) AS goals_in_plan, COALESCE(sum(weight), 0) AS weight_sum
  FROM public.performance_goal
  WHERE state = 'W_PLANIE'
  GROUP BY document_id
),
dev AS (
  SELECT document_id, count(*) AS goals_in_plan
  FROM public.development_goal
  WHERE state = 'W_PLANIE'
  GROUP BY document_id
),
grp AS (
  SELECT
    d.id AS document_id,
    bool_and(a.id IS NOT NULL) FILTER (WHERE t.type = 'PRZYWODZTWO') AS leadership_acknowledged,
    bool_and(a.id IS NOT NULL) FILTER (WHERE t.type = 'WARTOSCI') AS values_acknowledged,
    bool_and(COALESCE(btrim(a.hs_commitment), '') <> '') FILTER (WHERE t.type = 'BHP') AS hs_commitment_set
  FROM public.gedp_document d
  JOIN public.group_goal_template t ON t.cycle_id = d.cycle_id
  LEFT JOIN public.group_goal_ack a ON a.document_id = d.id AND a.template_id = t.id
  GROUP BY d.id
),
flags AS (
  SELECT
    d.id                                        AS document_id,
    COALESCE(grp.leadership_acknowledged, false) AS leadership_acknowledged,
    COALESCE(grp.values_acknowledged, false)     AS values_acknowledged,
    COALESCE(grp.hs_commitment_set, false)       AS hs_commitment_set,
    COALESCE(perf.goals_in_plan, 0)             AS performance_goals_in_plan,
    COALESCE(perf.weight_sum, 0)                AS performance_weight_sum,
    COALESCE(perf.goals_in_plan, 0) >= c.min_performance_goals
      AND (c.max_performance_goals IS NULL OR COALESCE(perf.goals_in_plan, 0) <= c.max_performance_goals)
      AND COALESCE(perf.weight_sum, 0) = c.required_weight_sum AS performance_complete,
    COALESCE(dev.goals_in_plan, 0)              AS development_goals_in_plan,
    COALESCE(dev.goals_in_plan, 0) >= c.min_development_goals
      AND (c.max_development_goals IS NULL OR COALESCE(dev.goals_in_plan, 0) <= c.max_development_goals)
      AS development_complete
  FROM public.gedp_document d
  JOIN public.cycle c ON c.id = d.cycle_id
  LEFT JOIN perf ON perf.document_id = d.id
  LEFT JOIN dev  ON dev.document_id  = d.id
  LEFT JOIN grp  ON grp.document_id  = d.id
)
SELECT
  f.*,
  (f.leadership_acknowledged AND f.values_acknowledged AND f.hs_commitment_set
    AND f.performance_complete AND f.development_complete) AS is_complete
FROM flags f;
