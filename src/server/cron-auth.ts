import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { CRON_SECRET_VARIABLE } from "@/env";

// Shared gate of every /api/cron/* route (v2-10a outbox retry, v2-23 reminders). The proxy skips
// /api/cron (no session there), so this bearer check is the routes' only protection: call
// cronAuthFailure first in every handler. Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`
// on its own when the variable is set; the on-prem timer sends the same header with curl.

export type CronAuthorization = "authorized" | "unauthorized" | "unconfigured";

const BEARER_PREFIX = "Bearer ";
/** No caching anywhere: each cron answer belongs to one request. For the routes' own responses too. */
export const NO_STORE = { "Cache-Control": "no-store" } as const;

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/**
 * Constant-time equality. Both sides are hashed first, so timingSafeEqual always gets two 32-byte
 * buffers and the comparison time reveals neither the content nor the length of the secret; a
 * header of another length simply does not match.
 */
function constantTimeEquals(received: string, expected: string): boolean {
  return timingSafeEqual(sha256(received), sha256(expected));
}

/** Pure decision: the Authorization header against the configured secret (unset or blank = unconfigured). */
export function checkCronAuthorization(authorizationHeader: string | null, secret: string | undefined): CronAuthorization {
  if (secret === undefined || secret.trim() === "") return "unconfigured";
  if (authorizationHeader === null) return "unauthorized";
  return constantTimeEquals(authorizationHeader, `${BEARER_PREFIX}${secret}`) ? "authorized" : "unauthorized";
}

/**
 * The response that ends an unauthorized cron request, or null when the request may proceed.
 * 503 when the server has no secret (logged by variable name only), 401 for a missing or wrong
 * bearer, without any detail in the body.
 */
export function cronAuthFailure(
  request: Pick<Request, "headers">,
  source: Readonly<Record<string, string | undefined>> = process.env,
): Response | null {
  const result = checkCronAuthorization(request.headers.get("authorization"), source[CRON_SECRET_VARIABLE]);
  if (result === "authorized") return null;
  if (result === "unconfigured") {
    console.error(`[cron] ${CRON_SECRET_VARIABLE} is not set; refusing cron requests`);
    return new Response(null, { status: 503, headers: NO_STORE });
  }
  return new Response(null, { status: 401, headers: { ...NO_STORE, "WWW-Authenticate": "Bearer" } });
}
