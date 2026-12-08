import { describe, expect, it, vi } from "vitest";
import { MailConfigError } from "./mailer";
import {
  enqueueNotification,
  enqueueNotifications,
  flushNotifications,
  mailErrorCode,
  OutboxMessageError,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  retryDelayMs,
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
    expect(await flushNotifications(untouched, [], { mailer })).toEqual({ claimed: 0, sent: 0, retrying: 0, failed: 0 });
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
