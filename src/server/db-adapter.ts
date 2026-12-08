// No `server-only` guard on purpose: the plain-Node seed (prisma/seed.ts) and scripts build their
// clients here too, so every connection of the app is opened the same way.
import { PrismaPg } from "@prisma/adapter-pg";

/**
 * Startup option that pins each session to UTC (v2-10b). Prisma's pg adapter sends a DateTime as
 * UTC wall-clock text without an offset, and fills @default(now()) on the client the same way. In a
 * session of another zone PostgreSQL reads that text as local time: timestamptz values are stored
 * shifted, CURRENT_TIMESTAMP defaults of the timestamp(3) columns hold local time, and SQL
 * comparisons with now() are off by the offset. Supabase runs in UTC, an on-prem server may not.
 * The role default from migration 20261208200000_app_role_utc_timezone backs this up behind poolers
 * that ignore startup options.
 */
export const UTC_SESSION_OPTIONS = "-c TimeZone=UTC";

export interface PgAdapterConfig {
  connectionString: string;
  max?: number;
  idleTimeoutMillis?: number;
}

/**
 * The pg adapter for a PrismaClient, with every pooled connection in UTC. pg lets parameters in
 * the connection string override the config object, so an `options` parameter in the URL would
 * silently replace the UTC pin: such a URL is refused.
 */
export function createPgAdapter(config: PgAdapterConfig): PrismaPg {
  let url: URL;
  try {
    url = new URL(config.connectionString);
  } catch {
    // Never echo the string: it holds the password.
    throw new Error("The database URL is not a valid postgresql:// URL (special characters in the password must be percent-encoded)");
  }
  if (url.searchParams.has("options")) {
    throw new Error("The database URL must not set `options`: sessions are pinned to UTC in src/server/db-adapter.ts");
  }
  return new PrismaPg({ ...config, options: UTC_SESSION_OPTIONS });
}
