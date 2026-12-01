import { defineConfig, devices } from "@playwright/test";

const PORT = 3000;
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${PORT}`;
const isCI = Boolean(process.env.CI);
const SMOKE_SPEC = /smoke\.spec\.ts$/;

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
  webServer: process.env.PLAYWRIGHT_BASE_URL
    ? undefined
    : {
        command: "npm run dev",
        url: baseURL,
        reuseExistingServer: !isCI,
        timeout: 120_000,
      },
});
