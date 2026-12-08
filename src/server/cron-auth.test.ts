import * as crypto from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkCronAuthorization, cronAuthFailure } from "./cron-auth";

// Spy on the real comparison, so the tests can prove every check goes through it.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

// Synthetic marker value; the tests prove it never appears in a response or a log line.
const SECRET = "cronSecretMarker0123456789abcdefghijklmnopq";
const env = { CRON_SECRET: SECRET };
const request = (authorization?: string) =>
  new Request("http://localhost/api/cron/outbox", {
    headers: authorization === undefined ? {} : { authorization },
  });

afterEach(() => vi.restoreAllMocks());

describe("checkCronAuthorization", () => {
  it("accepts the exact bearer", () => {
    expect(checkCronAuthorization(`Bearer ${SECRET}`, SECRET)).toBe("authorized");
  });

  it.each([
    ["no header", null],
    ["an empty header", ""],
    ["the bare secret", SECRET],
    ["another scheme", `Basic ${SECRET}`],
    ["a lower-case scheme", `bearer ${SECRET}`],
    ["a wrong secret of the same length", `Bearer ${"x".repeat(SECRET.length)}`],
    ["a prefix of the secret", `Bearer ${SECRET.slice(0, -1)}`],
    ["the secret plus a character", `Bearer ${SECRET}x`],
    ["the secret twice", `Bearer ${SECRET}${SECRET}`],
  ])("refuses %s", (_label, header) => {
    expect(checkCronAuthorization(header, SECRET)).toBe("unauthorized");
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "  "],
  ])("is unconfigured when the secret is %s, whatever the header says", (_label, secret) => {
    expect(checkCronAuthorization("Bearer ", secret)).toBe("unconfigured");
    expect(checkCronAuthorization(`Bearer ${secret ?? ""}`, secret)).toBe("unconfigured");
  });

  it("compares in constant time over equal-length digests, also when the lengths differ", () => {
    const compare = vi.mocked(crypto.timingSafeEqual);
    compare.mockClear();

    checkCronAuthorization("Bearer short", SECRET);
    checkCronAuthorization(`Bearer ${SECRET}`, SECRET);

    expect(compare).toHaveBeenCalledTimes(2);
    for (const [left, right] of compare.mock.calls) {
      expect(left.byteLength).toBe(right.byteLength);
    }
  });
});

describe("cronAuthFailure", () => {
  it("lets the right bearer through", () => {
    expect(cronAuthFailure(request(`Bearer ${SECRET}`), env)).toBeNull();
  });

  it.each([
    ["without a header", undefined],
    ["with a wrong bearer", "Bearer wrong"],
  ])("answers 401 %s, with no body and no caching", async (_label, header) => {
    const response = cronAuthFailure(request(header), env);

    expect(response?.status).toBe(401);
    expect(response?.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
    expect(await response?.text()).toBe("");
  });

  it("answers 503 and logs the variable name only when no secret is configured", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = cronAuthFailure(request(`Bearer ${SECRET}`), {});

    expect(response?.status).toBe(503);
    expect(await response?.text()).toBe("");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("CRON_SECRET is not set"));
  });

  it("never logs on 401, so a scanner cannot flood the log with its guesses", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    cronAuthFailure(request(`Bearer ${SECRET.slice(1)}`), env);

    expect(log).not.toHaveBeenCalled();
  });

  it("reads process.env by default", () => {
    vi.stubEnv("CRON_SECRET", SECRET);
    try {
      expect(cronAuthFailure(request(`Bearer ${SECRET}`))).toBeNull();
      expect(cronAuthFailure(request("Bearer nope"))?.status).toBe(401);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("every /api/cron route is gated", () => {
  // The proxy lets /api/cron/* through without a session, so a route that forgets the bearer
  // check would be open to the internet. New cron routes (v2-23 reminders) are caught here.
  const CRON_DIR = join(process.cwd(), "src", "app", "api", "cron");
  const routeFiles = readdirSync(CRON_DIR, { recursive: true, encoding: "utf8" })
    .filter((file) => basename(file) === "route.ts")
    .map((file) => join(CRON_DIR, file));
  const HTTP_HANDLER = /export\s+(?:async\s+)?(?:function|const)\s+(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/g;
  const GATE_FIRST = /\(request: Request\): Promise<Response> \{\s*const refused = cronAuthFailure\(request\);\s*if \(refused\) return refused;/g;

  it("finds the cron routes", () => {
    expect(routeFiles.length).toBeGreaterThan(0);
  });

  it.each(routeFiles)("%s calls cronAuthFailure first in every handler", (file) => {
    const source = readFileSync(file, "utf8");
    const handlers = source.match(HTTP_HANDLER) ?? [];

    expect(handlers.length).toBeGreaterThan(0);
    expect(source.match(GATE_FIRST)?.length ?? 0).toBe(handlers.length);
  });
});
