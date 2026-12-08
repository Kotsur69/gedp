import "server-only";
import {
  developmentGoalIssues,
  developmentGoalSchema,
  type CatalogOption,
  type DevelopmentGoalField as FormDevelopmentField,
} from "@/domain/development-goal";
import {
  DEFAULT_TARGET_TYPE_CODE,
  goalIssues,
  performanceGoalSchema,
  progressFromPercent,
  type GoalField as FormPerformanceField,
} from "@/domain/performance-goal";
import { bhpCommitmentSchema } from "@/server/group-goals";
import {
  DEVELOPMENT_GOAL_COLUMNS,
  GROUP_GOAL_COLUMNS,
  GROUP_GOAL_TYPES,
  IMPORTABLE_GOAL_STATES,
  PERFORMANCE_GOAL_COLUMNS,
  PROGRESS_MAX,
  PROGRESS_MIN,
  type DevelopmentGoalField,
  type GoalsColumn,
  type GroupGoalField,
  type PerformanceGoalField,
} from "./goals-columns";
import type {
  DevelopmentGoalRecord,
  GoalsImportIssueCode,
  GoalsRecord,
  GroupGoalRecord,
  PerformanceGoalRecord,
  SnapshotCycle,
  SnapshotDevelopmentGoal,
  SnapshotDocument,
  SnapshotEmployee,
  SnapshotPerformanceGoal,
  StoredGoalState,
} from "./goals-model";
import type { ImportIssue } from "./pipeline";
import { BOOLEAN_FALSE, BOOLEAN_TRUE } from "./structure-columns";

// One row of the goals import -> planned record (HR-11). Each data type is validated with the SAME
// zod schema as its form: performanceGoalSchema / developmentGoalSchema with the cycle context
// (weight 1-100, due date inside the cycle, known target type, active competency...), and
// bhpCommitmentSchema for the BHP commitment. The goal's state picks the schema mode, exactly like
// the form buttons: W_PLANIE validates as "Dodaj do planu", SZKIC as "Zapisz i zamknij".
// Every issue carries the sheet, the spreadsheet line and the column header.
//
// Absent optional column = keep the stored value (new record: the form's default). Empty cell = clear.

/** Cell of a field: undefined when the column is not in the sheet, else the trimmed text. */
export type CellReader<F extends string> = (field: F) => string | undefined;

/** Who / which document the row belongs to; resolved by the caller (goals.ts) before the row is planned. */
export interface RowContext {
  sheet: string;
  line: number;
  employee: SnapshotEmployee;
  cycle: SnapshotCycle;
  document: SnapshotDocument | null;
}

export interface RowResult {
  issues: ImportIssue[];
  /** Null when the row has errors. */
  after: GoalsRecord | null;
  /** Stored state of the same record; null for a new one. */
  before: GoalsRecord | null;
  /** Identifies the target record in the file (duplicate rows); null when the row has errors. */
  targetKey: string | null;
  /** The row adds a goal to the document (counts towards the per-document limit). */
  addsGoal: boolean;
}

type Report = (column: GoalsColumn | null, code: string, message: string) => void;

function reporter(ctx: RowContext, issues: ImportIssue[]): Report {
  return (column, code, message) =>
    issues.push({ sheet: ctx.sheet, line: ctx.line, column: column?.header ?? null, code, message });
}

const failed = (issues: ImportIssue[]): RowResult => ({ issues, after: null, before: null, targetKey: null, addsGoal: false });

function base(ctx: RowContext) {
  return {
    amei: ctx.employee.amei,
    employeeName: ctx.employee.name,
    year: ctx.cycle.year,
    employeeId: ctx.employee.id,
    cycleId: ctx.cycle.id,
    documentId: ctx.document?.id ?? null,
    documentStatus: ctx.document?.status ?? "SZKIC",
  };
}

/** Text compared for "same goal": trimmed, case-insensitive. */
const sameText = (a: string, b: string): boolean => a.trim().toLocaleLowerCase("pl") === b.trim().toLocaleLowerCase("pl");

const MAX_INT4 = 2_147_483_647;
const WHOLE_NUMBER = /^\d{1,10}$/;
const DECIMAL = /^[+-]?\d{1,15}(?:[.,]\d{1,15})?$/;

/** Stored value when the column is absent, else the cell (the schema trims and turns "" into null). */
const keepOr = <T>(cell: string | undefined, stored: T): string | T => (cell === undefined ? stored : cell);

// ---------------------------------------------------------------------------
// Shared cell rules
// ---------------------------------------------------------------------------

type GoalMatch<G> = { ok: true; goal: G | null } | { ok: false };

interface GoalLike {
  id: number;
  state: StoredGoalState;
}

/**
 * Which stored goal a row changes: `id_celu` when given, else the one live goal with the same title.
 * No match = a new goal. Cancelled goals are never matched by title, so a cancelled goal's title can
 * be used again; matched by id they are refused (GOAL_CANCELLED), as in the forms.
 */
function matchGoal<G extends GoalLike>(
  idCell: string | undefined,
  title: string,
  goals: readonly G[],
  titleOf: (goal: G) => string,
  idColumn: GoalsColumn,
  titleColumn: GoalsColumn,
  report: Report,
): GoalMatch<G> {
  if (idCell !== undefined && idCell !== "") {
    const id = WHOLE_NUMBER.test(idCell) ? Number(idCell) : NaN;
    if (!(id >= 1 && id <= MAX_INT4)) {
      report(idColumn, "GOAL_ID_INVALID", `"${idColumn.header}" must be a goal id (a whole number)`);
      return { ok: false };
    }
    const goal = goals.find((candidate) => candidate.id === id);
    if (!goal) {
      report(idColumn, "GOAL_NOT_FOUND", `Goal ${id} is not a goal of this person in this cycle`);
      return { ok: false };
    }
    if (goal.state === "ANULOWANY") {
      report(idColumn, "GOAL_CANCELLED", `Goal ${id} is cancelled and cannot be changed`);
      return { ok: false };
    }
    return { ok: true, goal };
  }
  if (title === "") return { ok: true, goal: null };
  const matches = goals.filter((goal) => goal.state !== "ANULOWANY" && sameText(titleOf(goal), title));
  if (matches.length > 1) {
    report(titleColumn, "AMBIGUOUS_GOAL", `Several goals have this title; give "${idColumn.header}" to pick one`);
    return { ok: false };
  }
  return { ok: true, goal: matches[0] ?? null };
}

/**
 * SZKIC or W_PLANIE; empty or absent keeps the stored state (new goal: SZKIC). Null = invalid.
 * Like the forms, a goal already in the plan stays there: W_PLANIE -> SZKIC is refused.
 */
function parseState(cell: string | undefined, stored: StoredGoalState | undefined, column: GoalsColumn, report: Report) {
  if (cell === undefined || cell === "") return stored ?? "SZKIC";
  const state = cell.toUpperCase();
  if (!(IMPORTABLE_GOAL_STATES as readonly string[]).includes(state)) {
    report(column, "STATE_INVALID", `"${column.header}" must be ${IMPORTABLE_GOAL_STATES.join(" or ")}`);
    return null;
  }
  if (stored === "W_PLANIE" && state === "SZKIC") {
    report(column, "STATE_DOWNGRADE", "A goal in the plan cannot go back to SZKIC");
    return null;
  }
  return state as StoredGoalState;
}

/** Whole percent 0-100; empty or absent keeps the stored value (new goal: 0). Null = invalid. */
function parsePercent(cell: string | undefined, stored: number | undefined, column: GoalsColumn, report: Report) {
  if (cell === undefined || cell === "") return stored ?? PROGRESS_MIN;
  const value = WHOLE_NUMBER.test(cell) ? Number(cell) : NaN;
  if (value >= PROGRESS_MIN && value <= PROGRESS_MAX) return value;
  report(column, "PROGRESS_INVALID", `"${column.header}" must be a whole number ${PROGRESS_MIN}-${PROGRESS_MAX}`);
  return null;
}

/** A number for the schema when the text is one ("30", "12,5"), else the text itself, which the schema refuses. */
function numberOrText(cell: string | undefined, stored: number | null): number | string | null {
  if (cell === undefined) return stored;
  if (cell === "") return null;
  return DECIMAL.test(cell) ? Number(cell.replace(",", ".")) : cell;
}

/**
 * Reports the form schema's issues under the file's column headers. A column that already has an
 * issue from the import's own checks (e.g. an unknown target type code) is not reported twice.
 */
function reportSchemaIssues<F extends string>(
  found: readonly { field: F | null; code: string }[],
  columnOf: (field: F) => GoalsColumn,
  issues: readonly ImportIssue[],
  report: Report,
): void {
  const alreadyReported = new Set(issues.map((issue) => issue.column));
  for (const { field, code } of found) {
    const column = field === null ? null : columnOf(field);
    if (column && alreadyReported.has(column.header)) continue;
    report(column, code, `${column ? `"${column.header}": ` : ""}${code}`);
  }
}

function findCatalog(options: readonly CatalogOption[], name: string): CatalogOption | undefined {
  return options.find((option) => sameText(option.namePl, name) || sameText(option.nameEn, name));
}

const catalogName = (options: readonly CatalogOption[], id: number | null): string | null =>
  id === null ? null : (options.find((option) => option.id === id)?.namePl ?? null);

// ---------------------------------------------------------------------------
// Performance goals (Part 2)
// ---------------------------------------------------------------------------

const P = PERFORMANCE_GOAL_COLUMNS;
const PERFORMANCE_FORM_FIELDS: Readonly<Record<FormPerformanceField, PerformanceGoalField>> = {
  title: "title",
  description: "description",
  measures: "measures",
  startDate: "startDate",
  dueDate: "dueDate",
  progress: "progress",
  targetTypeId: "targetType",
  target: "target",
  weight: "weight",
};

function performanceRecord(goal: SnapshotPerformanceGoal, ctx: RowContext): PerformanceGoalRecord {
  return {
    ...base(ctx),
    dataType: "performanceGoals",
    goalId: goal.id,
    title: goal.title,
    description: goal.description,
    measures: goal.measures,
    targetType: ctx.cycle.targetTypes.find((type) => type.id === goal.targetTypeId)?.code ?? null,
    targetTypeId: goal.targetTypeId,
    target: goal.target,
    startDate: goal.startDate,
    dueDate: goal.dueDate,
    progress: goal.progress,
    weight: goal.weight,
    state: goal.state,
  };
}

/** Target type code -> id in the row's cycle; empty = none (the schema falls back to the default type). */
function targetTypeIdOf(cell: string | undefined, stored: number | null, ctx: RowContext, report: Report) {
  if (cell === undefined) return stored;
  if (cell === "") return null;
  const type = ctx.cycle.targetTypes.find((candidate) => candidate.code === cell.toUpperCase());
  if (!type) report(P.targetType, "TARGET_TYPE_INVALID", `Unknown target type "${cell}" in cycle ${ctx.cycle.year}`);
  return type?.id ?? null;
}

export function planPerformanceRow(read: CellReader<PerformanceGoalField>, ctx: RowContext): RowResult {
  const issues: ImportIssue[] = [];
  const report = reporter(ctx, issues);
  const title = read("title") ?? "";
  const goals = ctx.document?.performanceGoals ?? [];
  const match = matchGoal(read("goalId"), title, goals, (goal) => goal.title, P.goalId, P.title, report);
  if (!match.ok) return failed(issues);
  const stored = match.goal;

  const state = parseState(read("state"), stored?.state, P.state, report);
  const progress = parsePercent(read("progress"), stored?.progress, P.progress, report);
  const targetTypeId = targetTypeIdOf(read("targetType"), stored?.targetTypeId ?? null, ctx, report);
  const input = {
    title,
    description: keepOr(read("description"), stored?.description ?? null),
    measures: keepOr(read("measures"), stored?.measures ?? null),
    startDate: keepOr(read("startDate"), stored?.startDate ?? null),
    dueDate: keepOr(read("dueDate"), stored?.dueDate ?? null),
    progress: progressFromPercent(progress ?? PROGRESS_MIN),
    targetTypeId,
    target: keepOr(read("target"), stored?.target ?? null),
    weight: numberOrText(read("weight"), stored?.weight ?? null),
  };
  // Same selectable types as the form: active ones, the default, and the goal's current type.
  const targetTypes = ctx.cycle.targetTypes.filter(
    (type) => type.isActive || type.code === DEFAULT_TARGET_TYPE_CODE || type.id === stored?.targetTypeId,
  );
  const mode = state === "W_PLANIE" ? "PLAN" : "DRAFT";
  const parsed = performanceGoalSchema(mode, {
    cycleYear: ctx.cycle.year,
    targetTypes,
    minGoalWeight: ctx.cycle.minGoalWeight,
    maxGoalsInPlan: ctx.cycle.maxPerformanceGoals,
    // Like the forms: a goal already in the plan keeps its weight without a new minimum check.
    unchangedPlanWeight: stored?.state === "W_PLANIE" ? stored.weight : null,
  }).safeParse(input);
  if (!parsed.success) {
    reportSchemaIssues(goalIssues(parsed.error), (field) => P[PERFORMANCE_FORM_FIELDS[field]], issues, report);
  }
  if (!parsed.success || issues.length > 0 || state === null || progress === null) return failed(issues);

  const data = parsed.data;
  const after: PerformanceGoalRecord = {
    ...base(ctx),
    dataType: "performanceGoals",
    goalId: stored?.id ?? null,
    title: data.title,
    description: data.description,
    measures: data.measures,
    targetType: ctx.cycle.targetTypes.find((type) => type.id === data.targetTypeId)?.code ?? null,
    targetTypeId: data.targetTypeId,
    target: data.target,
    startDate: data.startDate,
    dueDate: data.dueDate,
    progress,
    weight: data.weight,
    state,
  };
  return {
    issues,
    after,
    before: stored ? performanceRecord(stored, ctx) : null,
    targetKey: stored ? `goal:${stored.id}` : `new:${data.title.toLocaleLowerCase("pl")}`,
    addsGoal: stored === null,
  };
}

// ---------------------------------------------------------------------------
// Development goals (Part 3)
// ---------------------------------------------------------------------------

const D = DEVELOPMENT_GOAL_COLUMNS;
const DEVELOPMENT_FORM_FIELDS: Readonly<Record<FormDevelopmentField, DevelopmentGoalField>> = {
  competencyId: "competency",
  competencyCustom: "competencyCustom",
  developmentAreaId: "developmentArea",
  actionTitle: "actionTitle",
  actionDescription: "actionDescription",
  startDate: "startDate",
  endDate: "endDate",
  progress: "progress",
};

function developmentRecord(goal: SnapshotDevelopmentGoal, ctx: RowContext): DevelopmentGoalRecord {
  return {
    ...base(ctx),
    dataType: "developmentGoals",
    goalId: goal.id,
    competency: catalogName(ctx.cycle.competencies, goal.competencyId),
    competencyId: goal.competencyId,
    competencyCustom: goal.competencyCustom,
    developmentArea: catalogName(ctx.cycle.developmentAreas, goal.developmentAreaId),
    developmentAreaId: goal.developmentAreaId,
    actionTitle: goal.actionTitle,
    actionDescription: goal.actionDescription,
    startDate: goal.startDate,
    endDate: goal.endDate,
    progress: goal.progress,
    state: goal.state,
  };
}

/** Catalogue name -> id in the row's cycle (inactive ones too: the schema then says *_INACTIVE). */
function catalogIdOf(
  cell: string | undefined,
  stored: number | null,
  options: readonly CatalogOption[],
  column: GoalsColumn,
  code: GoalsImportIssueCode | "COMPETENCY_INVALID" | "AREA_INVALID",
  report: Report,
): number | null {
  if (cell === undefined) return stored;
  if (cell === "") return null;
  const option = findCatalog(options, cell);
  if (!option) report(column, code, `"${cell}" is not in the cycle's catalogue ("${column.header}")`);
  return option?.id ?? null;
}

/**
 * v2-07: the typed competency. An absent column keeps the stored text, except when the row names a
 * catalogue competency: the two never coexist, so picking one from the catalogue clears the text.
 */
function customCompetencyOf(cell: string | undefined, catalogCell: string | undefined, stored: string | null): string | null {
  if (cell !== undefined) return cell;
  return catalogCell !== undefined && catalogCell !== "" ? null : stored;
}

export function planDevelopmentRow(read: CellReader<DevelopmentGoalField>, ctx: RowContext): RowResult {
  const issues: ImportIssue[] = [];
  const report = reporter(ctx, issues);
  const actionTitle = read("actionTitle") ?? "";
  const goals = ctx.document?.developmentGoals ?? [];
  const match = matchGoal(read("goalId"), actionTitle, goals, (goal) => goal.actionTitle, D.goalId, D.actionTitle, report);
  if (!match.ok) return failed(issues);
  const stored = match.goal;

  const state = parseState(read("state"), stored?.state, D.state, report);
  const progress = parsePercent(read("progress"), stored?.progress, D.progress, report);
  const { competencies, developmentAreas } = ctx.cycle;
  const competencyCell = read("competency");
  const input = {
    competencyId: catalogIdOf(competencyCell, stored?.competencyId ?? null, competencies, D.competency, "COMPETENCY_INVALID", report),
    competencyCustom: customCompetencyOf(read("competencyCustom"), competencyCell, stored?.competencyCustom ?? null),
    developmentAreaId: catalogIdOf(
      read("developmentArea"),
      stored?.developmentAreaId ?? null,
      developmentAreas,
      D.developmentArea,
      "AREA_INVALID",
      report,
    ),
    actionTitle,
    actionDescription: keepOr(read("actionDescription"), stored?.actionDescription ?? null),
    startDate: keepOr(read("startDate"), stored?.startDate ?? null),
    endDate: keepOr(read("endDate"), stored?.endDate ?? null),
    progress: progressFromPercent(progress ?? PROGRESS_MIN),
  };
  const mode = state === "W_PLANIE" ? "PLAN" : "DRAFT";
  const context = { cycleYear: ctx.cycle.year, competencies, developmentAreas, maxGoalsInPlan: ctx.cycle.maxDevelopmentGoals };
  const parsed = developmentGoalSchema(mode, context).safeParse(input);
  if (!parsed.success) {
    reportSchemaIssues(developmentGoalIssues(parsed.error), (field) => D[DEVELOPMENT_FORM_FIELDS[field]], issues, report);
  }
  if (!parsed.success || issues.length > 0 || state === null || progress === null) return failed(issues);

  const data = parsed.data;
  const after: DevelopmentGoalRecord = {
    ...base(ctx),
    dataType: "developmentGoals",
    goalId: stored?.id ?? null,
    competency: catalogName(competencies, data.competencyId),
    competencyId: data.competencyId,
    competencyCustom: data.competencyCustom,
    developmentArea: catalogName(developmentAreas, data.developmentAreaId),
    developmentAreaId: data.developmentAreaId,
    actionTitle: data.actionTitle,
    actionDescription: data.actionDescription,
    startDate: data.startDate,
    endDate: data.endDate,
    progress,
    state,
  };
  return {
    issues,
    after,
    before: stored ? developmentRecord(stored, ctx) : null,
    targetKey: stored ? `goal:${stored.id}` : `new:${data.actionTitle.toLocaleLowerCase("pl")}`,
    addsGoal: stored === null,
  };
}

// ---------------------------------------------------------------------------
// Group goals (Part 1): acknowledgement + BHP commitment
// ---------------------------------------------------------------------------

const G = GROUP_GOAL_COLUMNS;

function parseBoolean(cell: string | undefined, column: GoalsColumn, report: Report): boolean | null {
  const value = (cell ?? "").toUpperCase();
  if (value === BOOLEAN_TRUE) return true;
  if (value === BOOLEAN_FALSE) return false;
  if (value === "") report(column, "REQUIRED", `"${column.header}" is required`);
  else report(column, "INVALID_BOOLEAN", `"${column.header}" must be ${BOOLEAN_TRUE} or ${BOOLEAN_FALSE}`);
  return null;
}

function templateOf(cell: string | undefined, ctx: RowContext, report: Report): { id: number; type: string } | null {
  const type = (cell ?? "").toUpperCase();
  if (type === "") {
    report(G.goalType, "REQUIRED", `"${G.goalType.header}" is required`);
    return null;
  }
  if (!(GROUP_GOAL_TYPES as readonly string[]).includes(type)) {
    report(G.goalType, "GOAL_TYPE_INVALID", `"${G.goalType.header}" must be ${GROUP_GOAL_TYPES.join(", ")}`);
    return null;
  }
  const templates = ctx.cycle.groupGoalTemplates.filter((template) => template.type === type);
  if (templates.length !== 1) {
    report(G.goalType, "TEMPLATE_NOT_FOUND", `Cycle ${ctx.cycle.year} has no single Group goal of type ${type}`);
    return null;
  }
  return templates[0];
}

/** The BHP commitment through the form's schema; null = invalid (reported). */
function bhpCommitment(raw: string, report: Report): string | null {
  const parsed = bhpCommitmentSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const code = parsed.error.issues[0]?.message ?? "INVALID_INPUT";
  report(G.hsCommitment, code, `"${G.hsCommitment.header}": ${code}`);
  return null;
}

/**
 * TAK acknowledges (and for BHP saves the commitment, which must pass the form's rule); NIE on a
 * goal not yet acknowledged changes nothing. An acknowledgement is final (G1-05): NIE on an
 * acknowledged goal is an error, never a deletion.
 */
export function planGroupRow(read: CellReader<GroupGoalField>, ctx: RowContext): RowResult {
  const issues: ImportIssue[] = [];
  const report = reporter(ctx, issues);
  const template = templateOf(read("goalType"), ctx, report);
  const acknowledged = parseBoolean(read("acknowledged"), G.acknowledged, report);
  if (template === null || acknowledged === null) return failed(issues);

  const stored = ctx.document?.acks.find((ack) => ack.templateId === template.id);
  const commitmentCell = read("hsCommitment");
  const record = (isAcknowledged: boolean, hsCommitment: string | null): GroupGoalRecord => ({
    ...base(ctx),
    dataType: "groupGoals",
    templateId: template.id,
    goalType: template.type,
    acknowledged: isAcknowledged,
    hsCommitment,
  });
  const before = stored ? record(true, stored.hsCommitment) : record(false, null);
  const hasCommitmentText = commitmentCell !== undefined && commitmentCell !== "";

  if (!acknowledged || template.type !== "BHP") {
    if (!acknowledged && stored) {
      report(G.acknowledged, "ACK_IRREVERSIBLE", "An acknowledged Group goal cannot be un-acknowledged");
    }
    if (hasCommitmentText) {
      const why = acknowledged ? "only the BHP goal has a commitment" : "a commitment needs the goal acknowledged";
      report(G.hsCommitment, "COMMITMENT_NOT_ALLOWED", `"${G.hsCommitment.header}" must be empty: ${why}`);
    }
    if (issues.length > 0) return failed(issues);
    const targetKey = `ack:${template.id}`;
    // NIE on a goal not acknowledged: before === after, so the row counts as unchanged.
    if (!acknowledged) return { issues, after: before, before, targetKey, addsGoal: false };
    const after = record(true, stored?.hsCommitment ?? null);
    return { issues, after, before: stored ? before : null, targetKey, addsGoal: false };
  }

  const commitment = bhpCommitment(commitmentCell ?? stored?.hsCommitment ?? "", report);
  if (commitment === null) return failed(issues);
  return { issues, after: record(true, commitment), before: stored ? before : null, targetKey: `ack:${template.id}`, addsGoal: false };
}
