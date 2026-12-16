import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import {
  canValidatorEdit,
  editScope,
  isDocumentStatus,
  type DocumentPart,
  type DocumentStatusValue,
  type GoalEditScope,
} from "@/domain/document-status";
import type { CycleGoalLimits } from "@/domain/performance-goal";
import { isDemoHrTargetAllowed } from "@/server/demo-guard";
import {
  ForbiddenError,
  NotFoundError,
  requireActiveHrAdmin,
  requireDocumentPermission,
  type Viewer,
} from "@/server/permissions";

// Shared by the goal writers of Parts 2 and 3 (performance-goals.ts, development-goals.ts): the
// document lock and permission check every goal write starts with (owner, or the validator for
// WF-04), and the @db.Date conversions. What each side may edit depends on the part (O1, Mati
// 9.12.2026): performance goals are the package the status locks; development goals are not.

type Tx = Prisma.TransactionClient;

/** The goal parts with their own writers (Group goals have theirs in group-goals.ts). */
export type GoalPart = Exclude<DocumentPart, "GROUP">;

/** v2-05: no limit, for a document that does not exist (the permission check reports it anyway). */
const NO_LIMITS: CycleGoalLimits = { maxPerformanceGoals: null, maxDevelopmentGoals: null, minGoalWeight: 0 };

export interface LockedGoalDocument {
  documentId: number;
  cycleId: number;
  cycleYear: number;
  /** v2-05: read with the cycle row locked FOR SHARE, so HR cannot change them mid-write. */
  limits: CycleGoalLimits;
  /** Under the lock; null only for a document that does not exist (the permission check reports it). */
  status: DocumentStatusValue | null;
  /** v2-12: N+1 changed performance goals that have not gone back to the owner yet. */
  hasPendingChanges: boolean;
  /** WF-02 / WF-05 lock for the owner of this part (document-status.ts); NONE when the cycle is not open. */
  editScope: GoalEditScope;
  /** editScope FULL. The caller throws its own NOT_EDITABLE. */
  isEditable: boolean;
  /** Has gone to validation at least once (a returned document counts as sent). */
  wasSent: boolean;
}

export interface LockedDocumentRow extends CycleGoalLimits {
  documentStatus: string;
  employeeId: number;
  cycleStatus: string;
  cycleId: number;
  cycleYear: number;
  hasPendingChanges: boolean;
}

const limitsOf = (row: LockedDocumentRow): CycleGoalLimits => ({
  maxPerformanceGoals: row.maxPerformanceGoals,
  maxDevelopmentGoals: row.maxDevelopmentGoals,
  minGoalWeight: row.minGoalWeight,
});

/** True once the document has been sent to validation (G2-25: delete before, cancel after). */
export async function wasDocumentSent(
  db: Pick<Prisma.TransactionClient, "documentStatusHistory">,
  documentId: number,
): Promise<boolean> {
  return (await db.documentStatusHistory.count({ where: { documentId, toStatus: "DO_WALIDACJI" } })) > 0;
}

/**
 * Locks the document FOR UPDATE, its cycle FOR SHARE and its owner's employee row FOR SHARE: a
 * concurrent send, approve, return or cycle close waits for this transaction, and so does an HR edit
 * or structure import of the owner's manager or substitute validator, so the permission read below
 * holds for the write (as in workflow.ts lockDocument, in the same document -> cycle -> employee order).
 * v2-19: the rating writer (ratings.ts) starts with the same lock.
 */
export async function lockDocumentRow(tx: Tx, documentId: number): Promise<LockedDocumentRow | undefined> {
  // documentId is a validated int4; $queryRaw binds it as a parameter.
  const [locked] = await tx.$queryRaw<LockedDocumentRow[]>`
    SELECT d.status::text AS "documentStatus", d.employee_id AS "employeeId", c.status::text AS "cycleStatus", c.id AS "cycleId", c.year AS "cycleYear",
      c.max_performance_goals AS "maxPerformanceGoals", c.max_development_goals AS "maxDevelopmentGoals",
      c.min_goal_weight AS "minGoalWeight", d.pending_manager_changes AS "hasPendingChanges"
    FROM gedp_document d JOIN cycle c ON c.id = d.cycle_id JOIN employee e ON e.id = d.employee_id
    WHERE d.id = ${documentId}
    FOR UPDATE OF d FOR SHARE OF c, e`;
  return locked;
}

const statusOf = (row: LockedDocumentRow): DocumentStatusValue | null =>
  isDocumentStatus(row.documentStatus) ? row.documentStatus : null;

/**
 * Inside a write transaction: locks the document (lockDocumentRow), then checks permission: edit,
 * owner only. NotFoundError / ForbiddenError as in the permission module; editability of `part` is
 * returned, not thrown.
 */
export async function lockOwnGoalDocument(
  tx: Tx,
  viewer: Viewer,
  documentId: number,
  part: GoalPart,
): Promise<LockedGoalDocument> {
  const locked = await lockDocumentRow(tx, documentId);
  // Missing documents fall through to the permission check, which reports them as not found.
  const access = await requireDocumentPermission(tx, viewer, documentId, "edit");
  if (access.employeeId !== viewer.id) throw new ForbiddenError("edit", `document ${documentId}: owner only`);
  const status = locked ? statusOf(locked) : null;
  if (!locked || status === null) {
    return {
      documentId,
      cycleId: access.cycleId,
      cycleYear: locked?.cycleYear ?? 0,
      limits: NO_LIMITS,
      status,
      hasPendingChanges: false,
      editScope: "NONE",
      isEditable: false,
      wasSent: false,
    };
  }

  const scope = editScope(part, status, locked.cycleStatus === "OTWARTY");
  return {
    documentId,
    cycleId: locked.cycleId,
    cycleYear: locked.cycleYear,
    limits: limitsOf(locked),
    status,
    hasPendingChanges: locked.hasPendingChanges,
    editScope: scope,
    isEditable: scope === "FULL",
    wasSent: await wasDocumentSent(tx, documentId),
  };
}

/** WF-04 audit action of a goal the validator changed (Parts 2 and 3). */
export const MANAGER_UPDATE_AUDIT_ACTION = "UPDATE_BY_MANAGER";
/** v2-12 / v2-16 audit action of a goal the validator added (Parts 2 and 3). */
export const MANAGER_CREATE_AUDIT_ACTION = "CREATE_BY_MANAGER";

export interface ValidatorLockedGoalDocument {
  documentId: number;
  /** The document's owner (pending-change baseline author fallback, v2-12). */
  employeeId: number;
  cycleId: number;
  cycleYear: number;
  limits: CycleGoalLimits;
  status: DocumentStatusValue | null;
  /** v2-12: N+1 changed performance goals that have not gone back to the owner yet. */
  hasPendingChanges: boolean;
  /** canValidatorEdit for `part` (document-status.ts). The caller throws its own NOT_EDITABLE. */
  isEditable: boolean;
}

/**
 * WF-04 / v2-12, inside a write transaction: locks the document (lockDocumentRow), then checks
 * permission: validate - the live N+1 or the WF-09 override, never the owner, N+2 or HR as such.
 * Who validates is decided by the permission module, as for "Zatwierdź" / "Zwróć do poprawy".
 */
export async function lockValidatorGoalDocument(
  tx: Tx,
  viewer: Viewer,
  documentId: number,
  part: GoalPart,
): Promise<ValidatorLockedGoalDocument> {
  const locked = await lockDocumentRow(tx, documentId);
  // Missing documents fall through to the permission check, which reports them as not found.
  const access = await requireDocumentPermission(tx, viewer, documentId, "validate");
  const status = locked ? statusOf(locked) : null;
  if (!locked || status === null) {
    return {
      documentId,
      employeeId: access.employeeId,
      cycleId: access.cycleId,
      cycleYear: locked?.cycleYear ?? 0,
      limits: NO_LIMITS,
      status,
      hasPendingChanges: false,
      isEditable: false,
    };
  }
  return {
    documentId,
    employeeId: access.employeeId,
    cycleId: locked.cycleId,
    cycleYear: locked.cycleYear,
    limits: limitsOf(locked),
    status,
    hasPendingChanges: locked.hasPendingChanges,
    isEditable: canValidatorEdit(part, status, locked.cycleStatus === "OTWARTY"),
  };
}

export interface HrLockedGoalDocument {
  documentId: number;
  /** The document's owner (v2-17: the N7 mail). */
  employeeId: number;
  cycleId: number;
  cycleYear: number;
  limits: CycleGoalLimits;
  /** Under the lock; never changed by a correction (v2-17: named in the N7 mail). */
  status: DocumentStatusValue;
  /** v2-17: an HR delete of a goal of a sent document cancels it instead. */
  wasSent: boolean;
}

/**
 * HR-07, inside a write transaction: checks that the viewer is still an active HR admin (live row,
 * not the session flag), then locks the document (lockDocumentRow). No status or cycle rule: HR
 * corrects any document, which is why every caller requires a reason and audits it.
 * v2-17: never their own - a correction bypasses the validator and is kept out of every diff, so
 * an HR admin's own goals go through their N+1 like everyone else's (another HR admin may correct them).
 */
export async function lockHrGoalDocument(tx: Tx, viewer: Viewer, documentId: number): Promise<HrLockedGoalDocument> {
  await requireActiveHrAdmin(tx, viewer);
  const locked = await lockDocumentRow(tx, documentId);
  const status = locked ? statusOf(locked) : null;
  if (!locked || status === null) throw new NotFoundError(`document ${documentId}`);
  if (locked.employeeId === viewer.id) throw new ForbiddenError("edit", `document ${documentId}: HR does not correct their own`);
  if (!isDemoHrTargetAllowed(viewer, locked.employeeId)) {
    throw new ForbiddenError("edit", `document ${documentId}: demo read-only for shared company documents`);
  }
  return {
    documentId,
    employeeId: locked.employeeId,
    cycleId: locked.cycleId,
    cycleYear: locked.cycleYear,
    limits: limitsOf(locked),
    status,
    wasSent: await wasDocumentSent(tx, documentId),
  };
}

// @db.Date values travel as UTC midnight.
export const toIsoDate = (date: Date | null): string | null => (date ? date.toISOString().slice(0, 10) : null);
export const fromIsoDate = (date: string | null): Date | null => (date ? new Date(`${date}T00:00:00.000Z`) : null);
