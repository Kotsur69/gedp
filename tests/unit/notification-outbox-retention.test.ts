// Outbox retention (Q-12 interim, 2026-12-08): the cron purges SENT rows older than
// OUTBOX_RETENTION_DAYS by sent_at and FAILED rows by created_at, in batches; PENDING rows and
// anything newer stay. DB-backed; skipped without TEST_DATABASE_URL.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { APP_DB_ROLE } from "@/env";
import { enqueueNotifications, OUTBOX_RETENTION_DAYS, purgeExpiredNotifications } from "@/server/mail/outbox";
import { hasTestDb, resetTestDb } from "../setup/db-client";
import { createZonedTestDb, message } from "../setup/outbox-fixtures";

const DAY_MS = 24 * 60 * 60_000;

describe.runIf(hasTestDb)("notification outbox retention", () => {
  let db: PrismaClient;
  // One fixed "now" for the purge; every row's instant is set relative to it.
  const now = new Date();
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
  const clock = () => now;

  async function queue(n: number): Promise<bigint> {
    const [id] = await db.$transaction((tx) => enqueueNotifications(tx, [message(n)]));
    return id;
  }

  async function sentRow(n: number, sentDaysAgo: number): Promise<bigint> {
    const id = await queue(n);
    await db.$executeRaw`
      UPDATE notification_outbox SET status = 'SENT', attempts = 1, sent_at = ${daysAgo(sentDaysAgo)}::timestamptz
      WHERE id = ${id}`;
    return id;
  }

  async function failedRow(n: number, createdDaysAgo: number): Promise<bigint> {
    const id = await queue(n);
    await db.$executeRaw`
      UPDATE notification_outbox
      SET status = 'FAILED', attempts = 10, last_error_code = 'Error:EAUTH', created_at = ${daysAgo(createdDaysAgo)}::timestamptz
      WHERE id = ${id}`;
    return id;
  }

  async function pendingRow(n: number, createdDaysAgo: number): Promise<bigint> {
    const id = await queue(n);
    await db.$executeRaw`
      UPDATE notification_outbox SET created_at = ${daysAgo(createdDaysAgo)}::timestamptz WHERE id = ${id}`;
    return id;
  }

  const remainingIds = async () =>
    (await db.notificationOutbox.findMany({ select: { id: true }, orderBy: { id: "asc" } })).map((r) => r.id);

  beforeAll(async () => {
    db = createZonedTestDb();
    await resetTestDb(db);
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe("TRUNCATE TABLE notification_outbox RESTART IDENTITY");
  });

  afterAll(async () => {
    try {
      await db?.$executeRawUnsafe("TRUNCATE TABLE notification_outbox RESTART IDENTITY");
      await resetTestDb(db);
    } finally {
      await db?.$disconnect();
    }
  });

  it("deletes only SENT and FAILED rows past the retention period; PENDING and newer rows stay", async () => {
    const past = OUTBOX_RETENTION_DAYS + 1;
    const oldSent = await sentRow(1, past);
    const recentSent = await sentRow(2, OUTBOX_RETENTION_DAYS - 1);
    const boundarySent = await sentRow(3, OUTBOX_RETENTION_DAYS);
    const oldFailed = await failedRow(4, past);
    const recentFailed = await failedRow(5, 10);
    const oldPending = await pendingRow(6, 2 * OUTBOX_RETENTION_DAYS);
    // An old row sent recently counts from sent_at, not created_at.
    const lateSent = await sentRow(7, 1);
    await db.$executeRaw`UPDATE notification_outbox SET created_at = ${daysAgo(past)}::timestamptz WHERE id = ${lateSent}`;

    expect(await purgeExpiredNotifications(db, { now: clock })).toBe(2);

    const remaining = await remainingIds();
    expect(remaining).not.toContain(oldSent);
    expect(remaining).not.toContain(oldFailed);
    expect(remaining).toEqual([recentSent, boundarySent, recentFailed, oldPending, lateSent]);
  });

  it("purges in batches and stops at the batch cap; the next run takes the rest", async () => {
    for (let n = 1; n <= 5; n += 1) await sentRow(n, OUTBOX_RETENTION_DAYS + n);

    expect(await purgeExpiredNotifications(db, { now: clock, batchSize: 2, maxBatches: 2 })).toBe(4);
    expect(await remainingIds()).toHaveLength(1);
    expect(await purgeExpiredNotifications(db, { now: clock, batchSize: 2, maxBatches: 2 })).toBe(1);
    expect(await remainingIds()).toEqual([]);
  });

  it("runs as the least-privilege app role on the database clock", async () => {
    await sentRow(1, OUTBOX_RETENTION_DAYS + 1);
    const kept = await sentRow(2, 1);

    const purged = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${APP_DB_ROLE}`);
      return purgeExpiredNotifications(tx);
    });

    expect(purged).toBe(1);
    expect(await remainingIds()).toEqual([kept]);
  });

  it("refuses a batch size or cap below 1 instead of looping or doing nothing", async () => {
    await expect(purgeExpiredNotifications(db, { batchSize: 0 })).rejects.toThrow(RangeError);
    await expect(purgeExpiredNotifications(db, { maxBatches: 0 })).rejects.toThrow(RangeError);
  });
});
