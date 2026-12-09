-- v2-19 (D10-D12): N+1's rating of a document - performance 1-5 and potential 1-5, a comment each,
-- or "no rating". One row per document (src/server/ratings.ts).

-- CreateTable
CREATE TABLE "rating" (
    "id" SERIAL NOT NULL,
    "document_id" INTEGER NOT NULL,
    "performance_rating" SMALLINT,
    "performance_comment" TEXT,
    "potential_rating" SMALLINT,
    "potential_comment" TEXT,
    "no_rating" BOOLEAN NOT NULL DEFAULT false,
    "rated_by_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT transaction_timestamp(),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT transaction_timestamp(),

    CONSTRAINT "rating_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "rating_document_id_key" ON "rating"("document_id");

-- CreateIndex
CREATE INDEX "rating_rated_by_id_idx" ON "rating"("rated_by_id");

-- AddForeignKey
ALTER TABLE "rating" ADD CONSTRAINT "rating_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "gedp_document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rating" ADD CONSTRAINT "rating_rated_by_id_fkey" FOREIGN KEY ("rated_by_id") REFERENCES "employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Invariants every writer (app, SQL console) must obey; src/domain/rating.ts checks the comment rules.
ALTER TABLE "rating"
  ADD CONSTRAINT "rating_performance_rating_check" CHECK ("performance_rating" BETWEEN 1 AND 5),
  ADD CONSTRAINT "rating_potential_rating_check" CHECK ("potential_rating" BETWEEN 1 AND 5),
  ADD CONSTRAINT "rating_no_rating_check"
    CHECK (NOT "no_rating" OR ("performance_rating" IS NULL AND "potential_rating" IS NULL));

-- Same lockdown as 20261113090000_rls_lockdown: deny by default, app role only. Ratings are changed
-- in place (every save is audited), so the app role gets plain DML, but never TRUNCATE.
ALTER TABLE "rating" ENABLE ROW LEVEL SECURITY;
CREATE POLICY gedp_app_all ON "rating" FOR ALL TO gedp_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "rating" TO gedp_app;
REVOKE TRUNCATE ON TABLE "rating" FROM gedp_app;
REVOKE ALL ON TABLE "rating" FROM PUBLIC;
GRANT USAGE, SELECT ON SEQUENCE "rating_id_seq" TO gedp_app;
