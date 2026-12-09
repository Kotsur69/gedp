import { z } from "zod";
import { parseIsoDate } from "@/domain/calendar-date";
import type { WorkflowAction } from "@/domain/document-status";
import type { PerformanceGoalState } from "@/domain/performance-goal";

// Document revisions (v2-12): every workflow transition stores a snapshot of the PACKAGE - the
// performance goals, the only part that is sent and approved (O1, Mati 9.12.2026) - in
// document_revision, in the same transaction as the status change. Pure and client-safe.
// - The owner sees what N+1 changed against their last SENT revision; N+1 sees what the owner
//   changed against their last SENT_TO_EMPLOYEE / RETURNED one (UI: v2-13).
// - D5: while N+1 edits an approved document, the owner is shown the last APPROVED revision.
// - A goal in any APPROVED revision is never hard-deleted; deleting it cancels it.
// The snapshot is JSONB: Postgres returns its keys in its own order, so snapshots are parsed with
// the schema below and compared field by field (diffPackage), never as serialized JSON.

export const REVISION_KINDS = ["SENT", "SENT_TO_EMPLOYEE", "RETURNED", "APPROVED"] as const;
export type RevisionKind = (typeof REVISION_KINDS)[number];

/**
 * The revision each status change writes. CLOSE (WF-09) is the owner approving their own plan, so
 * it is an APPROVED revision; RETURN hands the package back like SEND_TO_EMPLOYEE, under its own kind.
 */
export const REVISION_KIND_OF_ACTION: Readonly<Record<WorkflowAction, RevisionKind>> = Object.freeze({
  SEND: "SENT",
  APPROVE: "APPROVED",
  RETURN: "RETURNED",
  SEND_TO_EMPLOYEE: "SENT_TO_EMPLOYEE",
  CLOSE: "APPROVED",
});

/** Current snapshot layout; a new layout gets a new number and a reader for the old one. */
export const PACKAGE_SNAPSHOT_VERSION = 1;

const GOAL_STATES = ["SZKIC", "W_PLANIE", "ANULOWANY"] as const satisfies readonly PerformanceGoalState[];

const isoDate = z
  .string()
  .refine((value) => parseIsoDate(value) !== null)
  .nullable();
const dbId = z.number().int().positive();

/** One performance goal as stored: the database columns, dates as "YYYY-MM-DD", progress in percent. */
const packageGoalSchema = z
  .object({
    id: dbId,
    title: z.string(),
    description: z.string().nullable(),
    measures: z.string().nullable(),
    startDate: isoDate,
    dueDate: isoDate,
    progress: z.number().int().min(0).max(100),
    targetTypeId: dbId.nullable(),
    targetTypeCode: z.string().nullable(),
    target: z.string().nullable(),
    weight: z.number().int().nullable(),
    state: z.enum(GOAL_STATES),
    changedByManager: z.boolean(),
  })
  .strict();

const packageSnapshotSchema = z
  .object({ version: z.literal(PACKAGE_SNAPSHOT_VERSION), performanceGoals: z.array(packageGoalSchema) })
  .strict();

export type PackageGoalSnapshot = z.infer<typeof packageGoalSchema>;
export type PackageSnapshot = z.infer<typeof packageSnapshotSchema>;

/** Validates a snapshot read from the database (a boundary): a malformed one fails loudly. */
export function parsePackageSnapshot(value: unknown): PackageSnapshot {
  const parsed = packageSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join(".") || "(root)";
    throw new Error(`Malformed document_revision snapshot at ${where}`);
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

/**
 * The fields that make up the agreed plan, in the order a diff lists them. Progress and the
 * "changed by N+1" flag are left out: the owner moves progress all year, and the flag is a marker,
 * not content. The target type is compared by id; its code only labels it.
 */
export const DIFF_FIELDS = [
  "title",
  "description",
  "measures",
  "startDate",
  "dueDate",
  "targetTypeId",
  "target",
  "weight",
  "state",
] as const satisfies readonly (keyof PackageGoalSnapshot)[];
export type DiffField = (typeof DIFF_FIELDS)[number];

export type DiffValue = PackageGoalSnapshot[DiffField];

export interface FieldChange {
  field: DiffField;
  before: DiffValue;
  after: DiffValue;
}

/** ADDED: not in the base; REMOVED: no longer exists; CANCELLED: cancelled since the base. */
export type GoalChangeKind = "ADDED" | "CHANGED" | "CANCELLED" | "UNCHANGED" | "REMOVED";

export interface GoalDiff {
  goalId: number;
  kind: GoalChangeKind;
  /** CHANGED / CANCELLED: the plan fields that differ, in DIFF_FIELDS order; empty otherwise. */
  changes: FieldChange[];
}

function fieldChanges(before: PackageGoalSnapshot, after: PackageGoalSnapshot): FieldChange[] {
  return DIFF_FIELDS.filter((field) => before[field] !== after[field]).map((field) => ({
    field,
    before: before[field],
    after: after[field],
  }));
}

function goalDiff(before: PackageGoalSnapshot, after: PackageGoalSnapshot): GoalDiff {
  const changes = fieldChanges(before, after);
  const isCancelled = before.state !== "ANULOWANY" && after.state === "ANULOWANY";
  const kind: GoalChangeKind = isCancelled ? "CANCELLED" : changes.length > 0 ? "CHANGED" : "UNCHANGED";
  return { goalId: after.id, kind, changes };
}

/**
 * Per goal: what changed between a base revision and the current goals. Current goals come first in
 * their own order, then base goals that no longer exist (REMOVED).
 */
export function diffPackage(base: readonly PackageGoalSnapshot[], current: readonly PackageGoalSnapshot[]): GoalDiff[] {
  const baseById = new Map(base.map((goal) => [goal.id, goal]));
  const currentIds = new Set(current.map((goal) => goal.id));
  const present = current.map((goal): GoalDiff => {
    const before = baseById.get(goal.id);
    return before ? goalDiff(before, goal) : { goalId: goal.id, kind: "ADDED", changes: [] };
  });
  const removed = base
    .filter((goal) => !currentIds.has(goal.id))
    .map((goal): GoalDiff => ({ goalId: goal.id, kind: "REMOVED", changes: [] }));
  return [...present, ...removed];
}

export interface DiffSummary {
  added: number;
  changed: number;
  cancelled: number;
  removed: number;
}

/** Counts per kind (e.g. "2 goals changed, 1 new") - never goal contents. */
export function summarizeDiff(diff: readonly GoalDiff[]): DiffSummary {
  const count = (kind: GoalChangeKind) => diff.filter((entry) => entry.kind === kind).length;
  return { added: count("ADDED"), changed: count("CHANGED"), cancelled: count("CANCELLED"), removed: count("REMOVED") };
}
