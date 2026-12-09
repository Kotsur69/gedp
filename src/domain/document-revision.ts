import { z } from "zod";
import { parseIsoDate } from "@/domain/calendar-date";
import type { DocumentStatusValue, WorkflowAction } from "@/domain/document-status";
import type { PerformanceGoalState } from "@/domain/performance-goal";

// Document revisions (v2-12): every workflow transition stores a snapshot of the PACKAGE - the
// performance goals, the only part that is sent and approved (O1, Mati 9.12.2026) - in
// document_revision, in the same transaction as the status change. Pure and client-safe.
// - The owner sees what N+1 changed against their last SENT revision; N+1 sees what the owner
//   changed against their last SENT_TO_EMPLOYEE / RETURNED one (UI: v2-13).
// - D5: while N+1 has unsent changes, the owner is shown the newest SENT / APPROVED revision
//   (v2-13: in validation too, not only on an approved document).
// - A goal in any APPROVED revision is never hard-deleted; deleting it cancels it.
// - v2-17: an HR correction of a performance goal (any status) appends an HR_CORRECTION revision with
//   that goal's before / after. Every base read (latestRevision) gets the later HR corrections laid
//   over it (applyHrCorrections), so no diff shows HR's change as the owner's or N+1's, and the SENT /
//   APPROVED revision itself stays exactly what was sent or approved.
// The snapshot is JSONB: Postgres returns its keys in its own order, so snapshots are parsed with
// the schema below and compared field by field (diffPackage), never as serialized JSON.

export const REVISION_KINDS = ["SENT", "SENT_TO_EMPLOYEE", "RETURNED", "APPROVED", "HR_CORRECTION"] as const;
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

/**
 * The owner's version: what they last handed over (SENT) or had approved (APPROVED, a self-close
 * too). N+1's pending changes are measured against its newest revision, and the owner keeps seeing
 * it while they are unsent (D5); the owner's diff after SEND_TO_EMPLOYEE uses it as the base.
 */
export const OWNER_VERSION_KINDS = ["SENT", "APPROVED"] as const satisfies readonly RevisionKind[];

/** N+1's version: what N+1 last handed back. N+1's diff after the owner re-sends uses it as the base. */
export const HANDED_BACK_KINDS = ["SENT_TO_EMPLOYEE", "RETURNED"] as const satisfies readonly RevisionKind[];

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

/**
 * v2-17, HR_CORRECTION revisions only: the one goal HR changed - before null when HR added it,
 * after null when HR deleted it. An optional key, so the layout (and its version) stays the same.
 */
const hrCorrectionSchema = z
  .object({ goalId: dbId, before: packageGoalSchema.nullable(), after: packageGoalSchema.nullable() })
  .strict()
  .refine((correction) => correction.before !== null || correction.after !== null);

const packageSnapshotSchema = z
  .object({
    version: z.literal(PACKAGE_SNAPSHOT_VERSION),
    performanceGoals: z.array(packageGoalSchema),
    correction: hrCorrectionSchema.optional(),
  })
  .strict();

export type PackageGoalSnapshot = z.infer<typeof packageGoalSchema>;
export type PackageSnapshot = z.infer<typeof packageSnapshotSchema>;
export type HrGoalCorrection = z.infer<typeof hrCorrectionSchema>;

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
// HR corrections laid over a base (v2-17)
// ---------------------------------------------------------------------------

/**
 * HR's field changes on a goal of the base: only the plan fields HR changed, and only where the base
 * still held the value HR changed. A field someone else had already changed (e.g. N+1's unsent
 * change HR then corrected again) keeps its base value, so the diff still shows that it differs.
 */
function correctGoal(goal: PackageGoalSnapshot, before: PackageGoalSnapshot, after: PackageGoalSnapshot): PackageGoalSnapshot {
  const corrected: PackageGoalSnapshot = { ...goal };
  for (const field of DIFF_FIELDS) {
    if (before[field] !== after[field] && goal[field] === before[field]) Object.assign(corrected, { [field]: after[field] });
  }
  // The code only labels the type id; it follows the id.
  return corrected.targetTypeId === after.targetTypeId ? { ...corrected, targetTypeCode: after.targetTypeCode } : corrected;
}

/**
 * The base goals with HR's later corrections applied, oldest first. Field by field: a field someone
 * else changed since the base, and HR did not touch, keeps its base value, so that change still shows
 * in a diff. A goal HR added joins the base; a goal HR deleted leaves it; a correction of a goal that
 * is not in the base (added after it, e.g. by N+1) changes nothing - the goal is new to the diff anyway.
 */
export function applyHrCorrections(
  base: readonly PackageGoalSnapshot[],
  corrections: readonly HrGoalCorrection[],
): PackageGoalSnapshot[] {
  return corrections.reduce<PackageGoalSnapshot[]>((goals, { goalId, before, after }) => {
    const isInBase = goals.some((goal) => goal.id === goalId);
    if (after === null) return goals.filter((goal) => goal.id !== goalId);
    if (before === null) return isInBase ? goals : [...goals, after];
    return goals.map((goal) => (goal.id === goalId ? correctGoal(goal, before, after) : goal));
  }, [...base]);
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

/** A goal that differs from the base, as the screens list it (client-safe; built by src/server/package-diff.ts). */
export interface ChangedGoal extends GoalDiff {
  kind: Exclude<GoalChangeKind, "UNCHANGED">;
  /** The goal's title now, or in the base when it no longer exists (REMOVED). */
  title: string;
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

// ---------------------------------------------------------------------------
// Which diff a viewer is shown (v2-13)
// ---------------------------------------------------------------------------

/**
 * OWNER: the owner of a ZMIENIONY_PRZEZ_N1 document - what N+1 changed against the owner's version.
 * VALIDATOR_PENDING: N+1 with unsent changes - their own edits against the owner's version.
 * VALIDATOR_OWNER_CHANGES: N+1 after the owner re-sent - what the owner changed since N+1 handed the
 * goals back (SENT_TO_EMPLOYEE or RETURNED); none when the goals were never handed back.
 */
export type DiffPerspective = "OWNER" | "VALIDATOR_PENDING" | "VALIDATOR_OWNER_CHANGES";

export interface DiffViewerState {
  status: DocumentStatusValue;
  isOwner: boolean;
  /** The viewer validates the document (live N+1 or the HR-set substitute). */
  isValidator: boolean;
  hasPendingChanges: boolean;
}

export interface DiffChoice {
  perspective: DiffPerspective;
  /** The newest revision of these kinds is the base; the current goals are compared with it. */
  baseKinds: readonly RevisionKind[];
}

/**
 * The diff `viewer` is shown, or null for none. Never a diff that would reveal N+1's unsent draft to
 * the owner (D5): the owner only gets one once N+1 has sent the changes. N+2 and HR get none.
 */
export function diffChoice(viewer: DiffViewerState): DiffChoice | null {
  const { status, isOwner, isValidator, hasPendingChanges } = viewer;
  if (isOwner) return status === "ZMIENIONY_PRZEZ_N1" ? { perspective: "OWNER", baseKinds: OWNER_VERSION_KINDS } : null;
  if (!isValidator) return null;
  if (hasPendingChanges && (status === "DO_WALIDACJI" || status === "ZATWIERDZONY")) {
    return { perspective: "VALIDATOR_PENDING", baseKinds: OWNER_VERSION_KINDS };
  }
  if (status === "DO_WALIDACJI") return { perspective: "VALIDATOR_OWNER_CHANGES", baseKinds: HANDED_BACK_KINDS };
  return null;
}
