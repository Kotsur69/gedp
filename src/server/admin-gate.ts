import { decideAccess, parseEmployeeId, type EmployeeAccessRow } from "@/server/access";

// HTTP 403 for the HR panel (/admin...), decided in proxy.ts before anything renders.
//
// Why here and not only in the pages: with cacheComponents the production server answers every
// page from a prerendered shell and streams the rest, so the status (200) is already sent when a
// page calls forbidden(). The Next.js docs point request-time checks that must set the status at
// Proxy. The pages and every Server Action still check HR themselves; this gate only makes the
// status code honest. No `server-only` and no db import: proxy.ts passes the lookup in.

export type AdminGateDecision = "forbidden" | "pass";

const PAGE_LOAD_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/**
 * Visible paths of the HR panel (before the proxy adds the locale segment). Matched raw, the way
 * the router matches them: "/%61dmin/import" is not decoded by Next and ends on the 404 page, so it
 * must not get a 403 either (checked against `next start`).
 */
export function isAdminPath(pathname: string): boolean {
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

/**
 * A full page load (GET/HEAD document request, not a Server Action, not a client-side RSC fetch)
 * of the HR panel. Client navigations keep the rendered 403 UI with status 200; non-HR people have
 * no link into the panel, so in practice only typed URLs reach the gate.
 */
export function isAdminPageLoad(method: string, headers: Headers, pathname: string): boolean {
  return PAGE_LOAD_METHODS.has(method.toUpperCase()) && !headers.has("rsc") && isAdminPath(pathname);
}

/**
 * "forbidden" only for a signed-in, active White Collar employee without the HR role. Everyone
 * else passes, so the page keeps its own answer: /login or /no-access redirects, or the panel.
 */
export async function adminGate(
  sessionUserId: string | undefined,
  loadEmployee: (id: number) => Promise<EmployeeAccessRow | null>,
): Promise<AdminGateDecision> {
  const employeeId = parseEmployeeId(sessionUserId);
  if (employeeId === null) return "pass";
  const access = decideAccess(await loadEmployee(employeeId));
  return access.kind === "ok" && !access.employee.isHrAdmin ? "forbidden" : "pass";
}
