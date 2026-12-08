-- v2-05 (Mati 8.12.2026): a document can be sent only when every performance goal in the plan
-- weighs at least cycle.min_goal_weight (closing-conditions.ts, "workflow.conditions.minGoalWeight").
-- The Power BI completeness flag follows: performance_complete also needs no goal in the plan below
-- the minimum. A minimum of 0 or 1 never flags anything (every weight is at least 1). Same columns,
-- same order, so CREATE OR REPLACE keeps the view's grants to gedp_bi.
CREATE OR REPLACE VIEW bi.document_completeness AS
WITH perf AS (
  SELECT g.document_id, count(*) AS goals_in_plan, COALESCE(sum(g.weight), 0) AS weight_sum,
    count(*) FILTER (WHERE c.min_goal_weight > 1 AND COALESCE(g.weight, 0) < c.min_goal_weight) AS below_min_weight
  FROM public.performance_goal g
  JOIN public.gedp_document d ON d.id = g.document_id
  JOIN public.cycle c ON c.id = d.cycle_id
  WHERE g.state = 'W_PLANIE'
  GROUP BY g.document_id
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
      AND COALESCE(perf.weight_sum, 0) = c.required_weight_sum
      AND COALESCE(perf.below_min_weight, 0) = 0 AS performance_complete,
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
