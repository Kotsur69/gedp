import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The batch loop and the SQL have their own tests (src/server/mail/outbox.test.ts,
// tests/unit/notification-outbox.test.ts); here only the route's contract: auth, status, body.
const drain = vi.hoisted(() => vi.fn());
const purge = vi.hoisted(() => vi.fn());
const fakeDb = vi.hoisted(() => ({ fake: "db" }));
vi.mock("@/server/db", () => ({ db: () => fakeDb }));
vi.mock("@/server/mail/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/mail/outbox")>()),
  drainDueNotifications: drain,
  purgeExpiredNotifications: purge,
}));

import { minRunDurationMs } from "@/server/mail/outbox";
import { GET, maxDuration } from "./route";

// Synthetic marker value; never part of a response or a log line.
const SECRET = "cronSecretMarker0123456789abcdefghijklmnopq";
const request = (authorization?: string) =>
  new Request("http://localhost/api/cron/outbox", {
    headers: authorization === undefined ? {} : { authorization },
  });

describe("GET /api/cron/outbox (v2-10a)", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", SECRET);
    drain.mockReset();
    purge.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["without an Authorization header", undefined],
    ["with a wrong bearer", "Bearer not-the-secret"],
    ["with the secret but no scheme", SECRET],
  ])("answers 401 %s and sends nothing", async (_label, header) => {
    const response = await GET(request(header));

    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
    expect(drain).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
  });

  it("answers 503 when CRON_SECRET is not configured, even to a bearer, and sends nothing", async () => {
    vi.stubEnv("CRON_SECRET", "");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await GET(request("Bearer "));

    expect(response.status).toBe(503);
    expect(drain).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("CRON_SECRET"));
  });

  it("with the right bearer drains the due rows within the function limit, purges expired rows and returns numbers only", async () => {
    drain.mockResolvedValue({ claimed: 54, sent: 50, retrying: 2, failed: 1, fenced: 1, batches: 2 });
    purge.mockResolvedValue(7);

    const response = await GET(request(`Bearer ${SECRET}`));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ claimed: 54, sent: 50, retrying: 2, failed: 1, fenced: 1, batches: 2, purged: 7 });
    expect(drain).toHaveBeenCalledWith(fakeDb, { maxDurationMs: maxDuration * 1_000 });
    expect(purge).toHaveBeenCalledWith(fakeDb);
  });

  it("copies only the counters, whatever else the summary carries", async () => {
    drain.mockResolvedValue({ claimed: 1, sent: 1, retrying: 0, failed: 0, fenced: 0, batches: 1, to: "anna@example.com" });
    purge.mockResolvedValue(0);

    const body = await (await GET(request(`Bearer ${SECRET}`))).json();

    expect(Object.keys(body).sort()).toEqual(["batches", "claimed", "failed", "fenced", "purged", "retrying", "sent"]);
  });

  it("answers 500 with the error name and code only, never the raw message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    drain.mockRejectedValue(Object.assign(new Error("connect to anna@example.com failed"), { code: "EAUTH" }));

    const response = await GET(request(`Bearer ${SECRET}`));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Error:EAUTH" });
    expect(log).toHaveBeenCalledWith("[cron] outbox run failed: Error:EAUTH");
    expect(JSON.stringify(log.mock.calls)).not.toContain("anna@example.com");
    expect(purge).not.toHaveBeenCalled();
  });

  it("answers 500 with the code only when the purge fails after the sends", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    drain.mockResolvedValue({ claimed: 0, sent: 0, retrying: 0, failed: 0, fenced: 0, batches: 1 });
    purge.mockRejectedValue(Object.assign(new Error("permission denied for table notification_outbox"), { code: "42501" }));

    const response = await GET(request(`Bearer ${SECRET}`));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Error:42501" });
    expect(log).toHaveBeenCalledWith("[cron] outbox run failed: Error:42501");
  });

  it("leaves room for one worst-case batch within Vercel Hobby's five-minute function limit", () => {
    // Raising the send timeout or the batch size past this would make every run a RangeError (500).
    expect(minRunDurationMs()).toBeLessThanOrEqual(maxDuration * 1_000);
    expect(maxDuration).toBeLessThanOrEqual(300);
  });
});
