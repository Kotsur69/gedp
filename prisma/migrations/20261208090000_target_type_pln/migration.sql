-- v2-02 (Q-06): PLN joins the performance goal target types in every existing cycle.
-- Data only and idempotent: a cycle that already has code PLN (HR may have added it by hand) is
-- skipped, and no other row is touched. PLN goes last in each cycle (max sort_order + 1), which is
-- right after USD in a seeded list and is also where the HR panel puts a newly added type.
INSERT INTO "target_type" ("cycle_id", "code", "name_pl", "name_en", "is_numeric", "is_active", "sort_order")
SELECT c."id", 'PLN', 'Złoty (PLN)', 'Polish zloty (PLN)', TRUE, TRUE,
       COALESCE((SELECT max(t."sort_order") FROM "target_type" t WHERE t."cycle_id" = c."id"), 0) + 1
FROM "cycle" c
ON CONFLICT ("cycle_id", "code") DO NOTHING;
