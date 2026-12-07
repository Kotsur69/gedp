-- SEC-03: the app role gedp_app has no business with Prisma's migration history.
-- Migration 20261109080000_audit_log_append_only granted it DML on ALL tables in schema public, which
-- included _prisma_migrations; until now only RLS without a gedp_app policy kept it out. A compromised
-- app could otherwise rewrite the history and make `prisma migrate deploy` skip or re-run migrations.
-- Prisma migrates as the owner, so revoking here changes nothing for migrations.
REVOKE ALL ON TABLE "_prisma_migrations" FROM gedp_app;
