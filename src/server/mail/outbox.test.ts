import { describe, expect, it, vi } from "vitest";
import { MailConfigError } from "./mailer";
import {
  DISPATCH_BATCH_SIZE,
  drainDueNotifications,
  enqueueNotification,
  enqueueNotifications,
  flushNotifications,
  mailErrorCode,
  MAX_BATCHES_PER_RUN,
  minRunDurationMs,
  OutboxMessageError,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  retryDelayMs,
  SEND_CONCURRENCY,
  worstCaseBatchMs,
  type OutboxDb,
  type OutboxMessage,
  type OutboxWriter,
} from "./outbox";

// The parts of the v2-10 outbox that need no database. Claiming, sending, backoff in SQL and the
// concurrent claim run against PostgreSQL in tests/unit/notification-outbox.test.ts.

const MESSAGE: OutboxMessage = {
  kind: "wf07.approved",
  recipientEmployeeId: 2,
  to: "anna@example.com",
  subject: "GEDP 2027: approved",
  text: "Body",
  dedupeKey: "wf07:1:2",
};

function recordingWriter(ids: bigint[] = [BigInt(1)]) {
  const createManyAndReturn = vi.fn(async () => ids.map((id) => ({ id })));
  return { writer: { notificationOutbox: { createManyAndReturn } } as unknown as OutboxWriter, createManyAndReturn };
}

describe("retryDelayMs - exponential backoff", () => {
  it("doubles from the base delay and stops at the cap", () => {
    expect(retryDelayMs(1)).toBe(RETRY_BASE_DELAY_MS);
    expect(retryDelayMs(2)).toBe(2 * RETRY_BASE_DELAY_MS);
    expect(retryDelayMs(5)).toBe(16 * RETRY_BASE_DELAY_MS);
    expect(retryDelayMs(50)).toBe(RETRY_MAX_DELAY_MS);
    expect(retryDelayMs(0)).toBe(RETRY_BASE_DELAY_MS);
  });
});

describe("mailErrorCode - name and code only", () => {
  it("never carries the raw message", () => {
    const error = Object.assign(new Error("550 no such user anna@example.com"), { code: "EENVELOPE" });
    expect(mailErrorCode(error)).toBe("Error:EENVELOPE");
    expect(mailErrorCode(new MailConfigError("MAIL_TRANSPORT is not set"))).toBe("MailConfigError");
    expect(mailErrorCode(Object.assign(new Error("x"), { code: 535 }))).toBe("Error:535");
    expect(mailErrorCode("plain string")).toBe("string");
  });

  it("keeps a hostile name or code to a short safe token", () => {
    const error = Object.assign(new Error("x"), { name: "Evil\nName <a@example.com>", code: "x".repeat(500) });
    const code = mailErrorCode(error);
    expect(code).toMatch(/^[\w.:-]+$/);
    expect(code.length).toBeLessThanOrEqual(100);
    expect(mailErrorCode(Object.assign(new Error("x"), { code: { nested: true } }))).toBe("Error");
  });
});

describe("enqueueNotifications - validated before the row exists", () => {
  it("writes valid messages with ON CONFLICT DO NOTHING and returns the new ids", async () => {
    const { writer, createManyAndReturn } = recordingWriter([BigInt(7)]);
    expect(await enqueueNotifications(writer, [MESSAGE])).toEqual([BigInt(7)]);
    expect(createManyAndReturn).toHaveBeenCalledWith({
      data: [
        {
          kind: "wf07.approved",
          recipientEmployeeId: 2,
          toAddress: "anna@example.com",
          subject: "GEDP 2027: approved",
          bodyText: "Body",
          dedupeKey: "wf07:1:2",
        },
      ],
      skipDuplicates: true,
      select: { id: true },
    });
  });

  it("returns null for a message whose dedupe key was already queued", async () => {
    const { writer } = recordingWriter([]);
    expect(await enqueueNotification(writer, MESSAGE)).toBeNull();
  });

  it("an empty list touches nothing", async () => {
    const { writer, createManyAndReturn } = recordingWriter();
    expect(await enqueueNotifications(writer, [])).toEqual([]);
    expect(createManyAndReturn).not.toHaveBeenCalled();
  });

  it.each([
    ["kind", { kind: "WF07 approved" }, OutboxMessageError],
    ["empty dedupe key", { dedupeKey: "" }, OutboxMessageError],
    ["long dedupe key", { dedupeKey: "k".repeat(201) }, OutboxMessageError],
    ["two recipients", { to: "a@example.com, b@example.com" }, MailConfigError],
    ["header injection", { subject: "Hi\r\nBcc: x@example.com" }, MailConfigError],
    ["empty body", { text: "" }, MailConfigError],
  ])("refuses a bad %s, so the action rolls back instead of queuing it", async (_label, change, type) => {
    const { writer, createManyAndReturn } = recordingWriter();
    await expect(enqueueNotifications(writer, [MESSAGE, { ...MESSAGE, ...change }])).rejects.toBeInstanceOf(type);
    expect(createManyAndReturn).not.toHaveBeenCalled();
  });
});

describe("flushNotifications", () => {
  it("with no ids does nothing at all", async () => {
    const untouched = {} as OutboxDb;
    const mailer = vi.fn();
    expect(await flushNotifications(untouched, [], { mailer })).toEqual({ claimed: 0, sent: 0, retrying: 0, failed: 0, fenced: 0 });
    expect(mailer).not.toHaveBeenCalled();
  });

  it("logs a database error by name and code and resolves null", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = {
      $queryRaw: async () => {
        throw Object.assign(new Error("connection to anna@example.com reset"), { code: "P1017" });
      },
    } as unknown as OutboxDb;
    expect(await flushNotifications(db, [BigInt(1)], { mailer: () => ({ transport: "dev", send: async () => undefined }) })).toBeNull();
    expect(log).toHaveBeenCalledWith("[mail] outbox flush of 1 row(s) failed: Error:P1017");
    log.mockRestore();
  });
});

describe("drainDueNotifications - one cron run (v2-10a)", () => {
  // Five minutes, like the route's maxDuration on Vercel Hobby.
  const MAX_DURATION_MS = 300_000;
  const okMailer = () => ({ transport: "dev" as const, send: async () => undefined });

  /**
   * Fake database for the batch loop: the claim query (the only one with the "due" CTE) hands out
   * the next scripted batch of rows, the reap finds nothing, every result write hits its row.
   */
  function scriptedDb(batchSizes: readonly number[], onClaim: () => void = () => undefined) {
    const claims = vi.fn(onClaim);
    let nextId = 1;
    let call = 0;
    const db = {
      $queryRaw: async (strings: TemplateStringsArray) => {
        if (!strings.join("").includes("WITH due AS")) return [];
        claims();
        const size = batchSizes[call++] ?? 0;
        return Array.from({ length: size }, () => ({
          id: BigInt(nextId++),
          kind: "wf07.approved",
          toAddress: "anna@example.com",
          subject: "GEDP 2027: approved",
          bodyText: "Body",
          attempts: 1,
        }));
      },
      $executeRaw: async () => 1,
    } as unknown as OutboxDb;
    return { db, claims };
  }

  it("keeps claiming while batches come back full and adds the totals up", async () => {
    const { db, claims } = scriptedDb([DISPATCH_BATCH_SIZE, DISPATCH_BATCH_SIZE, 7]);

    const summary = await drainDueNotifications(db, { maxDurationMs: MAX_DURATION_MS, mailer: okMailer });

    expect(summary).toEqual({ claimed: 2 * DISPATCH_BATCH_SIZE + 7, sent: 2 * DISPATCH_BATCH_SIZE + 7, retrying: 0, failed: 0, fenced: 0, batches: 3 });
    expect(claims).toHaveBeenCalledTimes(3);
  });

  it("stops after one claim when nothing is due", async () => {
    const { db, claims } = scriptedDb([]);

    const summary = await drainDueNotifications(db, { maxDurationMs: MAX_DURATION_MS, mailer: okMailer });

    expect(summary).toEqual({ claimed: 0, sent: 0, retrying: 0, failed: 0, fenced: 0, batches: 1 });
    expect(claims).toHaveBeenCalledTimes(1);
  });

  it("stops at MAX_BATCHES_PER_RUN even when the queue is still full", async () => {
    const { db, claims } = scriptedDb(Array.from({ length: MAX_BATCHES_PER_RUN + 5 }, () => 2));

    const summary = await drainDueNotifications(db, { maxDurationMs: MAX_DURATION_MS, mailer: okMailer, limit: 2 });

    expect(summary.batches).toBe(MAX_BATCHES_PER_RUN);
    expect(claims).toHaveBeenCalledTimes(MAX_BATCHES_PER_RUN);
  });

  it("starts a batch at the last allowed moment, and none after it", async () => {
    // A batch may start up to 120 s into the run (300 s - 150 s worst-case batch - 30 s margin).
    // Each claim takes 40 s here: batches start at 0, 40, 80 and 120 s; the one due at 160 s never does.
    const start = Date.UTC(2027, 0, 4, 6, 0, 0);
    let elapsedMs = 0;
    const now = () => new Date(start + elapsedMs);
    const full = Array.from({ length: MAX_BATCHES_PER_RUN }, () => DISPATCH_BATCH_SIZE);
    const { db, claims } = scriptedDb(full, () => {
      elapsedMs += 40_000;
    });

    const summary = await drainDueNotifications(db, { maxDurationMs: MAX_DURATION_MS, mailer: okMailer, now });

    expect(MAX_DURATION_MS - minRunDurationMs()).toBe(120_000);
    expect(summary.batches).toBe(4);
    expect(claims).toHaveBeenCalledTimes(4);
  });

  it("passes the send timeout through: a hanging send counts as retrying", async () => {
    const { db } = scriptedDb([1]);
    const hanging = () => ({ transport: "smtp" as const, send: () => new Promise<void>(() => undefined) });

    const summary = await drainDueNotifications(db, { maxDurationMs: MAX_DURATION_MS, mailer: hanging, timeoutMs: 10 });

    expect(summary).toEqual({ claimed: 1, sent: 0, retrying: 1, failed: 0, fenced: 0, batches: 1 });
  });

  it("counts a result that a newer claim fenced off (0 rows written) as fenced, not sent", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { db: scripted } = scriptedDb([3]);
    let writes = 0;
    // The second result write finds its row taken by a newer claim.
    const db = { ...scripted, $executeRaw: async () => (writes++ === 1 ? 0 : 1) } as OutboxDb;

    const summary = await drainDueNotifications(db, { maxDurationMs: MAX_DURATION_MS, mailer: okMailer });

    expect(summary).toEqual({ claimed: 3, sent: 2, retrying: 0, failed: 0, fenced: 1, batches: 1 });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[mail\] outbox row \d+ \(wf07\.approved\): result of attempt 1 fenced off/));
    log.mockRestore();
  });

  it.each([
    ["a duration too short for one worst-case batch", { maxDurationMs: minRunDurationMs() - 1 }],
    ["a duration that is not a number", { maxDurationMs: Number.NaN }],
    ["a batch limit of 0", { maxDurationMs: MAX_DURATION_MS, limit: 0 }],
    ["a fractional batch limit", { maxDurationMs: MAX_DURATION_MS, limit: 1.5 }],
    ["a batch cap of 0", { maxDurationMs: MAX_DURATION_MS, maxBatches: 0 }],
  ])("refuses %s before touching the database", async (_label, options) => {
    const { db, claims } = scriptedDb([1]);

    await expect(drainDueNotifications(db, { ...options, mailer: okMailer })).rejects.toBeInstanceOf(RangeError);
    expect(claims).not.toHaveBeenCalled();
    // The same fake does claim with sane options, so the assertion above is not vacuous.
    await drainDueNotifications(db, { maxDurationMs: MAX_DURATION_MS, mailer: okMailer });
    expect(claims).toHaveBeenCalledTimes(1);
  });

  it("passes a database error on after logging what the run had done, counts only", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { db: healthy } = scriptedDb([DISPATCH_BATCH_SIZE]);
    let calls = 0;
    const db = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join("").includes("WITH due AS") && calls++ === 1) {
          throw Object.assign(new Error("connection to anna@example.com reset"), { code: "P1017" });
        }
        return healthy.$queryRaw(strings, ...values);
      },
      $executeRaw: healthy.$executeRaw,
    } as unknown as OutboxDb;

    await expect(drainDueNotifications(db, { maxDurationMs: MAX_DURATION_MS, mailer: okMailer })).rejects.toThrow(
      "connection to anna@example.com reset",
    );
    expect(log).toHaveBeenCalledWith(
      `[mail] outbox run stopped after 1 batch(es), ${DISPATCH_BATCH_SIZE} sent: Error:P1017`,
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain("anna@example.com");
    log.mockRestore();
  });

  it("sizes the worst case from the batch, the send concurrency and the send timeout", () => {
    expect(worstCaseBatchMs(DISPATCH_BATCH_SIZE, 1_000)).toBe(Math.ceil(DISPATCH_BATCH_SIZE / SEND_CONCURRENCY) * 1_000);
    expect(worstCaseBatchMs(1, 1_000)).toBe(1_000);
    expect(minRunDurationMs(1, 1_000)).toBeGreaterThan(worstCaseBatchMs(1, 1_000));
  });
});
