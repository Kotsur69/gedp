import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";
import { e2eDatabase } from "./tests/setup/e2e-db-url";

const PORT = 3000;
const externalBaseURL = process.env.PLAYWRIGHT_BASE_URL;
const baseURL = externalBaseURL ?? `http://localhost:${PORT}`;
const isCI = Boolean(process.env.CI);
const SMOKE_SPEC = /smoke\.spec\.ts$/;
// Recreate + migrate + seed + production build (or the first `next dev` compile).
const WEB_SERVER_TIMEOUT_MS = 600_000;

// Without an external app, the run owns a local, freshly seeded database (tests/setup/e2e-db.ts):
// no Supabase session pooler (its 15-client limit broke runs), no writes to the dev database.
// The app and tests/e2e/support/workflow-data.ts both sign in as gedp_app, as on the server.
// Set before the workers fork, so the helper reads the same URL.
// With PLAYWRIGHT_BASE_URL (CI) the caller prepares the database and DATABASE_URL itself.
const localDb = externalBaseURL ? null : e2eDatabase();
if (localDb) process.env.DATABASE_URL = localDb.appUrl;

// Default: the production build the server runs (`next build` + `next start`), which also arms
// the production startup checks (src/env.ts). E2E_DEV=1 runs `next dev` instead, for quick local
// iteration only: its on-demand compiles race under parallel workers and break runs at random.
const useDevServer = process.env.E2E_DEV === "1";
const serverCommand = useDevServer ? "npm run dev" : "npm run build && npm run start";

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 2 : 0,
  workers: isCI ? 1 : undefined,
  reporter: isCI ? "github" : "list",
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    // NFR-03: company workstations run Edge; phones must stay readable. These two run only the
    // read-only smoke: the workflow scenarios own their seed teams and must not run twice at once.
    { name: "msedge", testMatch: SMOKE_SPEC, use: { ...devices["Desktop Edge"], channel: "msedge" } },
    // Pixel 7 runs on Chromium, so no WebKit install is needed for the phone-width check.
    { name: "mobile", testMatch: SMOKE_SPEC, use: { ...devices["Pixel 7"] } },
  ],
  // start the app only when no external base URL is provided
  webServer: localDb
    ? {
        // A top-level webServer starts before globalSetup, so the database is prepared here.
        command: `npx tsx tests/setup/e2e-db.ts && ${serverCommand}`,
        url: baseURL,
        // Never reuse: an already running server talks to the Supabase dev database.
        reuseExistingServer: false,
        timeout: WEB_SERVER_TIMEOUT_MS,
        // Next does not override variables already in the environment, so .env cannot redirect
        // the database. Dev sign-in on synthetic data only, the same demo flags CI uses; never copy
        // them into a real deployment. AUTH_SECRET still comes from .env.
        env: {
          DATABASE_URL: localDb.appUrl,
          AUTH_DEV_LOGIN: "true",
          AUTH_DEV_LOGIN_ALLOW_IN_PRODUCTION: "true",
          AUTH_TRUST_HOST: "true",
          // next start refuses to boot without a mail setup (v2-10): keep the mails in the
          // in-memory dev outbox, which only this synthetic-data run may do in production mode.
          MAIL_TRANSPORT: "dev",
          MAIL_DEV_ALLOW_IN_PRODUCTION: "true",
          GEDP_APP_URL: baseURL,
          // next start also refuses to boot without a cron secret (v2-10a): a throwaway one per run.
          CRON_SECRET: randomBytes(32).toString("base64url"),
        },
      }
    : undefined,
});
