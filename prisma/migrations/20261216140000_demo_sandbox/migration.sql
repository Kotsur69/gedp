-- Public demo sandbox: isolated per-visitor temporary personas (employee, peer report, N+1 manager, HR admin).
-- Each sandbox expires automatically and is wiped cleanly via scoped SECURITY DEFINER helpers so
-- audit_log and document_revision remain strictly append-only for gedp_app.

-- Immutable flag on employee distinguishing temporary demo personas from real/seeded employees.
-- A BEFORE UPDATE trigger prevents any role (including gedp_app) from flipping is_demo after insert,
-- so purge_demo_sandbox can never be abused to delete real employees or their audit_log rows (SEC-03).
ALTER TABLE "employee" ADD COLUMN "is_demo" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "employee" ADD CONSTRAINT "employee_is_demo_amei_check" CHECK (NOT "is_demo" OR "amei" LIKE 'DEMO%');

CREATE OR REPLACE FUNCTION public.prevent_employee_is_demo_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.is_demo IS DISTINCT FROM OLD.is_demo THEN
    RAISE EXCEPTION 'employee.is_demo is immutable after insert';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER employee_is_demo_immutable
  BEFORE UPDATE ON "employee"
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_employee_is_demo_change();

-- CreateTable
CREATE TABLE "demo_sandbox" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "token_hash" TEXT NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "peer_id" INTEGER NOT NULL,
    "manager_id" INTEGER NOT NULL,
    "hr_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT transaction_timestamp(),
    "last_active_at" TIMESTAMPTZ(3) NOT NULL DEFAULT transaction_timestamp(),
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "demo_sandbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "demo_sandbox_token_hash_key" ON "demo_sandbox"("token_hash");
CREATE UNIQUE INDEX "demo_sandbox_employee_id_key" ON "demo_sandbox"("employee_id");
CREATE UNIQUE INDEX "demo_sandbox_peer_id_key" ON "demo_sandbox"("peer_id");
CREATE UNIQUE INDEX "demo_sandbox_manager_id_key" ON "demo_sandbox"("manager_id");
CREATE UNIQUE INDEX "demo_sandbox_hr_id_key" ON "demo_sandbox"("hr_id");
CREATE INDEX "demo_sandbox_expires_at_idx" ON "demo_sandbox"("expires_at");

-- AddForeignKey
ALTER TABLE "demo_sandbox" ADD CONSTRAINT "demo_sandbox_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "demo_sandbox" ADD CONSTRAINT "demo_sandbox_peer_id_fkey" FOREIGN KEY ("peer_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "demo_sandbox" ADD CONSTRAINT "demo_sandbox_manager_id_fkey" FOREIGN KEY ("manager_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "demo_sandbox" ADD CONSTRAINT "demo_sandbox_hr_id_fkey" FOREIGN KEY ("hr_id") REFERENCES "employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Same lockdown as 20261113090000_rls_lockdown: deny by default, app role only.
ALTER TABLE "demo_sandbox" ENABLE ROW LEVEL SECURITY;
CREATE POLICY gedp_app_all ON "demo_sandbox" FOR ALL TO gedp_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "demo_sandbox" TO gedp_app;
REVOKE TRUNCATE ON TABLE "demo_sandbox" FROM gedp_app;
REVOKE ALL ON TABLE "demo_sandbox" FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE "demo_sandbox" FROM anon, authenticated;
  END IF;
END
$$;

-- Narrow SECURITY DEFINER cleanup: deletes ONLY rows belonging to a registered demo_sandbox
-- whose four employee rows all carry immutable is_demo = true AND amei LIKE 'DEMO%'.
CREATE OR REPLACE FUNCTION public.purge_demo_sandbox(p_sandbox_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_emp  INTEGER;
  v_peer INTEGER;
  v_mgr  INTEGER;
  v_hr   INTEGER;
  v_ids  INTEGER[];
  v_safe INTEGER;
BEGIN
  SELECT employee_id, peer_id, manager_id, hr_id
    INTO v_emp, v_peer, v_mgr, v_hr
    FROM public.demo_sandbox
   WHERE id = p_sandbox_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  v_ids := ARRAY[v_emp, v_peer, v_mgr, v_hr];

  -- Defense in depth: verify all four referenced employees are immutable is_demo = true DEMO% rows.
  SELECT COUNT(*) INTO v_safe
    FROM public.employee
   WHERE id = ANY(v_ids)
     AND is_demo = true
     AND amei LIKE 'DEMO%';

  IF v_safe <> 4 THEN
    RAISE EXCEPTION 'Refusing to purge sandbox %: referenced employees are not all immutable demo personas', p_sandbox_id;
  END IF;

  DELETE FROM public.notification_outbox
   WHERE recipient_employee_id = ANY(v_ids);

  -- Scope document child deletes strictly to documents owned by this sandbox's four demo personas.
  DELETE FROM public.document_status_history
   WHERE document_id IN (SELECT id FROM public.gedp_document WHERE employee_id = ANY(v_ids));

  DELETE FROM public.document_revision
   WHERE document_id IN (SELECT id FROM public.gedp_document WHERE employee_id = ANY(v_ids));

  DELETE FROM public.rating
   WHERE document_id IN (SELECT id FROM public.gedp_document WHERE employee_id = ANY(v_ids));

  DELETE FROM public.gedp_document
   WHERE employee_id = ANY(v_ids);

  DELETE FROM public.import_batch
   WHERE author_id = ANY(v_ids);

  DELETE FROM public.audit_log
   WHERE actor_id = ANY(v_ids);

  DELETE FROM public.demo_sandbox
   WHERE id = p_sandbox_id;

  DELETE FROM public.employee
   WHERE id = ANY(v_ids)
     AND is_demo = true
     AND amei LIKE 'DEMO%';

  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.purge_expired_demo_sandboxes()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row   RECORD;
  v_count INTEGER := 0;
BEGIN
  FOR v_row IN
    SELECT id
      FROM public.demo_sandbox
     WHERE expires_at <= transaction_timestamp()
     ORDER BY expires_at ASC
     LIMIT 25
     FOR UPDATE SKIP LOCKED
  LOOP
    IF public.purge_demo_sandbox(v_row.id) THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_demo_sandbox(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.purge_expired_demo_sandboxes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_demo_sandbox(UUID) TO gedp_app;
GRANT EXECUTE ON FUNCTION public.purge_expired_demo_sandboxes() TO gedp_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.purge_demo_sandbox(UUID) FROM anon, authenticated;
    REVOKE ALL ON FUNCTION public.purge_expired_demo_sandboxes() FROM anon, authenticated;
  END IF;
END
$$;
