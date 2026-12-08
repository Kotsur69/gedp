import type { CatalogOption } from "@/domain/development-goal";
import type { GoalsImportDataType } from "@/domain/goals-import";
import type { TargetTypeOption } from "@/domain/performance-goal";
import type { ImportPlan } from "./pipeline";

// Types shared by the goals and documents importer (HR-11): the database snapshot planning reads,
// the planned records, and the issue codes. Planning is pure over a GoalsSnapshot, so every rule is
// unit-testable without a database.

// ---------------------------------------------------------------------------
// Snapshot (what planning reads from the database)
// ---------------------------------------------------------------------------

export interface SnapshotEmployee {
  id: number;
  amei: string;
  name: string;
  department: string | null;
}

export interface SnapshotTargetType extends TargetTypeOption {
  isActive: boolean;
}

export interface SnapshotCycle {
  id: number;
  year: number;
  /** CycleStatus: PRZYGOTOWANIE, OTWARTY, ZAMKNIETY. Only an open cycle takes imported goals. */
  status: string;
  /** Every target type of the cycle, active or not (an inactive one is refused by the goal schema). */
  targetTypes: readonly SnapshotTargetType[];
  competencies: readonly CatalogOption[];
  developmentAreas: readonly CatalogOption[];
  groupGoalTemplates: readonly { id: number; type: string }[];
  /** v2-05: at most this many goals in the plan (null = no limit), and the minimum weight in the plan. */
  maxPerformanceGoals: number | null;
  maxDevelopmentGoals: number | null;
  minGoalWeight: number;
}

/** Goal state as stored (GoalState in prisma/schema.prisma). */
export type StoredGoalState = "SZKIC" | "W_PLANIE" | "ANULOWANY";

export interface SnapshotPerformanceGoal {
  id: number;
  title: string;
  description: string | null;
  measures: string | null;
  /** ISO YYYY-MM-DD. */
  startDate: string | null;
  /** ISO YYYY-MM-DD. */
  dueDate: string | null;
  targetTypeId: number | null;
  target: string | null;
  weight: number | null;
  /** Stored percent (0-100). */
  progress: number;
  state: StoredGoalState;
}

export interface SnapshotDevelopmentGoal {
  id: number;
  competencyId: number | null;
  competencyCustom: string | null;
  developmentAreaId: number | null;
  actionTitle: string;
  actionDescription: string | null;
  startDate: string | null;
  endDate: string | null;
  progress: number;
  state: StoredGoalState;
}

export interface SnapshotDocument {
  id: number;
  employeeId: number;
  cycleId: number;
  /** DocumentStatus: SZKIC, DO_WALIDACJI, ZWROCONY, ZATWIERDZONY. */
  status: string;
  performanceGoals: readonly SnapshotPerformanceGoal[];
  developmentGoals: readonly SnapshotDevelopmentGoal[];
  acks: readonly { templateId: number; hsCommitment: string | null }[];
}

export interface GoalsSnapshot {
  /** The people the file and the scope name (not necessarily everyone). */
  employees: readonly SnapshotEmployee[];
  /** The cycles the file names. */
  cycles: readonly SnapshotCycle[];
  /** Existing documents of those people in those cycles. */
  documents: readonly SnapshotDocument[];
}

// ---------------------------------------------------------------------------
// Planned records (flat JSON, so plans fingerprint and audit cleanly)
// ---------------------------------------------------------------------------

/** Who and which document every record belongs to. Ids are resolved at planning time. */
type RecordBase = {
  amei: string;
  employeeName: string;
  year: number;
  employeeId: number;
  cycleId: number;
  /** Null: the person has no document in this cycle yet; the import creates it (SZKIC). */
  documentId: number | null;
  /** Status the document has (SZKIC for a new one). Part of the fingerprint: a status change makes confirm stale. */
  documentStatus: string;
};

export type PerformanceGoalRecord = RecordBase & {
  dataType: "performanceGoals";
  /** Null for a new goal. */
  goalId: number | null;
  title: string;
  description: string | null;
  measures: string | null;
  /** target_type.code, shown to HR; the id below is what is stored. */
  targetType: string | null;
  targetTypeId: number | null;
  target: string | null;
  startDate: string | null;
  dueDate: string | null;
  progress: number;
  weight: number | null;
  state: string;
};

export type DevelopmentGoalRecord = RecordBase & {
  dataType: "developmentGoals";
  goalId: number | null;
  /** Catalogue names (Polish), shown to HR; the ids below are what is stored. */
  competency: string | null;
  competencyId: number | null;
  /** v2-07: competency typed by hand; set only when competencyId is null. */
  competencyCustom: string | null;
  developmentArea: string | null;
  developmentAreaId: number | null;
  actionTitle: string;
  actionDescription: string | null;
  startDate: string | null;
  endDate: string | null;
  progress: number;
  state: string;
};

export type GroupGoalRecord = RecordBase & {
  dataType: "groupGoals";
  templateId: number;
  goalType: string;
  acknowledged: boolean;
  hsCommitment: string | null;
};

export type GoalsRecord = PerformanceGoalRecord | DevelopmentGoalRecord | GroupGoalRecord;

export type GoalsPlan = ImportPlan<GoalsRecord>;

/** Business fields compared for the field-level diff and stored in the audit, per data type. */
export const DIFF_FIELDS: Readonly<Record<GoalsImportDataType, readonly string[]>> = {
  performanceGoals: [
    "title",
    "description",
    "measures",
    "targetType",
    "target",
    "startDate",
    "dueDate",
    "progress",
    "weight",
    "state",
  ],
  developmentGoals: [
    "competency",
    "competencyCustom",
    "developmentArea",
    "actionTitle",
    "actionDescription",
    "startDate",
    "endDate",
    "progress",
    "state",
  ],
  groupGoals: ["acknowledged", "hsCommitment"],
};

// ---------------------------------------------------------------------------
// Issue codes
// ---------------------------------------------------------------------------

/**
 * Codes of the goals importer. Field rules of the goal forms keep their own codes (performance-goal.ts,
 * development-goal.ts, group-goals.ts), so the same mistake reads the same on the form and here.
 */
export const GOALS_IMPORT_ISSUE_CODES = [
  // File as a whole (blocking)
  "NO_DATA_SHEETS",
  "MISSING_COLUMN",
  "DUPLICATE_COLUMN",
  "SCOPE_UNKNOWN_PEOPLE",
  // Row: who and which document
  "REQUIRED",
  "INVALID_AMEI",
  "INVALID_YEAR",
  "UNKNOWN_EMPLOYEE",
  "UNKNOWN_CYCLE",
  "CYCLE_NOT_OPEN",
  "DOCUMENT_NOT_DRAFT",
  // Row: which record
  "GOAL_ID_INVALID",
  "GOAL_NOT_FOUND",
  "AMBIGUOUS_GOAL",
  "GOAL_CANCELLED",
  "DUPLICATE_ROW",
  "TOO_MANY_GOALS",
  "GOALS_MAX_REACHED",
  "STATE_INVALID",
  "STATE_DOWNGRADE",
  "PROGRESS_INVALID",
  "GOAL_TYPE_INVALID",
  "TEMPLATE_NOT_FOUND",
  "INVALID_BOOLEAN",
  "ACK_IRREVERSIBLE",
  "COMMITMENT_NOT_ALLOWED",
] as const;
export type GoalsImportIssueCode = (typeof GOALS_IMPORT_ISSUE_CODES)[number];
