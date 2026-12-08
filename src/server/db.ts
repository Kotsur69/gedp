import "server-only";
import { PrismaClient } from "@/generated/prisma/client";
import { createPgAdapter } from "@/server/db-adapter";

// One Prisma client per server process (also survives dev hot reloads). Created lazily, so
// `next build` without DATABASE_URL works; the first query fails loudly if it is missing.
const globalForDb = globalThis as unknown as { gedpDb?: PrismaClient };

// DATABASE_URL connects as the least-privilege role gedp_app (src/env.ts enforces it in production).
// On Supabase it goes through the transaction pooler (6543): every query here uses unnamed prepared
// statements and transaction-scoped locks only, so transaction mode is safe. The caps below date from
// the session pooler (15 clients in total, EMAXCONNSESSION when one stale dev process held 10) and stay
// as a budget for the pooler's server-side connections.
const DB_POOL_MAX_CONNECTIONS_LOCAL = 5;
// On Vercel every concurrent function instance opens its own pool, so 5 per instance hit the
// 15-client limit after three instances. One connection per instance, released quickly when idle.
const DB_POOL_MAX_CONNECTIONS_SERVERLESS = 1;
const DB_POOL_IDLE_TIMEOUT_MS = 5_000;

export function db(): PrismaClient {
  if (globalForDb.gedpDb) return globalForDb.gedpDb;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const isServerless = Boolean(process.env.VERCEL);
  // Every session in UTC, whatever the server's default zone (v2-10b, src/server/db-adapter.ts).
  const adapter = createPgAdapter({
    connectionString,
    max: isServerless ? DB_POOL_MAX_CONNECTIONS_SERVERLESS : DB_POOL_MAX_CONNECTIONS_LOCAL,
    idleTimeoutMillis: DB_POOL_IDLE_TIMEOUT_MS,
  });
  const client = new PrismaClient({ adapter });
  globalForDb.gedpDb = client;
  return client;
}
