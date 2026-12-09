import "server-only";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { GOAL_PROGRESS_VALUES, progressFromPercent, progressToPercent, type GoalProgress } from "@/domain/performance-goal";
import { ownerSeesVersionBeforeChanges, type GoalEditScope } from "@/domain/document-status";
import { writeAudit } from "@/server/audit";
import { requireOwnerVersion } from "@/server/document-revisions";
import { lockOwnGoalDocument, type GoalPart, type LockedGoalDocument } from "@/server/goal-document";
import { NotFoundError, type Viewer } from "@/server/permissions";
import { dbIdSchema, parseWorkflowInput, WorkflowError } from "@/server/workflow";

// WF-05 [ZAŁ Q-13]: once the document is approved the owner may still move a performance goal's
// progress (Do rozpoczęcia / W trakcie / Ukończony) during the year - nothing else. The other goal
// writers refuse an approved package (goal-document.ts editScope), so this is the only write left
// open. Development goals (outside the package since O1, 9.12.2026) are fully editable anyway; their
// progress may move here too whenever the cycle is open.
// D5 (v2-12, v2-13): while N+1 has unsent changes, the owner sees their last sent / approved revision
// (performance progress only moves on an approved document, so here: the APPROVED one); "in the plan" is then judged on that version (a goal N+1 added does not exist for the
// owner yet), and the progress is written to the live row, so N+1's later send loses none of it.
// Same transaction shape as every goal write: lock the document, owner only, re-read the goal
// under the lock, write, audit.

export const GOAL_PARTS = ["PERFORMANCE", "DEVELOPMENT"] as const satisfies readonly GoalPart[];

/** Where this path may write progress: the approved package, or development goals in an open cycle. */
const PROGRESS_SCOPES: Readonly<Record<GoalPart, readonly GoalEditScope[]>> = {
  PERFORMANCE: ["PROGRESS_ONLY"],
  DEVELOPMENT: ["FULL"],
};

export const goalProgressInputSchema = z
  .object({ part: z.enum(GOAL_PARTS), goalId: dbIdSchema, progress: z.enum(GOAL_PROGRESS_VALUES) })
  .strict();

const ENTITY: Readonly<Record<GoalPart, string>> = {
  PERFORMANCE: "performance_goal",
  DEVELOPMENT: "development_goal",
};

type Tx = Prisma.TransactionClient;
export type GoalProgressWriter = Pick<PrismaClient, "$transaction">;

interface ProgressRow {
  documentId: number;
  state: string;
  progress: number;
}

interface GoalKey {
  id: number;
  documentId?: number;
}

async function findGoal(tx: Tx, part: GoalPart, where: GoalKey): Promise<ProgressRow | null> {
  const select = { documentId: true, state: true, progress: true } as const;
  return part === "PERFORMANCE"
    ? tx.performanceGoal.findFirst({ where, select })
    : tx.developmentGoal.findFirst({ where, select });
}

async function writeProgress(tx: Tx, part: GoalPart, goalId: number, percent: number): Promise<void> {
  const data = { progress: percent };
  if (part === "PERFORMANCE") await tx.performanceGoal.update({ where: { id: goalId }, data });
  else await tx.developmentGoal.update({ where: { id: goalId }, data });
}

/**
 * The goal's state as its owner sees it: the owner's version under D5, the live row otherwise;
 * null when the goal is not in the owner's view (N+1 added it and has not sent it yet).
 */
async function ownerViewState(
  tx: Tx,
  part: GoalPart,
  document: LockedGoalDocument,
  row: ProgressRow,
  goalId: number,
): Promise<string | null> {
  if (part !== "PERFORMANCE" || document.status === null) return row.state;
  if (!ownerSeesVersionBeforeChanges(document.status, document.hasPendingChanges)) return row.state;
  const version = await requireOwnerVersion(tx, document.documentId);
  return version.performanceGoals.find((goal) => goal.id === goalId)?.state ?? null;
}

export interface GoalProgressResult {
  goalId: number;
  progress: GoalProgress;
}

/** Owner's progress update on an approved document (or a development goal) in an open cycle; only goals in the plan. */
export async function updateGoalProgress(db: GoalProgressWriter, viewer: Viewer, input: unknown): Promise<GoalProgressResult> {
  const { part, goalId, progress } = parseWorkflowInput(goalProgressInputSchema, input);

  return db.$transaction(async (tx) => {
    const owner = await findGoal(tx, part, { id: goalId });
    if (!owner) throw new NotFoundError(`${ENTITY[part]} ${goalId}`);
    const document = await lockOwnGoalDocument(tx, viewer, owner.documentId, part);
    // An editable package changes progress through the goal form; this path is the approved one.
    if (!PROGRESS_SCOPES[part].includes(document.editScope)) throw new WorkflowError("NOT_EDITABLE");

    // Pinned to the locked document: a goal deleted since the first read is not found.
    const row = await findGoal(tx, part, { id: goalId, documentId: owner.documentId });
    if (!row) throw new NotFoundError(`${ENTITY[part]} ${goalId}`);
    const state = await ownerViewState(tx, part, document, row, goalId);
    // D5: a goal N+1 added and has not sent yet is invisible to the owner, so it is not found.
    if (state === null) throw new NotFoundError(`${ENTITY[part]} ${goalId}`);
    if (state !== "W_PLANIE") throw new WorkflowError("GOAL_NOT_IN_PLAN");

    const before = progressFromPercent(row.progress);
    // Unchanged: no write and no audit row.
    if (before === progress) return { goalId, progress };

    await writeProgress(tx, part, goalId, progressToPercent(progress, row.progress));
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: ENTITY[part],
      entityId: goalId,
      action: "UPDATE_PROGRESS",
      before: { documentId: row.documentId, progress: before },
      after: { documentId: row.documentId, progress },
    });
    return { goalId, progress };
  });
}
