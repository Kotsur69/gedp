import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INTERNAL_RENDER_HEADER,
  type InternalRenderTarget,
  internalOrigin,
  internalRenderToken,
  isInternalRender,
  renderWithStatus,
} from "./status-render";

const SECRET = "s".repeat(32);
const ORIGIN = "http://127.0.0.1:3000";
const TARGET: InternalRenderTarget = {
  method: "GET",
  pathAndSearch: "/pl/admin/import?q=1",
  csp: "default-src 'self'; script-src 'nonce-abc'",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Flips the last hex digit, so the value differs from `token` in exactly one place. */
function flipLast(token: string): string {
  return `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
}

describe("internalOrigin", () => {
  it("is loopback on the server's own port, never the request host", () => {
    expect(internalOrigin({ PORT: "3100" })).toBe("http://127.0.0.1:3100");
    expect(internalOrigin({})).toBe("http://127.0.0.1:3000");
  });

  it("can be configured, but only as an origin", () => {
    expect(internalOrigin({ GEDP_INTERNAL_ORIGIN: "http://10.0.0.5:8080/ignored/path" })).toBe("http://10.0.0.5:8080");
    expect(() => internalOrigin({ GEDP_INTERNAL_ORIGIN: "not a url" })).toThrow();
  });
});

describe("internalRenderToken", () => {
  it("is a stable HMAC, never the secret itself", async () => {
    const token = await internalRenderToken(TARGET, SECRET);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).not.toContain(SECRET);
    expect(await internalRenderToken(TARGET, SECRET)).toBe(token);
    expect(await internalRenderToken(TARGET, "t".repeat(32))).not.toBe(token);
  });

  it("is bound to the method, the page and the CSP", async () => {
    const token = await internalRenderToken(TARGET, SECRET);
    for (const other of [
      { ...TARGET, method: "HEAD" },
      { ...TARGET, pathAndSearch: "/pl/admin/employees" },
      { ...TARGET, pathAndSearch: "/pl/admin/import?q=2" },
      { ...TARGET, csp: "default-src *" },
    ]) {
      expect(await internalRenderToken(other, SECRET)).not.toBe(token);
    }
  });

  it("fails loudly without a secret", async () => {
    await expect(internalRenderToken(TARGET, "")).rejects.toThrow(/AUTH_SECRET/);
  });
});

describe("isInternalRender", () => {
  const headers = (value?: string) => new Headers(value === undefined ? {} : { [INTERNAL_RENDER_HEADER]: value });

  it("accepts only the exact token for the same request", async () => {
    const token = await internalRenderToken(TARGET, SECRET);
    expect(await isInternalRender(headers(token), TARGET, SECRET)).toBe(true);
    expect(await isInternalRender(headers(), TARGET, SECRET)).toBe(false);
    expect(await isInternalRender(headers(""), TARGET, SECRET)).toBe(false);
    expect(await isInternalRender(headers(flipLast(token)), TARGET, SECRET)).toBe(false);
    expect(await isInternalRender(headers(token.slice(1)), TARGET, SECRET)).toBe(false);
  });

  it("rejects a token replayed for another page or another CSP", async () => {
    const token = await internalRenderToken(TARGET, SECRET);
    expect(await isInternalRender(headers(token), { ...TARGET, pathAndSearch: "/pl/admin" }, SECRET)).toBe(false);
    expect(await isInternalRender(headers(token), { ...TARGET, csp: "default-src *" }, SECRET)).toBe(false);
  });
});

describe("renderWithStatus", () => {
  function stubFetch(response: Response) {
    const fetchMock = vi.fn<typeof fetch>(async () => response);
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("re-renders on the loopback origin with the caller's cookies and answers with the new status", async () => {
    const fetchMock = stubFetch(
      new Response("<html>403 page</html>", {
        status: 200,
        headers: {
          "content-type": "text/html",
          "content-encoding": "gzip",
          "content-length": "99",
          "set-cookie": "authjs.session-token=x",
          "cache-control": "public, max-age=60",
        },
      }),
    );
    const caller = new Headers({ cookie: "a=b", host: "evil.example", "content-length": "5", connection: "close" });
    const response = await renderWithStatus(TARGET, caller, 403, { secret: SECRET, origin: ORIGIN });

    expect(response.status).toBe(403);
    expect(await response.text()).toBe("<html>403 page</html>");
    expect(response.headers.get("content-type")).toBe("text/html");
    for (const name of ["content-encoding", "content-length", "set-cookie"]) expect(response.headers.has(name)).toBe(false);
    expect(response.headers.get("cache-control")).toMatch(/private.*no-store/);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${ORIGIN}/pl/admin/import?q=1`);
    const sent = new Headers(init?.headers);
    expect(sent.get("cookie")).toBe("a=b");
    for (const name of ["host", "content-length", "connection"]) expect(sent.has(name)).toBe(false);
    expect(sent.get(INTERNAL_RENDER_HEADER)).toBe(await internalRenderToken(TARGET, SECRET));
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("passes a redirect or an error through, without revealing the loopback origin", async () => {
    stubFetch(new Response(null, { status: 307, headers: { location: `${ORIGIN}/login` } }));
    const redirect = await renderWithStatus(TARGET, new Headers(), 403, { secret: SECRET, origin: ORIGIN });
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get("location")).toBe("/login");

    stubFetch(new Response("boom", { status: 500 }));
    expect((await renderWithStatus(TARGET, new Headers(), 403, { secret: SECRET, origin: ORIGIN })).status).toBe(500);
  });

  it("throws when the inner render fails, so the caller can fall back", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Promise.reject(new TypeError("fetch failed"))));
    await expect(renderWithStatus(TARGET, new Headers(), 403, { secret: SECRET, origin: ORIGIN })).rejects.toThrow(
      "fetch failed",
    );
  });

  it("stops when the outer request is aborted", async () => {
    const controller = new AbortController();
    const fetchMock = stubFetch(new Response("x"));
    await renderWithStatus(TARGET, new Headers(), 403, { secret: SECRET, origin: ORIGIN, signal: controller.signal });
    const signal = fetchMock.mock.calls[0][1]?.signal;
    controller.abort();
    expect(signal?.aborted).toBe(true);
  });
});
