-- v2-10: transactional notification outbox. Every action that needs a human writes its mails here
-- in its own transaction; src/server/mail/outbox.ts sends them after the commit, and the cron route
-- (v2-23) retries what is still PENDING. Failed rows are inspected with SQL (README, "Notification
-- outbox"); there is no HR screen yet.

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');

-- CreateTable
CREATE TABLE "notification_outbox" (
    "id" BIGSERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "recipient_employee_id" INTEGER,
    "to_address" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body_text" TEXT NOT NULL,
    "dedupe_key" TEXT,
    "status" "NotificationStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT transaction_timestamp(),
    "last_error_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT transaction_timestamp(),
    "sent_at" TIMESTAMPTZ(3),

    CONSTRAINT "notification_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "notification_outbox_dedupe_key_key" ON "notification_outbox"("dedupe_key");

-- CreateIndex
CREATE INDEX "notification_outbox_due_idx" ON "notification_outbox"("next_attempt_at", "id") WHERE (status = 'PENDING');

-- CreateIndex
CREATE INDEX "notification_outbox_recipient_employee_id_idx" ON "notification_outbox"("recipient_employee_id");

-- AddForeignKey
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_recipient_employee_id_fkey" FOREIGN KEY ("recipient_employee_id") REFERENCES "employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Invariants the dispatcher relies on, enforced where every writer (app, SQL console) must obey.
ALTER TABLE "notification_outbox"
  ADD CONSTRAINT "notification_outbox_attempts_check" CHECK ("attempts" >= 0),
  -- SENT rows, and only they, carry the time of the send.
  ADD CONSTRAINT "notification_outbox_sent_at_check" CHECK (("status" = 'SENT') = ("sent_at" IS NOT NULL)),
  -- A name/code, never the raw error (which may echo addresses or the SMTP server's reply).
  ADD CONSTRAINT "notification_outbox_last_error_code_check"
    CHECK ("last_error_code" IS NULL OR char_length("last_error_code") <= 100),
  ADD CONSTRAINT "notification_outbox_kind_check" CHECK ("kind" ~ '^[a-z0-9]+(\.[a-zA-Z0-9]+)*$'),
  ADD CONSTRAINT "notification_outbox_dedupe_key_check"
    CHECK ("dedupe_key" IS NULL OR char_length("dedupe_key") BETWEEN 1 AND 200),
  -- A FAILED row always says why (the README's SQL check relies on it).
  ADD CONSTRAINT "notification_outbox_failed_error_check" CHECK ("status" <> 'FAILED' OR "last_error_code" IS NOT NULL),
  -- Header injection: the address and the subject are single lines.
  ADD CONSTRAINT "notification_outbox_single_line_check"
    CHECK ("to_address" !~ '[\r\n]' AND "subject" !~ '[\r\n]');

-- Same lockdown as 20261113090000_rls_lockdown: deny by default, app role only.
ALTER TABLE "notification_outbox" ENABLE ROW LEVEL SECURITY;
CREATE POLICY gedp_app_all ON "notification_outbox" FOR ALL TO gedp_app USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "notification_outbox" TO gedp_app;
GRANT USAGE, SELECT ON SEQUENCE "notification_outbox_id_seq" TO gedp_app;
