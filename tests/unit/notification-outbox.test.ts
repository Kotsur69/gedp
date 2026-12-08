// v2-10 notification outbox against real PostgreSQL: the row commits and rolls back with the
// action's transaction, the dispatcher marks SENT / retries with backoff / gives up as FAILED, and
// FOR UPDATE SKIP LOCKED plus the claim lease mean two dispatchers never send the same row.
// DB-backed; skipped without TEST_DATABASE_URL (see tests/setup/test-db-url.ts).
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { APP_DB_ROLE } from "@/env";
import { createDevMailer, MailRejectedError, MailTimeoutError, type Mailer, type MailMessage } from "@/server/mail/mailer";
import {
  CLAIM_LEASE_MS,
  DISPATCH_BATCH_SIZE,
  drainDueNotifications,
  enqueueNotification,
  enqueueNotifications,
  flushNotifications,
  LEASE_EXHAUSTED,
  MAX_SEND_ATTEMPTS,
  retryDelayMs,
  retryDueNotifications,
  SEND_CONCURRENCY,
  type OutboxMessage,
} from "@/server/mail/outbox";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../setup/db-client";
import { testDatabaseUrl } from "../setup/test-db-url";

// The dispatcher compares and writes instants in SQL. Its connection runs in a zone far from UTC
// (and from the Warsaw zone of a local cluster), so a time written without an offset - Prisma's
// pg adapter does that for DateTime - would show up as a 5.5 hour error in these tests, on CI too.
const FAR_FROM_UTC = "Asia/Kolkata";

function createZonedTestDb(): PrismaClient {
  const connectionString = testDatabaseUrl();
  if (!connectionString) throw new Error("TEST_DATABASE_URL is not set");
  return new PrismaClient({ adapter: new PrismaPg({ connectionString, options: `-c TimeZone=${FAR_FROM_UTC}` }) });
}

class RollbackSignal extends Error {}

const message = (n: number, extra: Partial<OutboxMessage> = {}): OutboxMessage => ({
  kind: "wf07.toValidate",
  recipientEmployeeId: null,
  to: `person${n}@example.com`,
  subject: `GEDP 2027: document ${n}`,
  text: `Body ${n}`,
  dedupeKey: `test:${n}`,
  ...extra,
});

/** A mailer whose every send fails with the given error. */
const failingWith = (error: unknown): Mailer => ({
  transport: "smtp",
  send: async () => {
    throw error;
  },
});

/** Records sends after a short wait, so two dispatchers really overlap. */
function slowRecorder(sent: string[], delayMs = 40): Mailer {
  return {
    transport: "smtp",
    send: async (mail: MailMessage) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      sent.push(mail.to);
    },
  };
}

const at = (base: Date, offsetMs: number) => () => new Date(base.getTime() + offsetMs);

// A new row's first due time comes from the database clock (transaction_timestamp(), rounded to the
// millisecond), the dispatcher's "now" from the app clock. Locally Postgres runs 0.6-1.6 ms ahead of
// Node's Date.now() (measured 2026-12-08), so a run started right after an enqueue sometimes saw
// the new rows as not due yet. The cron runs minutes later in production, and the post-action flush
// picks rows by id, so only tests are that fast. A test that expects fresh rows to be due runs on
// this clock, a second ahead.
const CLOCK_SKEW_MARGIN_MS = 1_000;
const pastClockSkew = () => new Date(Date.now() + CLOCK_SKEW_MARGIN_MS);

describe.runIf(hasTestDb)("notification outbox (v2-10)", () => {
  let db: PrismaClient;
  let other: PrismaClient;

  async function enqueue(...messages: OutboxMessage[]): Promise<bigint[]> {
    return db.$transaction((tx) => enqueueNotifications(tx, messages));
  }

  const row = (id: bigint) => db.notificationOutbox.findUniqueOrThrow({ where: { id } });

  /** Epoch milliseconds read in SQL (Prisma reads of timestamptz shift in a non-UTC session). */
  async function times(id: bigint): Promise<{ nextAttemptAt: number; sentAt: number | null; createdAt: number }> {
    const [found] = await db.$queryRaw<{ nextAttemptAt: number; sentAt: number | null; createdAt: number }[]>`
      SELECT round(extract(epoch FROM next_attempt_at) * 1000)::float8 AS "nextAttemptAt",
             round(extract(epoch FROM sent_at) * 1000)::float8 AS "sentAt",
             round(extract(epoch FROM created_at) * 1000)::float8 AS "createdAt"
      FROM notification_outbox WHERE id = ${id}`;
    if (!found) throw new Error(`no outbox row ${id}`);
    return found;
  }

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

  describe("enqueue is part of the caller's transaction", () => {
    it("rolls back with the transaction: an aborted action leaves no mail", async () => {
      await db
        .$transaction(async (tx) => {
          await enqueueNotification(tx, message(1));
          throw new RollbackSignal();
        })
        .catch((error: unknown) => {
          if (!(error instanceof RollbackSignal)) throw error;
        });
      expect(await db.notificationOutbox.count()).toBe(0);
    });

    it("commits with the transaction as a PENDING row that is due now", async () => {
      const before = Date.now();
      const [id] = await enqueue(message(1));
      const queued = await row(id);
      expect(queued).toMatchObject({
        kind: "wf07.toValidate",
        toAddress: "person1@example.com",
        subject: "GEDP 2027: document 1",
        bodyText: "Body 1",
        status: "PENDING",
        attempts: 0,
        sentAt: null,
        lastErrorCode: null,
      });
      const queuedAt = await times(id);
      expect(queuedAt.nextAttemptAt).toBeLessThanOrEqual(Date.now() + 1000);
      expect(queuedAt.createdAt).toBeGreaterThanOrEqual(before - 1000);
      expect(queuedAt.createdAt).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it("a repeated dedupe key is a no-op that does not abort the caller's transaction", async () => {
      await enqueue(message(1));
      const [second, countInSameTx] = await db.$transaction(async (tx) => {
        const id = await enqueueNotification(tx, message(1, { subject: "another subject" }));
        // A failed INSERT would have aborted the transaction and this query would throw.
        return [id, await tx.notificationOutbox.count()] as const;
      });
      expect(second).toBeNull();
      expect(countInSameTx).toBe(1);
      expect((await db.notificationOutbox.findFirstOrThrow()).subject).toBe("GEDP 2027: document 1");
    });

    it("works as the least-privilege app role (RLS policy, table and sequence grants)", async () => {
      const ids = await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${APP_DB_ROLE}`);
        return enqueueNotifications(tx, [message(1), message(2)]);
      });
      expect(ids).toHaveLength(2);
    });

    it("keeps the recipient's employee id, and survives the employee's deletion (SET NULL)", async () => {
      const people = await insertPeople(db, [{ amei: "OUTBOX1", managerAmei: null }]);
      const employeeId = people.get("OUTBOX1")!;
      const [id] = await enqueue(message(1, { recipientEmployeeId: employeeId }));
      expect((await row(id)).recipientEmployeeId).toBe(employeeId);
      await db.employee.delete({ where: { id: employeeId } });
      expect(await row(id)).toMatchObject({ recipientEmployeeId: null, status: "PENDING" });
    });

    it("the database refuses rows that break the dispatcher's invariants", async () => {
      const base = { kind: "wf07.approved", toAddress: "a@example.com", subject: "s", bodyText: "b" };
      await expect(db.notificationOutbox.create({ data: { ...base, subject: "a\r\nBcc: x@example.com" } })).rejects.toThrow();
      await expect(db.notificationOutbox.create({ data: { ...base, status: "SENT" } })).rejects.toThrow();
      await expect(db.notificationOutbox.create({ data: { ...base, attempts: -1 } })).rejects.toThrow();
      await expect(db.notificationOutbox.create({ data: { ...base, lastErrorCode: "x".repeat(101) } })).rejects.toThrow();
      await expect(db.notificationOutbox.create({ data: { ...base, kind: "WF07 approved" } })).rejects.toThrow();
      await expect(db.notificationOutbox.create({ data: { ...base, dedupeKey: "" } })).rejects.toThrow();
      await expect(db.notificationOutbox.create({ data: { ...base, status: "FAILED" } })).rejects.toThrow();
      expect(await db.notificationOutbox.count()).toBe(0);
    });
  });

  describe("dispatcher", () => {
    it("sends the flushed rows and marks them SENT", async () => {
      const before = Date.now();
      const ids = await enqueue(message(1), message(2));
      const dev = createDevMailer(() => undefined);
      const summary = await flushNotifications(db, ids, { mailer: () => dev });

      expect(summary).toEqual({ claimed: 2, sent: 2, retrying: 0, failed: 0 });
      expect(dev.outbox().map((mail) => mail.to).sort()).toEqual(["person1@example.com", "person2@example.com"]);
      expect(dev.outbox()[0]?.text).toMatch(/^Body \d$/);
      for (const id of ids) {
        expect(await row(id)).toMatchObject({ status: "SENT", attempts: 1, lastErrorCode: null });
        expect((await times(id)).sentAt).toBeGreaterThanOrEqual(before);
      }
    });

    it("a flush sends only the rows it names", async () => {
      const [mine] = await enqueue(message(1));
      const [notMine] = await enqueue(message(2));
      const dev = createDevMailer(() => undefined);
      await flushNotifications(db, [mine], { mailer: () => dev });
      expect(dev.outbox().map((mail) => mail.to)).toEqual(["person1@example.com"]);
      expect((await row(notMine)).status).toBe("PENDING");
    });

    it("a failed send goes back to PENDING with exponential backoff and the error code only", async () => {
      const [id] = await enqueue(message(1));
      const smtpError = Object.assign(new Error("535 auth failed for person1@example.com"), { code: "EAUTH" });
      const start = new Date();

      const firstRun = await flushNotifications(db, [id], { mailer: () => failingWith(smtpError), now: () => start });
      expect(firstRun).toMatchObject({ claimed: 1, retrying: 1 });
      expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 1, lastErrorCode: "Error:EAUTH" });
      expect((await times(id)).nextAttemptAt).toBe(start.getTime() + retryDelayMs(1));

      // Not due yet: a cron run before the backoff ends claims nothing.
      const early = await retryDueNotifications(db, {
        mailer: () => failingWith(smtpError),
        now: at(start, retryDelayMs(1) - 1),
      });
      expect(early.claimed).toBe(0);

      const later = start.getTime() + retryDelayMs(1);
      await retryDueNotifications(db, { mailer: () => failingWith(smtpError), now: () => new Date(later) });
      expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 2 });
      expect((await times(id)).nextAttemptAt).toBe(later + retryDelayMs(2));
      expect(retryDelayMs(2)).toBe(2 * retryDelayMs(1));

      const dev = createDevMailer(() => undefined);
      const delivered = later + retryDelayMs(2);
      await retryDueNotifications(db, { mailer: () => dev, now: () => new Date(delivered) });
      expect(await row(id)).toMatchObject({ status: "SENT", attempts: 3, lastErrorCode: null });
      expect((await times(id)).sentAt).toBe(delivered);
    });

    it(`gives up after ${MAX_SEND_ATTEMPTS} attempts: FAILED, logged with id and kind only`, async () => {
      const [id] = await enqueue(message(1));
      const error = Object.assign(new Error("timeout talking to person1@example.com"), { code: "ETIMEDOUT" });
      let clock = pastClockSkew().getTime();
      for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt += 1) {
        const summary = await retryDueNotifications(db, { mailer: () => failingWith(error), now: () => new Date(clock) });
        expect(summary.claimed).toBe(1);
        clock += retryDelayMs(attempt);
      }
      expect(await row(id)).toMatchObject({ status: "FAILED", attempts: MAX_SEND_ATTEMPTS, lastErrorCode: "Error:ETIMEDOUT" });
      expect(console.error).toHaveBeenCalledTimes(1);
      const line = String(vi.mocked(console.error).mock.calls[0]?.[0]);
      expect(line).toContain(`row ${id}`);
      expect(line).toContain("wf07.toValidate");
      expect(line).not.toContain("@example.com");
      expect(line).not.toContain("timeout talking");

      // FAILED rows are never claimed again.
      const after = await retryDueNotifications(db, { mailer: () => failingWith(error), now: () => new Date(clock + 1e9) });
      expect(after.claimed).toBe(0);
    });

    it("a timed-out send waits out the claim lease before its retry (the pooled send may still land)", async () => {
      const [id] = await enqueue(message(1));
      const start = new Date();
      await flushNotifications(db, [id], { mailer: () => failingWith(new MailTimeoutError(15_000)), now: () => start });
      expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 1, lastErrorCode: "MailTimeoutError" });
      expect((await times(id)).nextAttemptAt).toBe(start.getTime() + CLAIM_LEASE_MS);
      expect(retryDelayMs(1)).toBeLessThan(CLAIM_LEASE_MS);
    });

    it("a row whose last claim died mid-send is reaped as FAILED, never sent an extra time", async () => {
      const [id] = await enqueue(message(1));
      // As left by a dispatcher that claimed the final attempt and then crashed: lease ran out.
      await db.$executeRaw`
        UPDATE notification_outbox SET attempts = ${MAX_SEND_ATTEMPTS}, next_attempt_at = now() - interval '1 minute'
        WHERE id = ${id}`;
      const dev = createDevMailer(() => undefined);
      const summary = await retryDueNotifications(db, { mailer: () => dev });
      expect(summary.claimed).toBe(0);
      expect(dev.outbox()).toEqual([]);
      expect(await row(id)).toMatchObject({ status: "FAILED", attempts: MAX_SEND_ATTEMPTS, lastErrorCode: LEASE_EXHAUSTED });
      expect(console.error).toHaveBeenCalledWith(`[mail] outbox row ${id} (wf07.toValidate) failed for good`);
    });

    it("sends a large batch with bounded concurrency", async () => {
      await enqueue(...Array.from({ length: 12 }, (_, i) => message(i + 1)));
      let inFlight = 0;
      let peak = 0;
      const counting: Mailer = {
        transport: "smtp",
        send: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight -= 1;
        },
      };
      expect(await retryDueNotifications(db, { mailer: () => counting, now: pastClockSkew })).toMatchObject({
        claimed: 12,
        sent: 12,
      });
      expect(peak).toBeLessThanOrEqual(SEND_CONCURRENCY);
      expect(peak).toBeGreaterThan(1);
    });

    it("a recipient the server refuses fails for good at once (retrying cannot help)", async () => {
      const [id] = await enqueue(message(1));
      await flushNotifications(db, [id], { mailer: () => failingWith(new MailRejectedError()) });
      expect(await row(id)).toMatchObject({ status: "FAILED", attempts: 1, lastErrorCode: "MailRejectedError" });
    });

    it("a mailer configuration error claims nothing, so no attempt is burnt", async () => {
      const [id] = await enqueue(message(1));
      const broken = () => {
        throw new Error("MAIL_TRANSPORT is not set");
      };
      expect(await flushNotifications(db, [id], { mailer: broken })).toBeNull();
      await expect(retryDueNotifications(db, { mailer: broken })).rejects.toThrow("MAIL_TRANSPORT");
      expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 0 });
    });
  });

  describe("cron run (v2-10a)", () => {
    // The route's budget: five minutes, Vercel Hobby's function limit.
    const MAX_DURATION_MS = 300_000;

    it("drains more than one batch in one run and leaves rows that are not due yet", async () => {
      const due = 2 * DISPATCH_BATCH_SIZE + 3;
      await enqueue(...Array.from({ length: due }, (_, i) => message(i + 1)));
      const [later] = await enqueue(message(due + 1));
      await db.$executeRaw`UPDATE notification_outbox SET next_attempt_at = now() + interval '1 hour' WHERE id = ${later}`;
      const dev = createDevMailer(() => undefined);

      const summary = await drainDueNotifications(db, {
        maxDurationMs: MAX_DURATION_MS,
        mailer: () => dev,
        now: pastClockSkew,
      });

      expect(summary).toEqual({ claimed: due, sent: due, retrying: 0, failed: 0, batches: 3 });
      expect(new Set(dev.outbox().map((mail) => mail.to)).size).toBe(due);
      expect(await db.notificationOutbox.count({ where: { status: "SENT" } })).toBe(due);
      expect(await row(later)).toMatchObject({ status: "PENDING", attempts: 0 });
    });

    it("a failing transport does not spin: every row is tried once per run, then waits for its backoff", async () => {
      // Five rows in batches of two: the run needs three batches, and a failed row must not be
      // claimed again by a later batch of the same run (its next_attempt_at moved past now).
      const ids = await enqueue(...Array.from({ length: 5 }, (_, i) => message(i + 1)));
      const smtpError = Object.assign(new Error("421 try later"), { code: "EENVELOPE" });

      const summary = await drainDueNotifications(db, {
        maxDurationMs: MAX_DURATION_MS,
        mailer: () => failingWith(smtpError),
        limit: 2,
        now: pastClockSkew,
      });

      expect(summary).toEqual({ claimed: 5, sent: 0, retrying: 5, failed: 0, batches: 3 });
      for (const id of ids) expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 1 });
    });
  });

  describe("concurrency", () => {
    it("two dispatchers running at once send every row exactly once", async () => {
      const ids = await enqueue(...Array.from({ length: 20 }, (_, i) => message(i + 1)));
      const sent: string[] = [];
      const mailer = slowRecorder(sent);
      const [a, b] = await Promise.all([
        retryDueNotifications(db, { mailer: () => mailer, now: pastClockSkew }),
        retryDueNotifications(other, { mailer: () => mailer, now: pastClockSkew }),
      ]);

      expect(a.claimed + b.claimed).toBe(20);
      expect(sent).toHaveLength(20);
      expect(new Set(sent).size).toBe(20);
      const rows = await db.notificationOutbox.findMany({ where: { id: { in: ids } } });
      expect(rows.every((r) => r.status === "SENT" && r.attempts === 1)).toBe(true);
    });

    it("a row locked by another transaction is skipped, not waited for (SKIP LOCKED)", async () => {
      const [locked, free] = await enqueue(message(1), message(2));
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let lockTaken!: () => void;
      const taken = new Promise<void>((resolve) => {
        lockTaken = resolve;
      });
      const holder = other.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM notification_outbox WHERE id = ${locked} FOR UPDATE`;
          lockTaken();
          await released;
        },
        { timeout: 10_000 },
      );
      await taken;
      try {
        const dev = createDevMailer(() => undefined);
        const summary = await retryDueNotifications(db, { mailer: () => dev, now: pastClockSkew });
        expect(summary).toMatchObject({ claimed: 1, sent: 1 });
        expect(dev.outbox().map((mail) => mail.to)).toEqual(["person2@example.com"]);
      } finally {
        release();
        await holder;
      }
      expect(await row(locked)).toMatchObject({ status: "PENDING", attempts: 0 });
      expect((await row(free)).status).toBe("SENT");
    });

    it("a claimed row is leased: neither a flush nor the cron takes it while the lease runs", async () => {
      const [id] = await enqueue(message(1));
      let finish!: () => void;
      const hanging: Mailer = {
        transport: "smtp",
        send: () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      };
      const start = new Date();
      const first = flushNotifications(db, [id], { mailer: () => hanging, now: () => start });
      await vi.waitFor(async () => expect((await row(id)).attempts).toBe(1));

      const dev = createDevMailer(() => undefined);
      expect((await flushNotifications(db, [id], { mailer: () => dev }))?.claimed).toBe(0);
      expect((await retryDueNotifications(db, { mailer: () => dev, now: at(start, CLAIM_LEASE_MS - 1) })).claimed).toBe(0);
      finish();
      expect(await first).toMatchObject({ sent: 1 });
      expect(dev.outbox()).toEqual([]);
    });

    it("a dispatcher whose lease ran out cannot overwrite the newer claim's result (fencing)", async () => {
      const [id] = await enqueue(message(1));
      let failStale!: () => void;
      const stale: Mailer = {
        transport: "smtp",
        send: () =>
          new Promise<void>((_, reject) => {
            failStale = () => reject(Object.assign(new Error("late"), { code: "ECONNRESET" }));
          }),
      };
      const start = new Date();
      const staleRun = flushNotifications(db, [id], { mailer: () => stale, now: () => start });
      await vi.waitFor(async () => expect((await row(id)).attempts).toBe(1));

      // The first dispatcher hangs past its lease; the cron reclaims the row and delivers it.
      const dev = createDevMailer(() => undefined);
      await retryDueNotifications(db, { mailer: () => dev, now: at(start, CLAIM_LEASE_MS + 1) });
      expect(await row(id)).toMatchObject({ status: "SENT", attempts: 2 });

      // The stale send now fails: its result is fenced off, the row stays SENT.
      failStale();
      await staleRun;
      expect(await row(id)).toMatchObject({ status: "SENT", attempts: 2, lastErrorCode: null });
    });
  });
});
