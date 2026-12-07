// Gives a rendered page a different HTTP status (today: 403 for the HR panel, see admin-gate.ts).
//
// With cacheComponents the production server answers a page from its prerendered shell and takes
// the status from that cache entry (always 200 here), whatever proxy.ts or the page set. So the
// proxy renders the same page once more on this server and returns that HTML with the status it
// decided. The inner request goes to a fixed loopback origin (never the request's Host or
// X-Forwarded-* values) and carries an HMAC of AUTH_SECRET bound to that exact request (method,
// path and CSP), so it cannot be replayed for another page or another nonce. proxy.ts lets such a
// request through without localizing or gating it again (no loop). The token only skips the status
// gate: every page still checks HR on its own. No `server-only`: proxy.ts imports this.

export const INTERNAL_RENDER_HEADER = "x-gedp-internal-render";

const TOKEN_LABEL = "gedp:status-render:v2";
const DEFAULT_PORT = "3000";
/** The inner render is one page; if it takes longer, the caller falls back to the plain page. */
export const INTERNAL_RENDER_TIMEOUT_MS = 15_000;

/** Hop-by-hop and framing headers: they describe the outer connection, not the inner request. */
const DROPPED_REQUEST_HEADERS = [
  "host",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "proxy-authorization",
  "proxy-connection",
] as const;
/**
 * fetch() decodes the body, so encoding and length no longer match; set-cookie is left to the outer
 * request (the Auth.js wrapper refreshes the session there), so the cookie is never sent twice.
 */
const DROPPED_RESPONSE_HEADERS = [
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
] as const;

/** What an internal-render token is bound to. */
export interface InternalRenderTarget {
  method: string;
  /** Path and query of the localized page, e.g. "/pl/admin/import?q=1". */
  pathAndSearch: string;
  /** The CSP header the inner render must use (it carries the nonce). */
  csp: string;
}

/** Loopback origin of this server; GEDP_INTERNAL_ORIGIN overrides it (e.g. another bind address). */
export function internalOrigin(env: Record<string, string | undefined> = process.env): string {
  const configured = env.GEDP_INTERNAL_ORIGIN?.trim();
  if (configured) return new URL(configured).origin;
  return `http://127.0.0.1:${env.PORT || DEFAULT_PORT}`;
}

const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);
    // A failed import must not stay cached.
    key.catch(() => keys.delete(secret));
    keys.set(secret, key);
  }
  return key;
}

/** The token for one inner request: HMAC(AUTH_SECRET, label + method + path + CSP), hex. */
export async function internalRenderToken(
  target: InternalRenderTarget,
  secret: string | undefined = process.env.AUTH_SECRET,
): Promise<string> {
  if (!secret) throw new Error("AUTH_SECRET is not set: cannot sign internal renders");
  const message = [TOKEN_LABEL, target.method.toUpperCase(), target.pathAndSearch, target.csp].join("\n");
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(message));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison, so the token cannot be guessed byte by byte from response timing. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** True only for the request renderWithStatus sent for exactly this method, path and CSP. */
export async function isInternalRender(
  headers: Headers,
  target: InternalRenderTarget,
  secret?: string,
): Promise<boolean> {
  const sent = headers.get(INTERNAL_RENDER_HEADER);
  if (!sent) return false;
  return sameText(sent, await internalRenderToken(target, secret));
}

export interface RenderWithStatusOptions {
  /** Aborts the inner render when the outer request goes away. */
  signal?: AbortSignal;
  secret?: string;
  origin?: string;
}

/**
 * Renders the page at `target` on this server with the caller's headers (cookies, CSP nonce) and
 * returns it with `status`. A redirect or an error from the inner render is returned unchanged.
 * Throws when the inner render fails or times out: the caller decides the fallback.
 */
export async function renderWithStatus(
  target: InternalRenderTarget,
  requestHeaders: Headers,
  status: number,
  { signal, secret, origin = internalOrigin() }: RenderWithStatusOptions = {},
): Promise<Response> {
  const headers = new Headers(requestHeaders);
  for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name);
  headers.set(INTERNAL_RENDER_HEADER, await internalRenderToken(target, secret));

  const timeout = AbortSignal.timeout(INTERNAL_RENDER_TIMEOUT_MS);
  const inner = await fetch(new URL(target.pathAndSearch, origin), {
    method: target.method,
    headers,
    redirect: "manual",
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });

  const responseHeaders = new Headers(inner.headers);
  for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name);
  // Never reveal the loopback origin in a redirect.
  const location = responseHeaders.get("location");
  if (location?.startsWith(origin)) responseHeaders.set("location", location.slice(origin.length) || "/");
  // The page depends on the session cookie: never cacheable by a shared cache.
  responseHeaders.set("cache-control", "private, no-cache, no-store, max-age=0, must-revalidate");

  const changed = inner.status === 200;
  return new Response(inner.body, {
    status: changed ? status : inner.status,
    statusText: changed ? "" : inner.statusText,
    headers: responseHeaders,
  });
}
