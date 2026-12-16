// Pure configuration constants and helpers for the public demo sandbox.
// No `server-only`: imported by auth.config.ts, env.ts, proxy.ts, and unit tests.

export const DEMO_LOGIN_PROVIDER_ID = "demo-sandbox";

/** HttpOnly cookie carrying the visitor's opaque demo sandbox token (hashed in DB). */
export const DEMO_SANDBOX_COOKIE = "gedp-demo-sandbox";

/** Sliding idle lifetime of a temporary demo sandbox (2 hours). */
export const DEMO_SANDBOX_TTL_MINUTES = 120;
export const DEMO_SANDBOX_TTL_MS = DEMO_SANDBOX_TTL_MINUTES * 60_000;

/** Re-slide expiresAt at most once every 5 minutes to avoid a DB write on every request. */
export const DEMO_SANDBOX_SLIDE_INTERVAL_MS = 5 * 60_000;

/** Hard cap on concurrent sandboxes to protect the shared demo database from abuse. */
export const DEMO_MAX_ACTIVE_SANDBOXES = 50;

/** When at capacity, evict the oldest sandbox idle longer than this many minutes. */
export const DEMO_EVICT_IDLE_MINUTES = 15;
export const DEMO_EVICT_IDLE_MS = DEMO_EVICT_IDLE_MINUTES * 60_000;

/** Prefix of every temporary sandbox employee's AMEI (matches ^[A-Z0-9]{3,20}$). */
export const DEMO_AMEI_PREFIX = "DEMO";

export const DEMO_ROLES = ["employee", "manager", "hr"] as const;
export type DemoRole = (typeof DEMO_ROLES)[number];

type Env = Readonly<Record<string, string | undefined>>;

export function isDemoMode(env: Env = process.env): boolean {
  return env.DEMO_MODE === "true";
}

export function isDemoRole(value: unknown): value is DemoRole {
  return typeof value === "string" && (DEMO_ROLES as readonly string[]).includes(value);
}

export function isDemoAmei(amei: string): boolean {
  return amei.startsWith(DEMO_AMEI_PREFIX);
}
