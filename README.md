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
response the server sends those rows. Whatever is still due is sent by the cron route
`GET /api/cron/outbox` (below). A failed send is retried with exponential backoff (1, 2,
4 ... 256 min, at most 6 h; a timeout waits out the 5-minute claim lease first). After 10 attempts
(about 8.5 hours), or at once when the server refuses the recipient, the row becomes `FAILED` and
the server logs its id and kind. Two dispatchers never send the same row
(`FOR UPDATE SKIP LOCKED` plus a 5-minute claim lease). Every due check, lease end, retry time
and `sent_at` comes from the database clock, so app servers whose clocks disagree still agree on
each lease. Delivery is at least once: a crash right after a send can repeat that one mail, and so
can a send that outlived its lease (the cron counts those as `fenced`). The app role may update
only the delivery state of a queued mail (`status`, `attempts`, `next_attempt_at`,
`last_error_code`, `sent_at`), never its address, subject or body.

**Retention.** A sent mail holds the employee's name and the validator's return comment, so it does
not stay forever. Every cron run deletes `SENT` rows 90 days after `sent_at` and `FAILED` rows 90
days after `created_at` (`OUTBOX_RETENTION_DAYS`). It deletes in batches of 1000, at most 10 per
run, and never touches `PENDING` rows. The 90 days are an interim value until open question Q-12
(retention, HR / data protection officer) is answered. Deleting cannot queue a mail again, because
dedupe keys come from unique `document_status_history` ids. To clear a `FAILED` row sooner, delete
it with SQL.

#### Cron route `/api/cron/outbox` (v2-10a)

Each call sends due rows in batches of 50 until a batch comes back short. It runs at most 10
batches, and it starts a batch only if that batch's worst case still ends inside the 300-second
function limit. Whatever is left waits for the next call. The answer holds counts only:
`{ "claimed", "sent", "retrying", "failed", "fenced", "batches", "purged" }`, where `purged` is the
number of expired rows deleted after the sends (retention, above). It needs the header
`Authorization: Bearer <CRON_SECRET>`, and without it the answer is 401. A server without
`CRON_SECRET` answers 503, and in production it refuses to start at all (`src/env.ts`). The
session gate (`src/proxy.ts`) skips `/api/cron`, so this bearer check is the only lock. Every new
cron route must call `cronAuthFailure` from `src/server/cron-auth.ts` first. Runs that overlap are
safe, because rows are claimed with `SKIP LOCKED`.

- **Vercel (current demo):** `vercel.json` registers the route with `0 5 * * *`. The team is on
  the **Hobby** plan, which allows a cron at most once a day and fires it any time within that
  hour (05:00-05:59 UTC, i.e. 06:00-07:00 Warsaw in winter). Until then a mail whose first send
  failed waits in the table, up to a day. On Pro, change the schedule to `*/10 * * * *`.
  Vercel sends the bearer on its own once `CRON_SECRET` is set in the project's Production
  environment (`npx vercel env add CRON_SECRET production`, value from
  `openssl rand -base64 32`). Set it **before** deploying this version, or production
  refuses to start. Preview deployments also run with `NODE_ENV=production`, so a preview
  needs its own `CRON_SECRET` (a different value than Production) before it can start.
- **Company server (Ubuntu, target Jan 2027):** call the route every 10 minutes with a systemd
  timer. Keep the header in a file only root can read, so the secret never shows up in `ps` or
  in the unit files:

  ```ini
  # /etc/gedp/cron-auth.header  (chmod 600, one line):
  #   Authorization: Bearer <CRON_SECRET>

  # /etc/systemd/system/gedp-outbox.service
  [Unit]
  Description=GEDP: send due notification mails
  [Service]
  Type=oneshot
  ExecStart=/usr/bin/curl -fsS --max-time 330 -o /dev/null -H @/etc/gedp/cron-auth.header https://gedp.example.com/api/cron/outbox

  # /etc/systemd/system/gedp-outbox.timer
  [Unit]
  Description=GEDP: outbox retry every 10 minutes
  [Timer]
  OnCalendar=*:0/10
  Persistent=true
  [Install]
  WantedBy=timers.target
  ```

  Enable it with `systemctl enable --now gedp-outbox.timer`, and check it with
  `systemctl list-timers gedp-outbox.timer` and `journalctl -u gedp-outbox.service`. A failed
  call (401, 503, 500) fails the unit, because curl exits non-zero with `-f`. Use the exact
  `https://` URL and never add `-L`: following a redirect would send the header to wherever it
  points. Without systemd,
  use the same command in `/etc/cron.d/gedp-outbox`:
  `*/10 * * * * root /usr/bin/curl -fsS --max-time 330 -o /dev/null -H @/etc/gedp/cron-auth.header https://gedp.example.com/api/cron/outbox`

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

### Database time zone (deployment)

The production server must keep app sessions in UTC: every client asks for `TimeZone=UTC`
(`src/server/db-adapter.ts`) and the role `gedp_app` defaults to it (migration
`20261208200000_app_role_utc_timezone`), because Prisma writes dates without an offset. Do not
put `options=` in `DATABASE_URL` or run `ALTER ROLE gedp_app IN DATABASE ... SET timezone`.

## Status

Early stage — version 0.1 (requirements + project skeleton). Every push to
`main` deploys to Vercel production; pull requests get preview deployments.
