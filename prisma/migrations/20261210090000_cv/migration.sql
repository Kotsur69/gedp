-- v2-21 (NEXT-04; plan v2 D14/D15): the employee's CV. A header row (employee_profile) and seven
-- ordered lists keyed by employee_id. Only the owner writes (src/server/cv.ts, audited as cv_*);
-- the rules live in src/domain/cv.ts, the invariants below hold for every writer.

-- CreateTable
CREATE TABLE "employee_profile" (
    "employee_id" INTEGER NOT NULL,
    "address" TEXT,
    "phone" TEXT,
    "summary" TEXT,
    "completed_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT transaction_timestamp(),

    CONSTRAINT "employee_profile_pkey" PRIMARY KEY ("employee_id")
);

-- CreateTable
CREATE TABLE "cv_experience" (
    "id" SERIAL NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "company" TEXT NOT NULL,
    "position" TEXT NOT NULL,
    "location" TEXT,
    "from_date" DATE NOT NULL,
    "to_date" DATE,
    "is_current" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT,

    CONSTRAINT "cv_experience_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cv_activity" (
    "id" SERIAL NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "from_date" DATE,
    "to_date" DATE,

    CONSTRAINT "cv_activity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cv_language" (
    "id" SERIAL NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "language" TEXT NOT NULL,
    "level" TEXT NOT NULL,

    CONSTRAINT "cv_language_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cv_education" (
    "id" SERIAL NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "school" TEXT NOT NULL,
    "degree" TEXT,
    "field" TEXT,
    "from_date" DATE,
    "to_date" DATE,

    CONSTRAINT "cv_education_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cv_executive_education" (
    "id" SERIAL NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "programme" TEXT NOT NULL,
    "institution" TEXT,
    "year" SMALLINT,

    CONSTRAINT "cv_executive_education_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cv_achievement" (
    "id" SERIAL NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "year" SMALLINT,

    CONSTRAINT "cv_achievement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cv_management_experience" (
    "id" SERIAL NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "role" TEXT NOT NULL,
    "team_size" INTEGER,
    "from_date" DATE,
    "to_date" DATE,
    "description" TEXT,

    CONSTRAINT "cv_management_experience_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "cv_experience_employee_id_sort_order_idx" ON "cv_experience"("employee_id", "sort_order");

-- CreateIndex
CREATE INDEX "cv_activity_employee_id_sort_order_idx" ON "cv_activity"("employee_id", "sort_order");

-- CreateIndex
CREATE INDEX "cv_language_employee_id_sort_order_idx" ON "cv_language"("employee_id", "sort_order");

-- CreateIndex
CREATE INDEX "cv_education_employee_id_sort_order_idx" ON "cv_education"("employee_id", "sort_order");

-- CreateIndex
CREATE INDEX "cv_executive_education_employee_id_sort_order_idx" ON "cv_executive_education"("employee_id", "sort_order");

-- CreateIndex
CREATE INDEX "cv_achievement_employee_id_sort_order_idx" ON "cv_achievement"("employee_id", "sort_order");

-- CreateIndex
CREATE INDEX "cv_management_experience_employee_id_sort_order_idx" ON "cv_management_experience"("employee_id", "sort_order");

-- AddForeignKey
ALTER TABLE "employee_profile" ADD CONSTRAINT "employee_profile_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cv_experience" ADD CONSTRAINT "cv_experience_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cv_activity" ADD CONSTRAINT "cv_activity_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cv_language" ADD CONSTRAINT "cv_language_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cv_education" ADD CONSTRAINT "cv_education_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cv_executive_education" ADD CONSTRAINT "cv_executive_education_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cv_achievement" ADD CONSTRAINT "cv_achievement_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cv_management_experience" ADD CONSTRAINT "cv_management_experience_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Invariants every writer (app, SQL console) must obey. Lengths and the native-language rule are
-- checked by src/domain/cv.ts; these keep stored rows sane.
ALTER TABLE "cv_experience"
  ADD CONSTRAINT "cv_experience_dates_check" CHECK ("to_date" IS NULL OR "to_date" >= "from_date"),
  ADD CONSTRAINT "cv_experience_current_check" CHECK (NOT ("is_current" AND "to_date" IS NOT NULL)),
  ADD CONSTRAINT "cv_experience_sort_order_check" CHECK ("sort_order" >= 0);
ALTER TABLE "cv_activity"
  ADD CONSTRAINT "cv_activity_dates_check" CHECK ("from_date" IS NULL OR "to_date" IS NULL OR "to_date" >= "from_date"),
  ADD CONSTRAINT "cv_activity_sort_order_check" CHECK ("sort_order" >= 0);
ALTER TABLE "cv_language"
  ADD CONSTRAINT "cv_language_level_check" CHECK ("level" IN ('A1', 'A2', 'B1', 'B2', 'C1', 'C2', 'NATIVE')),
  ADD CONSTRAINT "cv_language_sort_order_check" CHECK ("sort_order" >= 0);
ALTER TABLE "cv_education"
  ADD CONSTRAINT "cv_education_dates_check" CHECK ("from_date" IS NULL OR "to_date" IS NULL OR "to_date" >= "from_date"),
  ADD CONSTRAINT "cv_education_sort_order_check" CHECK ("sort_order" >= 0);
ALTER TABLE "cv_executive_education"
  ADD CONSTRAINT "cv_executive_education_year_check" CHECK ("year" BETWEEN 1900 AND 2100),
  ADD CONSTRAINT "cv_executive_education_sort_order_check" CHECK ("sort_order" >= 0);
ALTER TABLE "cv_achievement"
  ADD CONSTRAINT "cv_achievement_year_check" CHECK ("year" BETWEEN 1900 AND 2100),
  ADD CONSTRAINT "cv_achievement_sort_order_check" CHECK ("sort_order" >= 0);
ALTER TABLE "cv_management_experience"
  ADD CONSTRAINT "cv_management_experience_dates_check" CHECK ("from_date" IS NULL OR "to_date" IS NULL OR "to_date" >= "from_date"),
  ADD CONSTRAINT "cv_management_experience_team_size_check" CHECK ("team_size" BETWEEN 1 AND 100000),
  ADD CONSTRAINT "cv_management_experience_sort_order_check" CHECK ("sort_order" >= 0);

-- Same lockdown as 20261113090000_rls_lockdown: deny by default, app role only. The owner edits in
-- place (every change is audited), so the app role gets plain DML, never TRUNCATE.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['employee_profile', 'cv_experience', 'cv_activity', 'cv_language', 'cv_education',
                           'cv_executive_education', 'cv_achievement', 'cv_management_experience'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY gedp_app_all ON public.%I FOR ALL TO gedp_app USING (true) WITH CHECK (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO gedp_app', t);
    EXECUTE format('REVOKE TRUNCATE ON TABLE public.%I FROM gedp_app', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    IF t <> 'employee_profile' THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO gedp_app', t || '_id_seq');
    END IF;
  END LOOP;
END
$$;
