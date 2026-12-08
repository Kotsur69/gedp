import "server-only";
import { checkClosingConditions, type ClosingDocument, type MissingCondition } from "@/domain/closing-conditions";
import { GOAL_PROGRESS_VALUES, progressFromPercent, type GoalProgress } from "@/domain/performance-goal";
import { closingInput, type GroupedCompletionRows } from "@/server/team";
import { COMPLETENESS_ISSUES, STATUS_BUCKETS, type CompletenessIssue, type StatusBucket } from "./filters";
import type { PersonRef, ReportPerson } from "./population";

// The four reports as pure functions of already-scoped rows (population.ts decides WHO). The page
// and the download build the same objects, so the counts on screen are the rows in the file.

const zeroCounts = <K extends string>(keys: readonly K[]): Record<K, number> =>
  Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

// ---------------------------------------------------------------------------
// RPT-01 status
// ---------------------------------------------------------------------------

export interface StatusReport {
  kind: "status";
  /** People per bucket under the people filters; the status filter does not change them. */
  counts: Record<StatusBucket, number>;
  total: number;
  /** People in the chosen bucket (all buckets when none is chosen). */
  rows: ReportPerson[];
}

export const statusBucketOf = (person: ReportPerson): StatusBucket => person.document?.status ?? "NONE";

export function buildStatusReport(people: readonly ReportPerson[], status: StatusBucket | null): StatusReport {
  const counts = zeroCounts(STATUS_BUCKETS);
  for (const person of people) counts[statusBucketOf(person)] += 1;
  return {
    kind: "status",
    counts,
    total: people.length,
    rows: status === null ? [...people] : people.filter((person) => statusBucketOf(person) === status),
  };
}

// ---------------------------------------------------------------------------
// RPT-02 completeness (the slide 5 closing conditions, WF-C1..C5)
// ---------------------------------------------------------------------------

export interface CompletenessRow {
  person: ReportPerson;
  issues: CompletenessIssue[];
  /** Weight sum of Part 2 goals in the plan (shown next to "weight sum" issues). */
  weightSum: number;
}

export interface CompletenessReport {
  kind: "completeness";
  requiredWeightSum: number;
  /** People with each issue under the people filters. */
  counts: Record<CompletenessIssue, number>;
  total: number;
  /** People with at least one issue. */
  incomplete: number;
  /** People with at least one issue (or with the chosen one). */
  rows: CompletenessRow[];
}

/** Which RPT-02 check a closing condition belongs to; the goal-count rules (min / max) are not ones. */
function issueOf(missing: MissingCondition): CompletenessIssue | null {
  switch (missing.key) {
    case "workflow.conditions.leadershipAcknowledged":
    case "workflow.conditions.valuesAcknowledged":
      return "groupGoalsNotAcknowledged";
    case "workflow.conditions.safetyCommitment":
      return "noSafetyCommitment";
    case "workflow.conditions.weightSum":
      return "weightSumNot100";
    case "workflow.conditions.minDevelopmentGoals":
      return "noDevelopmentGoal";
    case "workflow.conditions.minPerformanceGoals":
    case "workflow.conditions.maxPerformanceGoals":
    case "workflow.conditions.maxDevelopmentGoals":
    case "workflow.conditions.minGoalWeight":
      return null;
  }
}

/** A person with no document has acknowledged nothing and has no goals. */
function emptyDocument(rows: GroupedCompletionRows): ClosingDocument {
  return {
    groupGoals: rows.templates.map((template) => ({ type: template.type, isAcknowledged: false, commitment: null })),
    performanceGoals: [],
    developmentGoals: [],
    cycle: rows.rules,
  };
}

export function completenessRowOf(person: ReportPerson, rows: GroupedCompletionRows): CompletenessRow {
  const input = person.document ? closingInput(person.document.id, rows) : emptyDocument(rows);
  const found = new Set(checkClosingConditions(input).missing.map(issueOf));
  const weightSum = input.performanceGoals
    .filter((goal) => goal.state === "W_PLANIE")
    .reduce((sum, goal) => sum + (goal.weight ?? 0), 0);
  return { person, issues: COMPLETENESS_ISSUES.filter((issue) => found.has(issue)), weightSum };
}

export function buildCompletenessReport(
  people: readonly ReportPerson[],
  rows: GroupedCompletionRows,
  issue: CompletenessIssue | null,
): CompletenessReport {
  const all = people.map((person) => completenessRowOf(person, rows));
  const counts = zeroCounts(COMPLETENESS_ISSUES);
  for (const row of all) for (const found of row.issues) counts[found] += 1;
  const incomplete = all.filter((row) => row.issues.length > 0);
  return {
    kind: "completeness",
    requiredWeightSum: rows.rules.requiredWeightSum,
    counts,
    total: people.length,
    incomplete: incomplete.length,
    rows: issue === null ? incomplete : incomplete.filter((row) => row.issues.includes(issue)),
  };
}

// ---------------------------------------------------------------------------
// RPT-03 overdue validations
// ---------------------------------------------------------------------------

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface OverdueItem {
  person: ReportPerson;
  documentId: number;
  /** When the document last went to "Do walidacji". */
  since: Date;
  /** Whole days waited so far. */
  daysWaiting: number;
}

export interface OverdueGroup {
  /** Who should validate: the live manager (N+1), else the WF-09 override; null = nobody. */
  validator: PersonRef | null;
  isOverride: boolean;
  items: OverdueItem[];
}

export interface OverdueReport {
  kind: "overdue";
  days: number;
  total: number;
  /** Groups with the most overdue documents first; inside a group, the longest wait first. */
  groups: OverdueGroup[];
}

const NO_VALIDATOR_KEY = "none";
// Sorts "no validator" after every name.
const LAST_NAME = "￿";

/**
 * Documents in DO_WALIDACJI for longer than `days` (strictly more than days x 24 h). `sinceByDocument`
 * holds the latest move to DO_WALIDACJI from the status history; a document without one (e.g. an
 * imported status) counts from its last update.
 */
export function buildOverdueReport(
  people: readonly ReportPerson[],
  sinceByDocument: ReadonlyMap<number, Date>,
  days: number,
  now: Date,
): OverdueReport {
  const groups = new Map<string, OverdueGroup>();
  let total = 0;
  for (const person of people) {
    const document = person.document;
    if (document?.status !== "DO_WALIDACJI") continue;
    const since = sinceByDocument.get(document.id) ?? document.updatedAt;
    const waitedMs = now.getTime() - since.getTime();
    if (waitedMs <= days * DAY_MS) continue;

    const validator = person.manager ?? person.validatorOverride;
    const isOverride = !person.manager && validator !== null;
    // One block per validator AND role: someone who is N+1 of some people and override validator of
    // others gets two blocks, so the "override" label is always true for every row under it.
    const key = validator ? `${isOverride ? "override" : "manager"}:${validator.id}` : NO_VALIDATOR_KEY;
    const group = groups.get(key) ?? { validator, isOverride, items: [] };
    group.items.push({ person, documentId: document.id, since, daysWaiting: Math.floor(waitedMs / DAY_MS) });
    groups.set(key, group);
    total += 1;
  }

  const sorted = [...groups.values()]
    .map((group) => ({ ...group, items: group.items.toSorted((a, b) => b.daysWaiting - a.daysWaiting) }))
    .toSorted(
      (a, b) =>
        b.items.length - a.items.length ||
        (a.validator?.name ?? LAST_NAME).localeCompare(b.validator?.name ?? LAST_NAME, "pl"),
    );
  return { kind: "overdue", days, total, groups: sorted };
}

/** The groups cut to `limit` rows in total, in report order (the screen cap); empty groups are dropped. */
export function limitGroups(groups: readonly OverdueGroup[], limit: number): OverdueGroup[] {
  let left = limit;
  const kept: OverdueGroup[] = [];
  for (const group of groups) {
    if (left <= 0) break;
    const items = group.items.slice(0, left);
    left -= items.length;
    kept.push({ ...group, items });
  }
  return kept;
}

// ---------------------------------------------------------------------------
// RPT-04 goal progress per department
// ---------------------------------------------------------------------------

export interface ProgressRow {
  /** Null = people without a department. */
  department: string | null;
  people: number;
  goals: number;
  progress: Record<GoalProgress, number>;
}

export interface ProgressReport {
  kind: "progress";
  /** Departments by name (Polish collation), "no department" last. */
  rows: ProgressRow[];
  total: ProgressRow;
}

/** One goal of Part 2 or Part 3 that is in the plan (drafts and cancelled goals are not counted). */
export interface ProgressGoal {
  documentId: number;
  progress: number;
}

const emptyProgressRow = (department: string | null): ProgressRow => ({
  department,
  people: 0,
  goals: 0,
  progress: zeroCounts(GOAL_PROGRESS_VALUES),
});

export function buildProgressReport(people: readonly ReportPerson[], goals: readonly ProgressGoal[]): ProgressReport {
  const rowByDocument = new Map<number, ProgressRow>();
  const rows = new Map<string | null, ProgressRow>();
  const total = emptyProgressRow(null);

  for (const person of people) {
    const row = rows.get(person.department) ?? emptyProgressRow(person.department);
    row.people += 1;
    rows.set(person.department, row);
    total.people += 1;
    if (person.document) rowByDocument.set(person.document.id, row);
  }
  for (const goal of goals) {
    // Only goals of the listed people's documents count; anything else is ignored.
    const row = rowByDocument.get(goal.documentId);
    if (!row) continue;
    const bucket = progressFromPercent(goal.progress);
    row.goals += 1;
    row.progress[bucket] += 1;
    total.goals += 1;
    total.progress[bucket] += 1;
  }

  const sorted = [...rows.values()].toSorted((a, b) => {
    if (a.department === null) return 1;
    if (b.department === null) return -1;
    return a.department.localeCompare(b.department, "pl");
  });
  return { kind: "progress", rows: sorted, total };
}

// ---------------------------------------------------------------------------

export type Report = StatusReport | CompletenessReport | OverdueReport | ProgressReport;

/** People a report lists by name (what the audit of a download records); RPT-04 lists nobody. */
export function reportPeople(report: Report): ReportPerson[] {
  switch (report.kind) {
    case "status":
      return report.rows;
    case "completeness":
      return report.rows.map((row) => row.person);
    case "overdue":
      return report.groups.flatMap((group) => group.items.map((item) => item.person));
    case "progress":
      return [];
  }
}
