// Prepares the local E2E database before Playwright's web server starts (playwright.config.ts runs
// `tsx tests/setup/e2e-db.ts && <build + start>`). A top-level webServer starts before globalSetup,
// so this cannot be a globalSetup: the app would boot against a missing or half-migrated database.
//
// Every run starts from the same state: DROP + CREATE, migrate as the owner, synthetic seed, and
// gedp_app (created NOLOGIN by the migrations) allowed to sign in, as on the production server.
// Nothing here ever reaches Supabase: e2eDatabase() accepts only a local "*e2e*" database.
import { execSync } from "node:child_process";
import { Client } from "pg";
import { e2eDatabase } from "./e2e-db-url";

async function recreateDatabase(maintenanceUrl: string, name: string): Promise<void> {
  const client = new Client({ connectionString: maintenanceUrl });
  try {
    await client.connect();
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot reach the local E2E Postgres (${reason}). Is it running? See README, "E2E tests".`);
  }
  try {
    // FORCE ends sessions left behind by a killed server of an earlier run.
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }
}

/** Roles are cluster-wide: this only touches the local E2E cluster that e2eDatabase() accepted. */
async function enableAppLogin(ownerUrl: string): Promise<void> {
  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("ALTER ROLE gedp_app LOGIN");
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const db = e2eDatabase();
  console.info(`E2E database: recreating ${db.name}, migrating and seeding`);
  await recreateDatabase(db.maintenanceUrl, db.name);
  // Explicit env: prisma.config.ts and the seed never override a variable that is already set,
  // so .env / .env.migrate (Supabase) cannot redirect either step.
  const env = { ...process.env, MIGRATE_DATABASE_URL: db.url, DATABASE_URL: db.url };
  execSync("npx prisma migrate deploy", { env, stdio: "inherit" });
  // The seed imports the generated client (git-ignored): a fresh clone or a pulled schema change
  // would otherwise seed with a missing or stale client. `npm run build` generates it again, cheaply.
  execSync("npx prisma generate", { env, stdio: "inherit" });
  execSync("npx tsx prisma/seed.ts", { env, stdio: "inherit" });
  await enableAppLogin(db.url);
}

main().catch((error: unknown) => {
  console.error("E2E database preparation failed:", error);
  process.exit(1);
});
