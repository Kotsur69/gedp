import { describe, expect, it, vi } from "vitest";

// Only the matcher is under test. next-auth does not load under vitest, so the session wrapper is
// replaced by the identity: importing the module must not need a running Next.
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import { config } from "./proxy";

// The matcher has no named parameters, so path-to-regexp turns it into this anchored expression.
// (next/experimental/testing/server cannot run here: it needs Next's AsyncLocalStorage.)
const [matcher] = config.matcher;
const MATCHER = new RegExp(`^${matcher}$`);
const gated = (path: string) => MATCHER.test(path);

describe("proxy matcher", () => {
  it.each(["/api/cron/outbox", "/api/cron/reminders", "/api/cron", "/api/auth/session", "/_next/static/x.js", "/brand/logo.svg", "/icon.svg"])(
    "lets %s through without the session gate",
    (path) => {
      expect(gated(path)).toBe(false);
    },
  );

  it.each(["/", "/goal-centre", "/admin/import", "/api/cronjob", "/api/cron-x", "/api/other", "/api/authorize-x", "/favicon.icoX"])(
    "gates %s behind a session",
    (path) => {
      expect(gated(path)).toBe(true);
    },
  );
});
