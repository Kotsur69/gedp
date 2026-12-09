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
import {
  auditRecord,
  DevelopmentGoalError,
  goalSelect,
  insertGoal,
  lockGoal,
  parseCreateInput,
  parseEnvelope,
  toView,
  updateGoalContent,
  type DevelopmentGoalView,
  type DevelopmentGoalWriter,
  type GoalRow,
  type SavedDevelopmentGoal,
  type Tx,
} from "@/server/development-goals";
import { lockHrGoalDocument, type HrLockedGoalDocument } from "@/server/goal-document";
import { flushHrCorrection, notifyHrCorrection, startHrCorrection, type HrCorrectionSave } from "@/server/hr-correction";
import type { OutboxDb } from "@/server/mail/outbox";
import type { Viewer } from "@/server/permissions";
import type { TransitionOptions } from "@/server/workflow";

// HR-07 / v2-17, Part 3: an active HR admin adds, corrects, cancels or deletes a development goal of
// any document, in any status and cycle, with a required reason. The status locks do not apply; the
// field rules do (the shared zod schema, the cycle's catalogue and plan maximum). The status never
// changes. Every save writes its audit row with before / after and the reason and queues the N7 mail
// (src/server/hr-correction.ts). No revision: development goals are outside the package (O1).
// "Zmieniony przez N+1" is never set: HR is not N+1.
// Delete: a goal of a document that was never sent is deleted; afterwards it is cancelled instead.

const MAX_INT4 = 2_147_483_647;
const dbIdSchema = z.number().int().min(1).max(MAX_INT4);

/** The reason is checked separately (parseHrCorrectionReason), so its own codes reach the form. */
export const hrCorrectDevelopmentGoalInputSchema = z
  .object({ goalId: dbIdSchema, goal: z.unknown(), reason: z.unknown() })
  .strict();
export const hrCreateDevelopmentGoalInputSchema = z
  .object({ documentId: dbIdSchema, mode: z.enum(GOAL_SAVE_REQUESTS), goal: z.unknown(), reason: z.unknown() })
  .strict();
export const hrDevelopmentGoalIdInputSchema = z.object({ goalId: dbIdSchema, reason: z.unknown() }).strict();

export type HrDevelopmentGoalDb = DevelopmentGoalWriter & OutboxDb;

const reasonError = (code: ConstructorParameters<typeof DevelopmentGoalError>[0]) => new DevelopmentGoalError(code);

/** A new goal on any document: AUTO / DRAFT / PLAN as in the owner's form. */
export async function createDevelopmentGoalAsHr(
  db: HrDevelopmentGoalDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<SavedDevelopmentGoal> {
  const { reason, ...goalInput } = parseEnvelope(hrCreateDevelopmentGoalInputSchema, input);
  const save = startHrCorrection(reason, reasonError);
  const parsed = parseCreateInput(goalInput);
  const created = await db.$transaction(async (tx) => {
    const result = await insertGoal(tx, viewer, parsed, {
      lockDocument: lockHrGoalDocument,
      auditAction: HR_CREATE_AUDIT_ACTION,
      marksChangedByManager: false,
      auditAfter: { reason: save.reason },
    });
    await notifyHrCorrection(tx, viewer, result.document, save, "DEVELOPMENT", options);
    return result.created;
  });
  flushHrCorrection(db, save, options);
  return created;
}

/**
 * HR-07: every field of a goal (full replace, as the form sends it). The state stays: a goal in the
 * plan is validated like "Dodaj do planu", a draft like a draft. An unchanged goal writes nothing.
 */
export async function correctDevelopmentGoalAsHr(
  db: HrDevelopmentGoalDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<DevelopmentGoalView> {
  const { goalId, goal, reason } = parseEnvelope(hrCorrectDevelopmentGoalInputSchema, input);
  const save = startHrCorrection(reason, reasonError);
  const updated = await updateGoalContent<HrLockedGoalDocument>(db, viewer, goalId, goal, {
    lockDocument: lockHrGoalDocument,
    auditAction: HR_CORRECTION_AUDIT_ACTION,
    marksChangedByManager: false,
    reason: save.reason,
    afterChange: (tx, document) => notifyHrCorrection(tx, viewer, document, save, "DEVELOPMENT", options),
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
): Promise<DevelopmentGoalView> {
  const { document, row } = locked;
  if (row.state === "ANULOWANY") throw new DevelopmentGoalError("GOAL_CANCELLED");
  const cancelled = toView(
    await tx.developmentGoal.update({ where: { id: row.id }, data: { state: "ANULOWANY" }, select: goalSelect }),
  );
  await writeAudit(tx, {
    actorId: viewer.id,
    entity: "development_goal",
    entityId: row.id,
    action: HR_CANCEL_AUDIT_ACTION,
    before: auditRecord(toView(row)),
    after: { ...auditRecord(cancelled), reason: save.reason },
  });
  await notifyHrCorrection(tx, viewer, document, save, "DEVELOPMENT", options);
  return cancelled;
}

/** "Anuluj cel" in any status: the goal stays, as ANULOWANY. */
export async function cancelDevelopmentGoalAsHr(
  db: HrDevelopmentGoalDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<DevelopmentGoalView> {
  const { goalId, reason } = parseEnvelope(hrDevelopmentGoalIdInputSchema, input);
  const save = startHrCorrection(reason, reasonError);
  const cancelled = await db.$transaction(async (tx) =>
    cancelLocked(tx, viewer, await lockGoal(tx, viewer, goalId, lockHrGoalDocument), save, options),
  );
  flushHrCorrection(db, save, options);
  return cancelled;
}

/** What an HR delete did: removed the goal, or cancelled one of a document that was sent. */
export type HrDevelopmentDeleteOutcome = { outcome: "DELETED" } | { outcome: "CANCELLED"; goal: DevelopmentGoalView };

/** Deletes a goal of a never-sent document; cancels it otherwise (see the header). */
export async function deleteDevelopmentGoalAsHr(
  db: HrDevelopmentGoalDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<HrDevelopmentDeleteOutcome> {
  const { goalId, reason } = parseEnvelope(hrDevelopmentGoalIdInputSchema, input);
  const save = startHrCorrection(reason, reasonError);
  const outcome = await db.$transaction(async (tx): Promise<HrDevelopmentDeleteOutcome> => {
    const locked = await lockGoal(tx, viewer, goalId, lockHrGoalDocument);
    const { document, row } = locked;
    if (document.wasSent) return { outcome: "CANCELLED", goal: await cancelLocked(tx, viewer, locked, save, options) };
    await tx.developmentGoal.delete({ where: { id: goalId } });
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "development_goal",
      entityId: goalId,
      action: HR_DELETE_AUDIT_ACTION,
      before: auditRecord(toView(row)),
      after: { documentId: document.documentId, reason: save.reason },
    });
    await notifyHrCorrection(tx, viewer, document, save, "DEVELOPMENT", options);
    return { outcome: "DELETED" };
  });
  flushHrCorrection(db, save, options);
  return outcome;
}
