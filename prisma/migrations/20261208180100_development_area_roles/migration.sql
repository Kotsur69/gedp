-- v2-07 (Mati 7.12.2026): every cycle offers the development areas "Obecna rola" / "Current role"
-- and "Przyszła rola" / "Future role" (ROLE_DEVELOPMENT_AREAS in src/domain/cycle-config.ts).
-- Closed cycles get them too, on purpose ("in every cycle", like 20261208090000_target_type_pln): they
-- only add choices, no goal refers to them, and a reopened cycle offers the same list as the others.
-- Data only and idempotent: a cycle that already has an area with either name - in any letter
-- case, active or not (HR may have added or switched it off by hand) - keeps it untouched, and no
-- other row changes. The NOT EXISTS already skips a clash on either unique key (cycle_id + name_pl,
-- cycle_id + name_en); ON CONFLICT names one key only, so any other clash (e.g. an id sequence behind
-- restored rows) fails the migration instead of silently leaving a cycle without its role areas.
INSERT INTO "development_area" ("cycle_id", "name_pl", "name_en", "is_active")
SELECT c."id", r."name_pl", r."name_en", TRUE
FROM "cycle" c
CROSS JOIN (VALUES ('Obecna rola', 'Current role'), ('Przyszła rola', 'Future role')) AS r ("name_pl", "name_en")
WHERE NOT EXISTS (
  SELECT 1 FROM "development_area" a
  WHERE a."cycle_id" = c."id"
    AND (lower(a."name_pl") = lower(r."name_pl") OR lower(a."name_en") = lower(r."name_en"))
)
ORDER BY c."id", r."name_en"
ON CONFLICT ("cycle_id", "name_pl") DO NOTHING;
