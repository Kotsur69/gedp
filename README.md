# GEDP 2027

Web tool for the annual employee goals & development process: group goals,
performance goals, development goals, validation by the direct manager (N+1),
visibility for higher-level managers, HR oversight and an HR panel with reports.

## Stack

- Next.js (App Router) + TypeScript + Tailwind CSS
- Planned: PostgreSQL + Prisma, Auth.js (Entra ID / LDAP adapter), next-intl (PL/EN)
- Preview hosting: Vercel

## Development

```bash
npm ci
npm run dev     # http://localhost:3000
npm run lint
npm run build
```

### E2E tests (Playwright)

`npm run test:e2e` tests what the server runs: a production build (`npm run build`, then
`npm run start` on port 3000) against a **local** Postgres database, `gedp_e2e`, with the app
and the test helper signed in as the least-privilege role `gedp_app`. It never uses the
Supabase dev database. Before the build, `tests/setup/e2e-db.ts` drops and recreates
`gedp_e2e`, runs `prisma migrate deploy` as the owner, seeds the synthetic data and enables
`LOGIN` on `gedp_app` (a cluster-wide role, created `NOLOGIN` by the migrations). Every run
starts from the same state, opens no sessions on the Supabase pooler and writes nothing to
Supabase. Expect 1-2 minutes of build before the first test.

Setup, once: a local PostgreSQL 16 server on `127.0.0.1:5432` with a role `gedp` that has
`CREATEDB` and `CREATEROLE` that signs in without a password (trust auth), the same as for
the DB-backed vitest suites (`gedp_test`). `.env` must hold an `AUTH_SECRET` of at least 32
characters (`npx auth secret`), because the production build refuses a shorter one. To use
a different server or role, set `E2E_DATABASE_URL` (owner, default `postgresql://gedp@127.0.0.1:5432/gedp_e2e`)
and, with password auth, `E2E_APP_DATABASE_URL` (`gedp_app` on the same database). Both are
refused unless the host is local and the database name contains `e2e`.

```bash
npx playwright install chromium msedge   # once
npm run test:e2e
```

- Port 3000 must be free: a server that is already running is never reused,
  because it talks to the Supabase database.
- The run turns on the dev sign-in picker (`AUTH_DEV_LOGIN`, allowed in production for
  this synthetic database only), just as CI does. Never copy those flags to the server.
- `E2E_DEV=1 npm run test:e2e` uses `next dev` instead of the build, for quick checks
  while writing a test. It is not reliable for full runs: its on-demand compiles race
  under parallel workers.
- With `PLAYWRIGHT_BASE_URL` set (CI), no server is started and no database is
  prepared: the caller provides the app and `DATABASE_URL`.
- The password-login specs need `E2E_LOGINS_FILE`. They are skipped locally, because the
  database is recreated on every run, and they run in CI.

### E-mail notifications (SMTP / Gmail)

Workflow mails (WF-07) go out through the transport named by `MAIL_TRANSPORT`: `dev` keeps them
in an in-memory outbox (the default in development and test), `smtp` sends them through any SMTP
server, for now Gmail (decision D17). The variables are documented in `.env.example`:
`SMTP_HOST` (default `smtp.gmail.com`), `SMTP_PORT` (default `465`, TLS), `SMTP_USER`,
`SMTP_PASSWORD` and `MAIL_FROM`, plus `GEDP_APP_URL` for the links. In production the server
refuses to start unless `MAIL_TRANSPORT=smtp`, every SMTP setting and `GEDP_APP_URL` are valid
(`dev` only with `MAIL_DEV_ALLOW_IN_PRODUCTION=true`, which the E2E runs set, never a deployment).

Gmail needs 2-Step Verification on the sending account and an **app password** (Google Account ->
Security -> App passwords), not the account password. Check the setup before switching the app
over; it sends one message and prints only the outcome:

```bash
npm run mail:test -- you@example.com
```

Gmail caps a normal account at about **500 recipients a day**, and every message counts. Use a
dedicated sending account, not a personal mailbox: the cap and any lockout then hit only GEDP
mail, and the app password can be revoked without touching anyone's own account.

### Notification outbox

Mails are never sent inside the action that needs them. The action writes them to the
`notification_outbox` table in its own transaction, so a mail exists exactly when the action
committed and a crash afterwards loses nothing (`src/server/mail/outbox.ts`). Right after the
response the server sends those rows. Whatever is still due is sent by `retryDueNotifications`,
which the cron route (plan v2-23) calls. A failed send is retried with exponential backoff (1, 2,
4 ... 256 min, at most 6 h; a timeout waits out the 5-minute claim lease first). After 10 attempts
(about 8.5 hours), or at once when the server refuses the recipient, the row becomes `FAILED` and
the server logs its id and kind. Until the cron route exists, only the send right after the action
runs, so a row that failed there waits in the table. Two dispatchers never send the same row
(`FOR UPDATE SKIP LOCKED` plus a 5-minute claim lease). Delivery is at least once: a crash right
after a send can repeat that one mail.

There is no HR screen yet. Look at undelivered mail with SQL (as the owner or `gedp_app`):

```sql
SELECT id, kind, status, attempts, last_error_code, next_attempt_at, created_at
FROM notification_outbox
WHERE status <> 'SENT'
ORDER BY created_at DESC;
```

`last_error_code` holds the error name and code only (e.g. `Error:EAUTH`, `MailTimeoutError`).
To send a `FAILED` row again, put it back in the queue:
`UPDATE notification_outbox SET status = 'PENDING', attempts = 0, next_attempt_at = now() WHERE id = ...;`

## Status

Early stage — version 0.1 (requirements + project skeleton). Every push to
`main` deploys to Vercel production; pull requests get preview deployments.
