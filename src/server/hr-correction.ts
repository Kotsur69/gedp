import "server-only";
import { randomUUID } from "node:crypto";
import {
  parseHrCorrectionReason,
  type HrCorrectionPart,
  type HrCorrectionReasonErrorCode,
} from "@/domain/hr-correction";
import { toPackageGoal, writeHrCorrectionRevision } from "@/server/document-revisions";
import type { HrLockedGoalDocument } from "@/server/goal-document";
import { enqueueHrCorrectionMail } from "@/server/mail/hr-correction-mail";
import type { OutboxDb } from "@/server/mail/outbox";
import type { GoalRowChange } from "@/server/performance-goals";
import type { Viewer } from "@/server/permissions";
import { scheduleFlush, type TransitionOptions } from "@/server/workflow";

// What every HR correction (HR-07, card v2-17) does besides its own write, shared by the Part 1, 2
// and 3 writers (group-goals.ts, performance-goal-hr.ts, development-goal-hr.ts):
// - the reason is required (src/domain/hr-correction.ts) and checked before any database call;
// - inside the write transaction, after the change and its audit row: the N7 mail to the owner and
//   their N+1 (mail/hr-correction-mail.ts), once per save, and for a performance goal an
//   HR_CORRECTION revision (document-revisions.ts), so diffs keep telling HR's change apart;
// - after the commit, the mails are flushed (scheduleFlush, as for the workflow mails).
// A save that changes nothing writes nothing: no audit row, no revision, no mail.
// The status never changes, and the active-HR check runs on the live row inside the transaction
// (goal-document.ts lockHrGoalDocument -> permissions.ts requireActiveHrAdmin).

/** One correction save: its reason, its mail dedupe id and the mails it queued. */
export interface HrCorrectionSave {
  readonly reason: string;
  readonly saveId: string;
  readonly notificationIds: bigint[];
}

/** The reason as the writer's own error (`toError`), before any database call. */
export function startHrCorrection<E extends Error>(
  reason: unknown,
  toError: (code: HrCorrectionReasonErrorCode) => E,
): HrCorrectionSave {
  const parsed = parseHrCorrectionReason(reason);
  if (!parsed.ok) throw toError(parsed.code);
  return { reason: parsed.reason, saveId: randomUUID(), notificationIds: [] };
}

type NotifyTx = Parameters<typeof enqueueHrCorrectionMail>[0];

/** Under the lock, after the change and its audit row: queues the N7 mail of this save (once). */
export async function notifyHrCorrection(
  tx: NotifyTx,
  viewer: Viewer,
  document: HrLockedGoalDocument,
  save: HrCorrectionSave,
  part: HrCorrectionPart,
  options: TransitionOptions = {},
): Promise<void> {
  if (save.notificationIds.length > 0) throw new Error(`HR correction ${save.saveId}: mail already queued`);
  const ids = await enqueueHrCorrectionMail(
    tx,
    {
      saveId: save.saveId,
      documentId: document.documentId,
      employeeId: document.employeeId,
      actorId: viewer.id,
      cycleYear: document.cycleYear,
      status: document.status,
      part,
      reason: save.reason,
    },
    options.mail,
  );
  save.notificationIds.push(...ids);
}

type PerformanceCorrectionTx = NotifyTx & Parameters<typeof writeHrCorrectionRevision>[0];

/** Part 2: the HR_CORRECTION revision of the changed goal, then the N7 mail. */
export async function recordPerformanceCorrection(
  tx: PerformanceCorrectionTx,
  viewer: Viewer,
  document: HrLockedGoalDocument,
  save: HrCorrectionSave,
  change: GoalRowChange,
  options: TransitionOptions = {},
): Promise<void> {
  const goalId = change.after?.id ?? change.before?.id;
  if (goalId === undefined) throw new Error("HR correction: a goal change without a goal");
  await writeHrCorrectionRevision(tx, {
    documentId: document.documentId,
    authorId: viewer.id,
    correction: {
      goalId,
      before: change.before ? toPackageGoal(change.before) : null,
      after: change.after ? toPackageGoal(change.after) : null,
    },
  });
  await notifyHrCorrection(tx, viewer, document, save, "PERFORMANCE", options);
}

/** After the commit: sends the mails the save queued (never throws; the cron retries). */
export function flushHrCorrection(db: OutboxDb, save: HrCorrectionSave, options: TransitionOptions = {}): void {
  scheduleFlush(db, save.notificationIds, options);
}
