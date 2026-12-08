// Database for the locally started E2E run (playwright.config.ts). The prep script DROPS and
// recreates it on every run, so it may only ever be a local, clearly-named E2E database -
// never the Supabase dev database (shared session pooler, real writes) or production.

export const DEFAULT_E2E_DATABASE_URL = "postgresql://gedp@127.0.0.1:5432/gedp_e2e";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Plain identifier: the name is interpolated into DROP/CREATE DATABASE.
const SAFE_DB_NAME = /^[a-z0-9_]+$/;

// The app and the E2E data helper sign in as the least-privilege role, as on the server (SEC-03).
const APP_ROLE = "gedp_app";

export interface E2eDatabase {
  /** Owner: recreate, migrate, seed. */
  url: string;
  /** gedp_app on the same database: the app under test and tests/e2e/support. */
  appUrl: string;
  name: string;
  /** Same server and credentials, maintenance database "postgres" (for DROP/CREATE DATABASE). */
  maintenanceUrl: string;
}

/** Parses without echoing the input: a URL error would otherwise print the password. */
function parseUrl(raw: string, variable: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new Error(`${variable} is not a valid URL`);
  }
}

/** Throws unless `raw` is a local database whose name contains "e2e"; returns the database name. */
function assertLocalE2eUrl(raw: string, variable: string): string {
  const url = parseUrl(raw, variable);
  const name = decodeURIComponent(url.pathname.replace(/^\//, ""));
  // Query parameters such as ?host= can redirect pg to another server, so none are allowed.
  if (url.search) throw new Error(`${variable} must not contain query parameters`);
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error(`${variable} must point to a local host, got "${url.hostname}"`);
  }
  if (!SAFE_DB_NAME.test(name) || !name.includes("e2e")) {
    throw new Error(`${variable} database name must be lowercase [a-z0-9_] and contain "e2e", got "${name}"`);
  }
  return name;
}

/**
 * Validates E2E_DATABASE_URL (owner, default above) and E2E_APP_DATABASE_URL (default: the same
 * server as gedp_app without a password, which suits a local trust-auth cluster). Both must name
 * the same local "*e2e*" database; anything else throws before the first write.
 */
export function e2eDatabase(
  raw: string = process.env.E2E_DATABASE_URL || DEFAULT_E2E_DATABASE_URL,
  rawApp: string | undefined = process.env.E2E_APP_DATABASE_URL || undefined,
): E2eDatabase {
  const name = assertLocalE2eUrl(raw, "E2E_DATABASE_URL");
  const app = parseUrl(raw, "E2E_DATABASE_URL");
  app.username = APP_ROLE;
  app.password = "";
  const appUrl = rawApp ?? app.toString();
  const appName = assertLocalE2eUrl(appUrl, "E2E_APP_DATABASE_URL");
  const parsedApp = parseUrl(appUrl, "E2E_APP_DATABASE_URL");
  // Same server too: another local cluster's gedp_e2e would never be prepared by this run.
  if (appName !== name || parsedApp.host !== app.host) {
    throw new Error(`E2E_APP_DATABASE_URL must name the same server and database as E2E_DATABASE_URL (${name})`);
  }
  if (parsedApp.username !== APP_ROLE) throw new Error(`E2E_APP_DATABASE_URL must sign in as ${APP_ROLE}`);
  const maintenance = parseUrl(raw, "E2E_DATABASE_URL");
  maintenance.pathname = "/postgres";
  return { url: raw, appUrl, name, maintenanceUrl: maintenance.toString() };
}
