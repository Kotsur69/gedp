// Vitest globalSetup: bring the optional test database up to the latest migration once per run.
import { execSync } from "node:child_process";
import { Client } from "pg";
import { testDatabaseUrl } from "./test-db-url";

// Roles the privilege tests switch to with SET LOCAL ROLE (tests/unit/app-role.test.ts,
// tests/unit/bi-views.test.ts). Both are created NOLOGIN by the migrations.
const ASSUMED_ROLES = ["gedp_app", "gedp_bi"] as const;

/**
 * Since PostgreSQL 16 the creator of a role holds ADMIN on it but may not SET ROLE to it, so a
 * non-superuser owner (the local test cluster) needs this membership; CI's superuser has it anyway.
 * INHERIT FALSE: the owner gains no rights from it, it may only switch roles explicitly.
 * Runs only against the guarded local test database, never against dev or production.
 */
async function allowSwitchingToAppRoles(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`GRANT ${ASSUMED_ROLES.join(", ")} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
  } finally {
    await client.end();
  }
}

export default async function setup(): Promise<void> {
  const url = testDatabaseUrl();
  if (!url) {
    console.info("TEST_DATABASE_URL not set - DB-backed tests are skipped.");
    return;
  }
  // prisma.config.ts migrates MIGRATE_DATABASE_URL; set explicitly so .env never redirects it.
  execSync("npx prisma migrate deploy", { env: { ...process.env, MIGRATE_DATABASE_URL: url }, stdio: "inherit" });
  await allowSwitchingToAppRoles(url);
}
