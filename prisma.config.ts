import { existsSync } from "node:fs";
import { defineConfig } from "prisma/config";

// Prisma 7 no longer loads .env automatically; use Node's built-in loader (no dotenv dependency).
// .env.migrate holds the owner URL (MIGRATE_DATABASE_URL). Next never loads that file, so the
// running app cannot see owner credentials (src/env.ts refuses them in production).
// Neither file overrides a variable that is already set (CI, tests/setup/test-db.ts).
for (const file of [".env.migrate", ".env"]) {
  if (existsSync(file)) process.loadEnvFile(file);
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  // Migrations run as the schema owner. The app itself connects with DATABASE_URL as the
  // least-privilege role gedp_app (SEC-03), which cannot create or alter anything, so there is no
  // fallback to DATABASE_URL here. The seed script reads DATABASE_URL itself (it only writes data).
  // Optional on purpose: `prisma generate` (run by `npm run build`, e.g. on Vercel) needs no database.
  // Migrate commands fail with Prisma's own "missing datasource url" error when it is unset.
  datasource: {
    url: process.env.MIGRATE_DATABASE_URL,
  },
});
