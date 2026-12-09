-- v2-15 (D7): N+1 assigns one performance goal to ticked direct reports (and to themselves with
-- "Me too"). Every goal of one assignment shares cascade_group_id; a set value marks a team goal.
-- Why a group column and not only cascaded_from_id: without "Me too" there is no source goal (a
-- hidden source row in N+1's document would distort N+1's counters), and a source N+1 later deletes
-- sets cascaded_from_id to NULL on the copies - the group keeps them recognisable either way.
ALTER TABLE "performance_goal" ADD COLUMN "cascade_group_id" UUID;

-- A copy that points at a source always belongs to a group (the source's).
ALTER TABLE "performance_goal" ADD CONSTRAINT "performance_goal_cascade_has_group"
  CHECK ("cascaded_from_id" IS NULL OR "cascade_group_id" IS NOT NULL);
