-- v2-06 follow-up (Mati 8.12.2026): goals saved before the date range existed get a start date, so
-- editing one never stops at an empty "Od". A goal with a due date but no start date starts on
-- 1 January of its cycle year - the same "from the cycle start" the screens showed for it.
-- Data only and idempotent: goals without a due date (drafts) keep both dates empty, and a due date
-- before the cycle year (impossible through the app) is left alone, since the range CHECK would
-- refuse it. updated_at is not touched and nothing is audited: no person changed the goal.
UPDATE "performance_goal" g
SET "start_date" = make_date(c."year", 1, 1)
FROM "gedp_document" d
JOIN "cycle" c ON c."id" = d."cycle_id"
WHERE g."document_id" = d."id"
  AND g."start_date" IS NULL
  AND g."due_date" IS NOT NULL
  AND g."due_date" >= make_date(c."year", 1, 1);
