import "server-only";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import type { CycleStatus, DocumentStatus } from "@/generated/prisma/enums";
import type { PackageGoalSnapshot } from "@/domain/document-revision";
import { editScope, ownerSeesVersionBeforeChanges } from "@/domain/document-status";
import {
  DEFAULT_TARGET_TYPE_CODE,
  performanceGoalCounters,
  progressFromPercent,
  type GoalProgress,
  type PerformanceGoalContext,
  type PerformanceGoalCounters,
  type PerformanceGoalState,
} from "@/domain/performance-goal";
import { requireOwnerVersion } from "@/server/document-revisions";
import { toIsoDate } from "@/server/goal-document";
import { requireDocumentPermission, type Viewer } from "@/server/permissions";

// Goal Centre, Part 2 - the read side of performance goals (split out of performance-goals.ts, which
// keeps the writers and re-exports this module): the view a page renders, the row it is built from,
// the audited fields, and the owner's read path.
//
// D5 (plan v2, cards v2-12 / v2-13): while N+1 has unsent changes, the owner is shown their version -
// the newest SENT / APPROVED revision - with the live progress laid over it; N+1, N+2 and HR read the
// live rows.

export interface PerformanceGoalView {
  id: number;
  documentId: number;
  title: string;
  description: string | null;
  measures: string | null;
  /** ISO calendar dates "YYYY-MM-DD": the goal runs from startDate (v2-06) to dueDate. */
  startDate: string | null;
  dueDate: string | null;
  progress: GoalProgress;
  targetTypeId: number | null;
  targetTypeCode: string | null;
  target: string | null;
  weight: number | null;
  state: PerformanceGoalState;
  changedByManager: boolean;
  /** v2-15 (D7): assigned as a team goal ("Nowy cel zespołowy"); the card shows the cascade icon. */
  isTeamGoal: boolean;
}

export const goalSelect = {
  id: true,
  documentId: true,
  title: true,
  description: true,
  measures: true,
  startDate: true,
  dueDate: true,
  progress: true,
  targetTypeId: true,
  targetValue: true,
  weight: true,
  state: true,
  changedByManager: true,
  cascadeGroupId: true,
  targetType: { select: { code: true } },
} satisfies Prisma.PerformanceGoalSelect;

export type GoalRow = Prisma.PerformanceGoalGetPayload<{ select: typeof goalSelect }>;

export function toView(row: GoalRow): PerformanceGoalView {
  return {
    id: row.id,
    documentId: row.documentId,
    title: row.title,
    description: row.description,
    measures: row.measures,
    startDate: toIsoDate(row.startDate),
    dueDate: toIsoDate(row.dueDate),
    progress: progressFromPercent(row.progress),
    targetTypeId: row.targetTypeId,
    targetTypeCode: row.targetType?.code ?? null,
    target: row.targetValue,
    weight: row.weight,
    state: row.state,
    changedByManager: row.changedByManager,
    isTeamGoal: row.cascadeGroupId !== null,
  };
}

export interface GoalSnapshot {
  title: string;
  description: string | null;
  measures: string | null;
  startDate: string | null;
  dueDate: string | null;
  progress: GoalProgress;
  targetTypeId: number | null;
  target: string | null;
  weight: number | null;
  state: PerformanceGoalState;
}

/** Audited fields. Always built here, so two snapshots have the same key order and compare as JSON. */
export function goalSnapshot(goal: GoalSnapshot): GoalSnapshot {
  return {
    title: goal.title,
    description: goal.description,
    measures: goal.measures,
    startDate: goal.startDate,
    dueDate: goal.dueDate,
    progress: goal.progress,
    targetTypeId: goal.targetTypeId,
    target: goal.target,
    weight: goal.weight,
    state: goal.state,
  };
}

/** before / after of an audit row: the same shape for every action. */
export const auditRecord = (goal: PerformanceGoalView) => ({ documentId: goal.documentId, ...goalSnapshot(goal) });

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type PerformanceGoalReader = Pick<PrismaClient, "performanceGoal" | "employee" | "gedpDocument" | "documentRevision">;

export interface PerformanceGoalsForDocument {
  documentId: number;
  status: DocumentStatus;
  /** The viewer may add, edit, delete or cancel goals right now. */
  canChange: boolean;
  /** WF-05: approved document, open cycle, owner - only the progress of goals in the plan may change. */
  canUpdateProgress: boolean;
  goals: PerformanceGoalView[];
  counters: PerformanceGoalCounters;
}

/** A goal of an APPROVED revision, shown to the owner under D5 with its live progress. */
function snapshotGoalView(
  documentId: number,
  goal: PackageGoalSnapshot,
  live: Pick<PerformanceGoalView, "progress" | "isTeamGoal"> | undefined,
): PerformanceGoalView {
  return {
    id: goal.id,
    documentId,
    title: goal.title,
    description: goal.description,
    measures: goal.measures,
    startDate: goal.startDate,
    dueDate: goal.dueDate,
    // The owner keeps moving progress on the live rows (goal-progress.ts): show that, not the old value.
    progress: live?.progress ?? progressFromPercent(goal.progress),
    targetTypeId: goal.targetTypeId,
    targetTypeCode: goal.targetTypeCode,
    target: goal.target,
    weight: goal.weight,
    state: goal.state,
    changedByManager: goal.changedByManager,
    // Set once when the goal is created and never changed, so the live row answers for any version.
    isTeamGoal: live?.isTeamGoal ?? false,
  };
}

/** D5: the owner's version of the package (last sent / approved), with the live progress of each goal. */
async function ownerVersionGoals(
  db: Pick<PrismaClient, "documentRevision">,
  documentId: number,
  live: readonly PerformanceGoalView[],
): Promise<PerformanceGoalView[]> {
  const version = await requireOwnerVersion(db, documentId);
  const liveById = new Map(live.map((goal) => [goal.id, goal]));
  return version.performanceGoals.map((goal) => snapshotGoalView(documentId, goal, liveById.get(goal.id)));
}

/** Performance goals of a document the viewer may see (NotFoundError otherwise). */
export async function loadPerformanceGoals(
  db: PerformanceGoalReader,
  viewer: Viewer,
  documentId: number,
  cycleStatus: CycleStatus,
): Promise<PerformanceGoalsForDocument> {
  const access = await requireDocumentPermission(db, viewer, documentId, "view");
  const isOwner = access.employeeId === viewer.id;
  const rows = await db.performanceGoal.findMany({ where: { documentId }, select: goalSelect, orderBy: { id: "asc" } });
  const live = rows.map(toView);
  // The owner's status and pending mark are read AFTER the rows: if N+1's first change commits in
  // between, the rows may hold it, but the mark then says so too and the owner's version is shown.
  const state = isOwner
    ? await db.gedpDocument.findUniqueOrThrow({ where: { id: documentId }, select: { status: true, pendingManagerChanges: true } })
    : access;
  // N+1, N+2 and HR always read the live rows; only the owner is shielded from an unsent draft.
  const goals =
    isOwner && ownerSeesVersionBeforeChanges(state.status, state.pendingManagerChanges)
      ? await ownerVersionGoals(db, documentId, live)
      : live;
  const scope = editScope("PERFORMANCE", state.status, cycleStatus === "OTWARTY");
  return {
    documentId,
    status: state.status,
    canChange: isOwner && scope === "FULL",
    canUpdateProgress: isOwner && scope === "PROGRESS_ONLY",
    goals,
    counters: performanceGoalCounters(goals),
  };
}

/** HR-05 list order: the order HR set in the cycle panel, ties by creation. */
export const targetTypeOrder: Prisma.TargetTypeOrderByWithRelationInput[] = [{ sortOrder: "asc" }, { id: "asc" }];
export const targetTypeOptionSelect = { id: true, code: true, namePl: true, nameEn: true, isNumeric: true } as const;

/**
 * Form context for a document: cycle year, selectable target types and the v2-05 limits (same data
 * the server uses). Target types belong to a cycle (HR-05); the year is unique, so it names the cycle.
 * `keepTypeIds`: types the document's goals already use, kept even if HR has deactivated them.
 */
export async function loadGoalFormContext(
  db: Pick<PrismaClient, "targetType" | "cycle">,
  cycleYear: number,
  keepTypeIds: readonly number[] = [],
): Promise<PerformanceGoalContext> {
  const [targetTypes, cycle] = await Promise.all([
    db.targetType.findMany({
      where: {
        cycle: { year: cycleYear },
        OR: [{ isActive: true }, { code: DEFAULT_TARGET_TYPE_CODE }, { id: { in: [...keepTypeIds] } }],
      },
      select: targetTypeOptionSelect,
      orderBy: targetTypeOrder,
    }),
    db.cycle.findUniqueOrThrow({
      where: { year: cycleYear },
      select: { minGoalWeight: true, maxPerformanceGoals: true },
    }),
  ]);
  return { cycleYear, targetTypes, minGoalWeight: cycle.minGoalWeight, maxGoalsInPlan: cycle.maxPerformanceGoals };
}
