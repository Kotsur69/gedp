-- v2-10b: every session of the app role runs in UTC, whatever the server's default zone.
-- Prisma's pg adapter sends a DateTime as UTC wall-clock text without an offset, so in a session of
-- another zone timestamptz values are stored shifted, and CURRENT_TIMESTAMP defaults of the older
-- timestamp(3) columns hold local wall-clock time. The app also asks for UTC per connection
-- (src/server/db-adapter.ts); this role default covers connection paths that drop that startup
-- option (poolers such as Supavisor in transaction mode, or PgBouncer). A role setting applies to
-- every database of the cluster and at login only, not after SET ROLE. No data is rewritten.
ALTER ROLE gedp_app SET timezone TO 'UTC';
