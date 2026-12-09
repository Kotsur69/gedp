import "server-only";
import { z } from "zod";
import { GOAL_SAVE_REQUESTS } from "@/domain/performance-goal";
import {
  HR_CANCEL_AUDIT_ACTION,
  HR_CORRECTION_AUDIT_ACTION,
  HR_CREATE_AUDIT_ACTION,
  HR_DELETE_AUDIT_ACTION,
} from "@/domain/hr-correction";
import { writeAudit } from "@/server/audit";
import { wasGoalEverApproved } from "@/server/document-revisions";
import { lockHrGoalDocument, type HrLockedGoalDocument } from "@/server/goal-document";
import { flushHrCorrection, recordPerformanceCorrection, startHrCorrection, type HrCorrectionSave } from "@/server/hr-correction";
import type { OutboxDb } from "@/server/mail/outbox";
import {
  auditRecord,
  createGoal,
  lockGoal,
  noBeforeChange,
  parseEnvelope,
  PerformanceGoalError,
  toView,
  updateGoalContent,
  writeCancel,
  type AfterGoalChange,
  type DeleteOutcome,
  type GoalRow,
  type PerformanceGoalView,
  type PerformanceGoalWriter,
  type SavedPerformanceGoal,
  type Tx,
} from "@/server/performance-goals";
import type { Viewer } from "@/server/permissions";
import type { TransitionOptions } from "@/server/workflow";

// HR-07 / v2-17, Part 2: an active HR admin adds, corrects, cancels or deletes a performance goal of
// any document, in any status and cycle, with a required reason. The status locks do not apply; the
// field rules do (the shared zod schema, the cycle's minimum weight and plan maximum - only the 100%
// weight total is not checked, as for every save: it is a send rule). The status never changes.
// Every save writes its audit row with before / after and the reason, an HR_CORRECTION revision
// (so an approved revision is never silently out of date, src/server/document-revisions.ts) and
// queues the N7 mail (src/server/hr-correction.ts). "Zmieniony przez N+1" is never set: HR is not N+1.
// Delete: a goal of a document that was never sent and was never approved is deleted; otherwise
// N+1 or the owner has seen it, so it is cancelled instead (as the owner's delete, v2-12 point 7).

const MAX_INT4 = 2_147_483_647;
const dbIdSchema = z.number().int().min(1).max(MAX_INT4);

/** The reason is checked separately (parseHrCorrectionReason), so its own codes reach the form. */
export const hrCorrectGoalInputSchema = z.object({ goalId: dbIdSchema, goal: z.unknown(), reason: z.unknown() }).strict();
export const hrCreateGoalInputSchema = z
  .object({ documentId: dbIdSchema, mode: z.enum(GOAL_SAVE_REQUESTS), goal: z.unknown(), reason: z.unknown() })
  .strict();
export const hrGoalIdInputSchema = z.object({ goalId: dbIdSchema, reason: z.unknown() }).strict();

export type HrPerformanceGoalDb = PerformanceGoalWriter & OutboxDb;

const reasonError = (code: ConstructorParameters<typeof PerformanceGoalError>[0]) => new PerformanceGoalError(code);

/** Under the lock, after the write: the HR_CORRECTION revision and the N7 mail of this save. */
function recordChange(viewer: Viewer, save: HrCorrectionSave, options: TransitionOptions): AfterGoalChange<HrLockedGoalDocument> {
  return (tx, document, change) => recordPerformanceCorrection(tx, viewer, document, save, change, options);
}

/** A new goal on any document: AUTO / DRAFT / PLAN as in the owner's form. */
export async function createPerformanceGoalAsHr(
  db: HrPerformanceGoalDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<SavedPerformanceGoal> {
  const { reason, ...goalInput } = parseEnvelope(hrCreateGoalInputSchema, input);
  const save = startHrCorrection(reason, reasonError);
  const created = await createGoal(
    db,
    viewer,
    goalInput,
    {
      lockDocument: lockHrGoalDocument,
      beforeChange: noBeforeChange,
      marksChangedByManager: false,
      auditAfter: { reason: save.reason },
      afterChange: recordChange(viewer, save, options),
    },
    HR_CREATE_AUDIT_ACTION,
  );
  flushHrCorrection(db, save, options);
  return created;
}

/**
 * HR-07: every field of a goal (full replace, as the form sends it). The state stays: a goal in the
 * plan is validated like "Dodaj do planu", a draft like a draft. An unchanged goal writes nothing.
 */
export async function correctPerformanceGoalAsHr(
  db: HrPerformanceGoalDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<PerformanceGoalView> {
  const { goalId, goal, reason } = parseEnvelope(hrCorrectGoalInputSchema, input);
  const save = startHrCorrection(reason, reasonError);
  const updated = await updateGoalContent(db, viewer, goalId, goal, {
    lockDocument: lockHrGoalDocument,
    auditAction: HR_CORRECTION_AUDIT_ACTION,
    marksChangedByManager: false,
    beforeChange: noBeforeChange,
    reason: save.reason,
    afterChange: recordChange(viewer, save, options),
  });
  flushHrCorrection(db, save, options);
  return updated;
}

/** ANULOWANY under the HR lock, audited with the reason; refused for a goal already cancelled. */
async function cancelLocked(
  tx: Tx,
  viewer: Viewer,
  locked: { document: HrLockedGoalDocument; row: GoalRow },
  save: HrCorrectionSave,
  options: TransitionOptions,
): Promise<PerformanceGoalView> {
  const { document, row } = locked;
  const cancelled = await writeCancel(tx, viewer, row, {
    auditAction: HR_CANCEL_AUDIT_ACTION,
    marksChangedByManager: false,
    auditAfter: { reason: save.reason },
  });
  await recordPerformanceCorrection(tx, viewer, document, save, { before: row, after: { ...row, state: "ANULOWANY" } }, options);
  return cancelled;
}

/** "Anuluj cel" in any status: the goal stays, as ANULOWANY. */
export async function cancelPerformanceGoalAsHr(
  db: HrPerformanceGoalDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<PerformanceGoalView> {
  const { goalId, reason } = parseEnvelope(hrGoalIdInputSchema, input);
  const save = startHrCorrection(reason, reasonError);
  const cancelled = await db.$transaction(async (tx) =>
    cancelLocked(tx, viewer, await lockGoal(tx, viewer, goalId, lockHrGoalDocument), save, options),
  );
  flushHrCorrection(db, save, options);
  return cancelled;
}

/** Deletes a goal nobody but its author has seen; cancels it otherwise (see the header). */
export async function deletePerformanceGoalAsHr(
  db: HrPerformanceGoalDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<DeleteOutcome> {
  const { goalId, reason } = parseEnvelope(hrGoalIdInputSchema, input);
  const save = startHrCorrection(reason, reasonError);
  const outcome = await db.$transaction(async (tx): Promise<DeleteOutcome> => {
    const locked = await lockGoal(tx, viewer, goalId, lockHrGoalDocument);
    const { document, row } = locked;
    if (document.wasSent || (await wasGoalEverApproved(tx, document.documentId, goalId))) {
      return { outcome: "CANCELLED", goal: await cancelLocked(tx, viewer, locked, save, options) };
    }
    await tx.performanceGoal.delete({ where: { id: goalId } });
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "performance_goal",
      entityId: goalId,
      action: HR_DELETE_AUDIT_ACTION,
      before: auditRecord(toView(row)),
      after: { documentId: document.documentId, reason: save.reason },
    });
    await recordPerformanceCorrection(tx, viewer, document, save, { before: row, after: null }, options);
    return { outcome: "DELETED" };
  });
  flushHrCorrection(db, save, options);
  return outcome;
}
