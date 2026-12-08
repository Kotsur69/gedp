// v2-10c: the outbox dispatcher as production runs it - no injected clock, the app role. Every
// instant comes from the database clock, so an app instance whose clock is off can neither take a
// live lease nor push a retry to the wrong time; and gedp_app's column-level UPDATE covers every
// statement the dispatcher issues. DB-backed; skipped without TEST_DATABASE_URL.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { APP_DB_ROLE } from "@/env";
import { createDevMailer, MailRejectedError, type Mailer, type MailMessage } from "@/server/mail/mailer";
import {
  CLAIM_LEASE_MS,
  enqueueNotifications,
  flushNotifications,
  LEASE_EXHAUSTED,
  MAX_SEND_ATTEMPTS,
  retryDelayMs,
  retryDueNotifications,
  type OutboxMessage,
} from "@/server/mail/outbox";
import { createTestDb, hasTestDb, resetTestDb } from "../setup/db-client";
import { createZonedTestDb, dbClockMs, failingWith, message, readTimes } from "../setup/outbox-fixtures";

// Columns store milliseconds, the clocks microseconds: rounding moves an instant by under 1 ms.
const ROUNDING_MS = 1;
/** How far a misconfigured instance's clock is off in these tests. */
const APP_CLOCK_OFF_MS = 24 * 60 * 60_000;

/** Runs `work` while this process's Date is `offsetMs` off; timers stay real (the pg driver needs them). */
async function withAppClockOff<T>(offsetMs: number, work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + offsetMs);
    return await work();
  } finally {
    vi.useRealTimers();
  }
}

describe.runIf(hasTestDb)("notification outbox on the production clock and role (v2-10c)", () => {
  let db: PrismaClient;
  let other: PrismaClient;

  const enqueue = (...messages: OutboxMessage[]): Promise<bigint[]> =>
    db.$transaction((tx) => enqueueNotifications(tx, messages));
  const row = (id: bigint) => db.notificationOutbox.findUniqueOrThrow({ where: { id } });
  const times = (id: bigint) => readTimes(db, id);
  const dbNow = () => dbClockMs(db);

  beforeAll(async () => {
    db = createZonedTestDb();
    other = createTestDb();
    await resetTestDb(db);
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe("TRUNCATE TABLE notification_outbox RESTART IDENTITY");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    try {
      await db?.$executeRawUnsafe("TRUNCATE TABLE notification_outbox RESTART IDENTITY");
      await resetTestDb(db);
    } finally {
      await db?.$disconnect();
      await other?.$disconnect();
    }
  });

  it("leases from the database clock: an app clock a day ahead cannot take a live lease", async () => {
    const [id] = await enqueue(message(1));
    let finish!: () => void;
    const hanging: Mailer = {
      transport: "smtp",
      send: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    };
    const claimFrom = await dbNow();
    const first = flushNotifications(db, [id], { mailer: () => hanging });
    await vi.waitFor(async () => expect((await row(id)).attempts).toBe(1));
    const claimTo = await dbNow();
    const leaseEnd = (await times(id)).nextAttemptAt;
    expect(leaseEnd).toBeGreaterThanOrEqual(claimFrom + CLAIM_LEASE_MS - ROUNDING_MS);
    expect(leaseEnd).toBeLessThanOrEqual(claimTo + CLAIM_LEASE_MS + ROUNDING_MS);

    // Another instance whose clock runs a day ahead: on its own clock the lease is long over.
    const dev = createDevMailer(() => undefined);
    const ahead = await withAppClockOff(APP_CLOCK_OFF_MS, () => retryDueNotifications(other, { mailer: () => dev }));
    expect(ahead).toMatchObject({ claimed: 0 });
    expect(dev.outbox()).toEqual([]);

    const sendFrom = await dbNow();
    finish();
    expect(await first).toEqual({ claimed: 1, sent: 1, retrying: 0, failed: 0, fenced: 0 });
    const sentAt = (await times(id)).sentAt ?? Number.NaN;
    expect(sentAt).toBeGreaterThanOrEqual(sendFrom - ROUNDING_MS);
    expect(sentAt).toBeLessThanOrEqual((await dbNow()) + ROUNDING_MS);
  });

  it("backs a failed send off from the database clock, whatever the app clock says", async () => {
    const [id] = await enqueue(message(1));
    const from = await dbNow();
    const smtpError = Object.assign(new Error("x"), { code: "EAUTH" });
    await withAppClockOff(-APP_CLOCK_OFF_MS, () => flushNotifications(db, [id], { mailer: () => failingWith(smtpError) }));
    const to = await dbNow();
    const nextAttemptAt = (await times(id)).nextAttemptAt;
    expect(nextAttemptAt).toBeGreaterThanOrEqual(from + retryDelayMs(1) - ROUNDING_MS);
    expect(nextAttemptAt).toBeLessThanOrEqual(to + retryDelayMs(1) + ROUNDING_MS);
  });

  it("claims, sends, retries, fails and reaps as the least-privilege app role (column-level UPDATE)", async () => {
    const [ok, flaky, refused, exhausted] = await enqueue(message(1), message(2), message(3), message(4));
    // As left by a dispatcher that claimed the final attempt and then crashed: lease ran out.
    await db.$executeRaw`
      UPDATE notification_outbox SET attempts = ${MAX_SEND_ATTEMPTS}, next_attempt_at = now() - interval '1 minute'
      WHERE id = ${exhausted}`;
    const byAddress: Mailer = {
      transport: "smtp",
      send: async (mail: MailMessage) => {
        if (mail.to === "person2@example.com") throw Object.assign(new Error("421"), { code: "EENVELOPE" });
        if (mail.to === "person3@example.com") throw new MailRejectedError();
      },
    };

    const summary = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${APP_DB_ROLE}`);
      return retryDueNotifications(tx, { mailer: () => byAddress });
    });

    expect(summary).toEqual({ claimed: 3, sent: 1, retrying: 1, failed: 1, fenced: 0 });
    expect(await row(ok)).toMatchObject({ status: "SENT", attempts: 1 });
    expect(await row(flaky)).toMatchObject({ status: "PENDING", attempts: 1, lastErrorCode: "Error:EENVELOPE" });
    expect(await row(refused)).toMatchObject({ status: "FAILED", lastErrorCode: "MailRejectedError" });
    expect(await row(exhausted)).toMatchObject({ status: "FAILED", lastErrorCode: LEASE_EXHAUSTED });
  });
});
