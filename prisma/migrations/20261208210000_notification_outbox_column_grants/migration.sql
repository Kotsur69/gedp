-- v2-10c: least privilege on the outbox. The app writes a mail once (INSERT) and afterwards only
-- moves its delivery state; the address, subject, body, kind, recipient and dedupe key of a queued
-- mail are never rewritten. Column-level UPDATE makes that a database rule: a bug in the app cannot
-- rewrite a queued mail in place. (INSERT and DELETE stay, so it is not a full guarantee against an
-- injection that can run arbitrary SQL.) Pinned by tests/unit/app-role.test.ts.
-- The REVOKE removes the table-level UPDATE granted by 20261208190000_notification_outbox, which
-- would otherwise cover every column; SELECT, INSERT and DELETE stay as they were.
-- A column added later is NOT updatable by gedp_app until its own migration grants it.
REVOKE UPDATE ON TABLE "notification_outbox" FROM gedp_app;
GRANT UPDATE ("status", "attempts", "next_attempt_at", "last_error_code", "sent_at")
  ON TABLE "notification_outbox" TO gedp_app;
