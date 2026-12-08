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
`SMTP_PASSWORD` and `MAIL_FROM`. In production the server refuses to start when
`MAIL_TRANSPORT=smtp` and one of them is missing or malformed.

Gmail needs 2-Step Verification on the sending account and an **app password** (Google Account ->
Security -> App passwords), not the account password. Check the setup before switching the app
over; it sends one message and prints only the outcome:

```bash
npm run mail:test -- you@example.com
```

Gmail caps a normal account at about **500 recipients a day**, and every message counts. Use a
dedicated sending account, not a personal mailbox: the cap and any lockout then hit only GEDP
mail, and the app password can be revoked without touching anyone's own account.

## Status

Early stage — version 0.1 (requirements + project skeleton). Every push to
`main` deploys to Vercel production; pull requests get preview deployments.
