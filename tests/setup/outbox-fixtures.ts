// Shared by the DB-backed notification outbox suites (tests/unit/notification-outbox*.test.ts).
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import type { Mailer } from "@/server/mail/mailer";
import type { OutboxMessage } from "@/server/mail/outbox";
import { testDatabaseUrl } from "./test-db-url";

// The dispatcher compares and writes instants in SQL. Its connection runs in a zone far from UTC
// (and from the Warsaw zone of a local cluster), so a time written without an offset - Prisma's
// pg adapter does that for DateTime - would show up as a 5.5 hour error in these tests, on CI too.
const FAR_FROM_UTC = "Asia/Kolkata";

export function createZonedTestDb(): PrismaClient {
  const connectionString = testDatabaseUrl();
  if (!connectionString) throw new Error("TEST_DATABASE_URL is not set");
  return new PrismaClient({ adapter: new PrismaPg({ connectionString, options: `-c TimeZone=${FAR_FROM_UTC}` }) });
}

export const message = (n: number, extra: Partial<OutboxMessage> = {}): OutboxMessage => ({
  kind: "wf07.toValidate",
  recipientEmployeeId: null,
  to: `person${n}@example.com`,
  subject: `GEDP 2027: document ${n}`,
  text: `Body ${n}`,
  dedupeKey: `test:${n}`,
  ...extra,
});

/** A mailer whose every send fails with the given error. */
export const failingWith = (error: unknown): Mailer => ({
  transport: "smtp",
  send: async () => {
    throw error;
  },
});

export interface OutboxTimes {
  nextAttemptAt: number;
  sentAt: number | null;
  createdAt: number;
}

/** A row's instants as epoch milliseconds, read in SQL (Prisma reads of timestamptz shift in a non-UTC session). */
export async function readTimes(db: PrismaClient, id: bigint): Promise<OutboxTimes> {
  const [found] = await db.$queryRaw<OutboxTimes[]>`
    SELECT round(extract(epoch FROM next_attempt_at) * 1000)::float8 AS "nextAttemptAt",
           round(extract(epoch FROM sent_at) * 1000)::float8 AS "sentAt",
           round(extract(epoch FROM created_at) * 1000)::float8 AS "createdAt"
    FROM notification_outbox WHERE id = ${id}`;
  if (!found) throw new Error(`no outbox row ${id}`);
  return found;
}

/** The database clock as epoch milliseconds. */
export async function dbClockMs(db: PrismaClient): Promise<number> {
  const [found] = await db.$queryRaw<{ ms: number }[]>`
    SELECT round(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`;
  return found.ms;
}
