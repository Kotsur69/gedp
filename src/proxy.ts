import NextAuth from "next-auth";
import { NextResponse } from "next/server";
import { authConfig } from "@/auth.config";
import { LOCALE_COOKIE, localizedPath } from "@/i18n/config";
import { isOversizedServerAction } from "@/server/action-body-limit";
import { adminGate, isAdminPageLoad } from "@/server/admin-gate";
import { db } from "@/server/db";
import { buildCsp, CSP_HEADER, generateNonce } from "@/server/security-headers";
import { type InternalRenderTarget, isInternalRender, renderWithStatus } from "@/server/status-render";

// 1) Optimistic gate only: no valid session cookie -> /login. It also re-issues the cookie on
//    activity (sliding idle timeout). The real decision (known, active, White Collar employee)
//    is made on the server in src/server/current-employee.ts, close to the data.
// 2) Language: every page request is rewritten to the internal /[locale] segment picked from the
//    locale cookie (Polish by default). The visible URL never changes.
// 3) HTTP 403 for the HR panel: the one place the proxy reads the database (src/server/admin-gate.ts
//    explains why). A non-HR page load of /admin... is rendered once more on the server and sent
//    with status 403 (src/server/status-render.ts); the person sees the same branded 403 page.
//    The pages and Server Actions still check HR themselves, so if the gate or the inner render
//    fails, the proxy logs it and serves the page as usual (status 200, same 403 content).
const { auth } = NextAuth(authConfig);

const PUBLIC_PATHS = new Set(["/login"]);

/** Same columns as the per-request lookup in src/server/current-employee.ts. */
function loadAccessRow(id: number) {
  return db().employee.findUnique({
    where: { id },
    select: { id: true, firstName: true, lastName: true, isHrAdmin: true, isActive: true, isWhiteCollar: true },
  });
}

const FORBIDDEN_STATUS = 403;

/**
 * The page with HTTP 403 for a non-HR page load of /admin...; null when the gate does not apply or
 * passes. Never throws: on a DB or render failure it logs and returns null (plain page, status 200).
 */
async function forbiddenAdminResponse(
  request: Request,
  pathname: string,
  sessionUserId: string | undefined,
  target: InternalRenderTarget,
  headers: Headers,
): Promise<Response | null> {
  if (!isAdminPageLoad(request.method, request.headers, pathname)) return null;
  try {
    if ((await adminGate(sessionUserId, loadAccessRow)) !== "forbidden") return null;
    return await renderWithStatus(target, headers, FORBIDDEN_STATUS, { signal: request.signal });
  } catch (error) {
    console.error("[proxy] admin 403 gate failed; serving the page with its default status:", error);
    return null;
  }
}

export default auth(async (request) => {
  const { pathname } = request.nextUrl;
  // Before anything else, so the raised action body limit only serves the HR import upload.
  if (isOversizedServerAction({ method: request.method, pathname, headers: request.headers })) {
    return new NextResponse(null, { status: 413 });
  }
  if (!request.auth && !PUBLIC_PATHS.has(pathname)) {
    return NextResponse.redirect(new URL("/login", request.nextUrl));
  }

  // The second, internal render of a page whose status the outer request changes (see 3): already
  // localized and carrying the outer request's CSP nonce, so it goes straight to the page.
  // The token is bound to this method, path and CSP, so the client can neither replay it for
  // another page nor choose its own CSP.
  const innerCsp = request.headers.get(CSP_HEADER);
  const pathAndSearch = pathname + request.nextUrl.search;
  const innerTarget = { method: request.method, pathAndSearch, csp: innerCsp ?? "" };
  if (innerCsp && (await isInternalRender(request.headers, innerTarget))) {
    const response = NextResponse.next();
    response.headers.set(CSP_HEADER, innerCsp);
    return response;
  }

  // Fresh nonce per request: Next reads it from the request's CSP header while rendering and
  // stamps it on its own scripts and styles. The same CSP goes on the response for the browser.
  const csp = buildCsp(generateNonce(), process.env.NODE_ENV === "development");
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(CSP_HEADER, csp);

  // API routes and files are still gated above, just not localized.
  const localized = localizedPath(pathname, request.cookies.get(LOCALE_COOKIE)?.value);
  let response: Response;
  if (localized === null) {
    response = NextResponse.next({ request: { headers: requestHeaders } });
  } else {
    const target = request.nextUrl.clone();
    target.pathname = localized;
    const renderTarget = { method: request.method, pathAndSearch: target.pathname + target.search, csp };
    response =
      (await forbiddenAdminResponse(request, pathname, request.auth?.user?.id, renderTarget, requestHeaders)) ??
      NextResponse.rewrite(target, { request: { headers: requestHeaders } });
  }
  response.headers.set(CSP_HEADER, csp);
  return response;
});

export const config = {
  // Skip Auth.js endpoints, the cron routes, build assets and public static files (public/brand is
  // shown on /login, before sign-in). `api/(?:auth|cron)(?:/|$)` so an unrelated route such as
  // /api/authorize-x or /api/cronjob is still gated. A cron caller (Vercel Cron, the on-prem timer)
  // has no session; every /api/cron route checks its bearer secret itself (src/server/cron-auth.ts).
  // Every exclusion is anchored, so "/favicon.icoX" or "/_next/staticX" are still gated.
  matcher: ["/((?!api/(?:auth|cron)(?:/|$)|_next/(?:static|image)(?:/|$)|brand/|favicon\\.ico$|icon\\.svg$).*)"],
};
