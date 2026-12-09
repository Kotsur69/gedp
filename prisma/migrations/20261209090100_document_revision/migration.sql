-- v2-12: workflow v2. N+1's unsent changes to the package (performance goals) and an append-only
-- snapshot of the package at every status change (src/server/document-revisions.ts).

-- D2: N+1 changed goals that have not gone back to the owner yet; APPROVE is refused while true.
ALTER TABLE "gedp_document" ADD COLUMN "pending_manager_changes" BOOLEAN NOT NULL DEFAULT false;

-- CreateEnum
CREATE TYPE "RevisionKind" AS ENUM ('SENT', 'SENT_TO_EMPLOYEE', 'RETURNED', 'APPROVED');

-- CreateTable
CREATE TABLE "document_revision" (
    "id" SERIAL NOT NULL,
    "document_id" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "kind" "RevisionKind" NOT NULL,
    "author_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT transaction_timestamp(),
    "snapshot" JSONB NOT NULL,

    CONSTRAINT "document_revision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "document_revision_document_id_version_key" ON "document_revision"("document_id", "version");

-- CreateIndex
CREATE INDEX "document_revision_author_id_idx" ON "document_revision"("author_id");

-- AddForeignKey
ALTER TABLE "document_revision" ADD CONSTRAINT "document_revision_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "gedp_document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_revision" ADD CONSTRAINT "document_revision_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Invariants every writer (app, SQL console) must obey; the app's parser checks the rest of the layout.
-- COALESCE: a missing key makes jsonb_typeof NULL, and a CHECK that is NULL lets the row through.
ALTER TABLE "document_revision"
  ADD CONSTRAINT "document_revision_version_check" CHECK ("version" >= 1),
  ADD CONSTRAINT "document_revision_snapshot_check"
    CHECK (COALESCE(jsonb_typeof("snapshot") = 'object' AND jsonb_typeof("snapshot" -> 'performanceGoals') = 'array', false));

-- Same lockdown as 20261113090000_rls_lockdown: deny by default, app role only.
ALTER TABLE "document_revision" ENABLE ROW LEVEL SECURITY;
CREATE POLICY gedp_app_all ON "document_revision" FOR ALL TO gedp_app USING (true) WITH CHECK (true);
-- Append-only like audit_log (SEC-03): the default privileges of 20261109080000 would grant full DML.
GRANT SELECT, INSERT ON TABLE "document_revision" TO gedp_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "document_revision" FROM gedp_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "document_revision" FROM PUBLIC;
GRANT USAGE, SELECT ON SEQUENCE "document_revision_id_seq" TO gedp_app;
