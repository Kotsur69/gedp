// Guardrails for the public demo sandbox (DEMO_MODE=true).
// Pure helpers where possible so unit tests can exercise every rule without a database.

import type { Prisma } from "@/generated/prisma/client";
import { DEMO_AMEI_PREFIX, isDemoAmei, isDemoMode } from "@/server/demo-config";
import { ForbiddenError, NotFoundError, type Viewer } from "@/server/permissions";

const MAX_INT4 = 2_147_483_647;
const isDbId = (id: number): boolean => Number.isSafeInteger(id) && id >= 1 && id <= MAX_INT4;

/**
 * Employee filter that hides other visitors' temporary DEMO* sandboxes while keeping all
 * shared synthetic company employees and the current visitor's own sandbox visible.
 * Returns null when no extra filtering is needed (non-demo mode).
 */
export function demoVisibleEmployeeWhere(
  sandboxIds: readonly number[] | undefined,
  demoMode: boolean = isDemoMode(),
): Prisma.EmployeeWhereInput | null {
  if (!demoMode) return null;
  if (sandboxIds && sandboxIds.length > 0) {
    return {
      OR: [{ NOT: { amei: { startsWith: DEMO_AMEI_PREFIX } } }, { id: { in: [...sandboxIds] } }],
    };
  }
  return { NOT: { amei: { startsWith: DEMO_AMEI_PREFIX } } };
}

/**
 * Audit log filter that hides entries authored by other visitors' temporary DEMO* personas.
 * Returns null when no extra filtering is needed (non-demo mode).
 */
export function demoVisibleAuditWhere(
  sandboxIds: readonly number[] | undefined,
  demoMode: boolean = isDemoMode(),
): Prisma.AuditLogWhereInput | null {
  if (!demoMode) return null;
  if (sandboxIds && sandboxIds.length > 0) {
    return {
      OR: [
        { actorId: null },
        { actorId: { in: [...sandboxIds] } },
        { actor: { NOT: { amei: { startsWith: DEMO_AMEI_PREFIX } } } },
      ],
    };
  }
  return {
    OR: [{ actorId: null }, { actor: { NOT: { amei: { startsWith: DEMO_AMEI_PREFIX } } } }],
  };
}

/** Whether a subject employee belongs to another visitor's temporary sandbox (invisible to viewer). */
export function isForeignDemoEmployee(
  viewer: Pick<Viewer, "demoSandboxIds">,
  subject: { employeeId: number; amei: string },
  demoMode: boolean = isDemoMode(),
): boolean {
  if (!demoMode) return false;
  if (!isDemoAmei(subject.amei)) return false;
  return !(viewer.demoSandboxIds?.includes(subject.employeeId) ?? false);
}

/**
 * In demo mode, HR admins may only mutate documents belonging to their own temporary sandbox
 * personas, never the shared company employees.
 */
export function isDemoHrTargetAllowed(
  viewer: Pick<Viewer, "demoSandboxIds">,
  targetEmployeeId: number,
  demoMode: boolean = isDemoMode(),
): boolean {
  if (!demoMode) return true;
  return viewer.demoSandboxIds?.includes(targetEmployeeId) ?? false;
}

/** True when global HR writes (cycles, catalogs, content blocks, CSV import confirm, structure edit) are locked. */
export function isDemoGlobalWriteBlocked(demoMode: boolean = isDemoMode()): boolean {
  return demoMode;
}

/**
 * Throws NotFoundError for another visitor's sandbox document, or ForbiddenError for a shared
 * company document, when DEMO_MODE is active. Safe no-op when DEMO_MODE is off or id is out of int4 range.
 */
export async function assertDemoHrDocumentWritable(
  db: {
    gedpDocument: {
      findUnique: (args: {
        where: { id: number };
        select: { employeeId: true; employee: { select: { amei: true } } };
      }) => Promise<{ employeeId: number; employee: { amei: string } } | null>;
    };
  },
  viewer: Pick<Viewer, "demoSandboxIds">,
  documentId: number,
  demoMode: boolean = isDemoMode(),
): Promise<void> {
  if (!demoMode || !isDbId(documentId)) return;
  const doc = await db.gedpDocument.findUnique({
    where: { id: documentId },
    select: { employeeId: true, employee: { select: { amei: true } } },
  });
  if (!doc) return; // Let the domain service report NOT_FOUND as usual.
  if (isForeignDemoEmployee(viewer, { employeeId: doc.employeeId, amei: doc.employee.amei }, demoMode)) {
    throw new NotFoundError(`document ${documentId}`);
  }
  if (!isDemoHrTargetAllowed(viewer, doc.employeeId, demoMode)) {
    throw new ForbiddenError("edit", "demo read-only for shared company documents");
  }
}
