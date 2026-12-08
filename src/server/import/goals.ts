import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { ImportKind } from "@/generated/prisma/enums";
import type { PeopleScope } from "@/domain/data-export";
import {
  DEFAULT_GOALS_IMPORT_OPTIONS,
  GOALS_IMPORT_DATA_TYPES,
  type GoalsImportDataType,
  type GoalsImportOptions,
  type SkipReason,
} from "@/domain/goals-import";
import { MAX_DEVELOPMENT_GOALS_PER_DOCUMENT } from "@/server/development-goals";
import { isPlanFull } from "@/domain/performance-goal";
import { MAX_GOALS_PER_DOCUMENT } from "@/server/performance-goals";
import { GOALS_COLUMNS, GOALS_SHEET_NAMES, type GoalsColumn } from "./goals-columns";
import {
  DIFF_FIELDS,
  type GoalsPlan,
  type GoalsRecord,
  type GoalsSnapshot,
  type SnapshotDocument,
  type SnapshotEmployee,
} from "./goals-model";
import { planDevelopmentRow, planGroupRow, planPerformanceRow, type CellReader, type RowContext, type RowResult } from "./goals-rows";
import { loadGoalsSnapshot } from "./goals-snapshot";
import { applyGoals } from "./goals-write";
import type { FieldChange, ImportHandler, ImportIssue, PlannedChange, SkippedRow } from "./pipeline";
import { AMEI_PATTERN } from "./structure-columns";
import { readWorkbook, type RawRow, type RawSheet, type RawWorkbook } from "./table";

// Bulk import of goals and documents (HR-11) with scope selection (HR-12), plugged into the generic
// pipeline (parse -> validate -> diff preview -> confirm -> write + import_batch + audit).
// Format (proposed, Q-14): goals-columns.ts. Rules:
//  - each row is keyed by employee AMEI + cycle year; both must exist (UNKNOWN_EMPLOYEE / UNKNOWN_CYCLE)
//    and the cycle must be open, as in the forms (CYCLE_NOT_OPEN)
//  - field rules are the goal forms' zod schemas (goals-rows.ts)
//  - HR-12 scope (option `limitToScope`, default ON while Q-14 is open): rows of data types or people
//    HR did not choose are listed as skipped and never validated or written; named people must exist
//  - documents not in SZKIC are changed only with the explicit override `allowNonDraftDocuments`
//  - a person without a document in the cycle gets one (SZKIC), as on first opening the Goal Centre
//  - one row per record: a second row for the same goal / Group goal is DUPLICATE_ROW
//  - at most MAX_*_GOALS_PER_DOCUMENT goals per document, like the forms (TOO_MANY_GOALS)
//  - v2-05: at most cycle.max_*_goals goals in the plan per document, like "Dodaj do planu"
//    (GOALS_MAX_REACHED), and a weight in the plan of at least cycle.min_goal_weight (goal schema)
// Planning is pure (planGoals over a GoalsSnapshot); nothing is written before confirm.

const SKIP_NO_KEY = "";
const YEAR_PATTERN = /^\d{4}$/;
const MAX_GOALS: Readonly<Record<GoalsImportDataType, number>> = {
  performanceGoals: MAX_GOALS_PER_DOCUMENT,
  developmentGoals: MAX_DEVELOPMENT_GOALS_PER_DOCUMENT,
  // One acknowledgement per Group goal; the template rule already bounds them.
  groupGoals: Number.POSITIVE_INFINITY,
};

// ---------------------------------------------------------------------------
// Sheets and columns
// ---------------------------------------------------------------------------

interface DataSheet {
  dataType: GoalsImportDataType;
  sheet: RawSheet;
  /** Field -> column position; absent optional columns are missing. */
  index: Readonly<Record<string, number | undefined>>;
}

const sameName = (a: string, b: string): boolean => a.trim().toLocaleLowerCase("pl") === b.trim().toLocaleLowerCase("pl");

function dataTypeOfSheet(name: string): GoalsImportDataType | undefined {
  return GOALS_IMPORT_DATA_TYPES.find((type) => sameName(GOALS_SHEET_NAMES[type], name));
}

function mapColumns(sheet: RawSheet, dataType: GoalsImportDataType, fileErrors: ImportIssue[]): DataSheet {
  const index: Record<string, number | undefined> = {};
  const columns: Readonly<Record<string, GoalsColumn>> = GOALS_COLUMNS[dataType];
  for (const [field, { header, columnRequired, aliases = [] }] of Object.entries(columns)) {
    const names = [header, ...aliases];
    // The current header and a former one in the same sheet count as a duplicate column.
    const positions = sheet.table.headers.flatMap((h, i) => (names.includes(h) ? [i] : []));
    const fileIssue = (code: string, message: string) => fileErrors.push({ sheet: sheet.name, line: 1, column: header, code, message });
    if (positions.length > 1) fileIssue("DUPLICATE_COLUMN", `Column "${header}" appears more than once in "${sheet.name}"`);
    else if (positions.length === 1) index[field] = positions[0];
    else if (columnRequired) fileIssue("MISSING_COLUMN", `Required column "${header}" is missing in "${sheet.name}"`);
  }
  return { dataType, sheet, index };
}

interface MappedWorkbook {
  sheets: DataSheet[];
  unknownSheets: SkippedRow[];
  fileErrors: ImportIssue[];
}

/** Sheets the format knows, mapped to fields. Unknown sheets are listed as skipped, never read. */
export function mapWorkbook(workbook: RawWorkbook): MappedWorkbook {
  const sheets: DataSheet[] = [];
  const unknownSheets: SkippedRow[] = [];
  const fileErrors: ImportIssue[] = [];
  for (const sheet of workbook.sheets) {
    const dataType = dataTypeOfSheet(sheet.name);
    if (dataType) sheets.push(mapColumns(sheet, dataType, fileErrors));
    else unknownSheets.push({ sheet: sheet.name, line: 1, key: SKIP_NO_KEY, reason: "UNKNOWN_SHEET" });
  }
  if (sheets.length === 0) {
    const expected = GOALS_IMPORT_DATA_TYPES.map((type) => `"${GOALS_SHEET_NAMES[type]}"`).join(", ");
    fileErrors.push({ line: null, column: null, code: "NO_DATA_SHEETS", message: `The workbook has none of the sheets ${expected}` });
  }
  return { sheets, unknownSheets, fileErrors };
}

const cellReader = (sheet: DataSheet, row: RawRow): CellReader<string> => (field) => {
  const position = sheet.index[field];
  return position === undefined ? undefined : (row.cells[position] ?? "").trim();
};

/** AMEIs and years the file names (for loading the snapshot); malformed values are left out. */
export function namedKeys(mapped: MappedWorkbook): { ameis: string[]; years: number[] } {
  const ameis = new Set<string>();
  const years = new Set<number>();
  for (const sheet of mapped.sheets) {
    for (const row of sheet.sheet.table.rows) {
      const read = cellReader(sheet, row);
      const amei = (read("amei") ?? "").toUpperCase();
      const year = read("year") ?? "";
      if (AMEI_PATTERN.test(amei)) ameis.add(amei);
      if (YEAR_PATTERN.test(year)) years.add(Number(year));
    }
  }
  return { ameis: [...ameis], years: [...years] };
}

/** AMEIs the scope names explicitly ("one", "selected"). */
function scopeAmeis(people: PeopleScope): string[] {
  if (people.kind === "one") return [people.amei];
  return people.kind === "selected" ? people.ameis : [];
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface Candidate {
  dataType: GoalsImportDataType;
  sheet: string;
  line: number;
  issues: ImportIssue[];
  result: RowResult | null;
  /** Document the row writes into, as employeeId:cycleId. */
  documentKey: string | null;
  /** v2-05: the cycle's maximum of goals of this kind in the plan; null = no limit (or no cycle). */
  maxInPlan: number | null;
}

interface Lookup {
  employees: ReadonlyMap<string, SnapshotEmployee>;
  cycles: ReadonlyMap<number, GoalsSnapshot["cycles"][number]>;
  documents: ReadonlyMap<string, SnapshotDocument>;
}

const documentKeyOf = (employeeId: number, cycleId: number): string => `${employeeId}:${cycleId}`;

function lookupOf(snapshot: GoalsSnapshot): Lookup {
  return {
    employees: new Map(snapshot.employees.map((e) => [e.amei, e])),
    cycles: new Map(snapshot.cycles.map((c) => [c.year, c])),
    documents: new Map(snapshot.documents.map((d) => [documentKeyOf(d.employeeId, d.cycleId), d])),
  };
}

function personInScope(amei: string, people: PeopleScope, employees: Lookup["employees"]): boolean {
  switch (people.kind) {
    case "all":
      return true;
    case "one":
      return amei === people.amei;
    case "selected":
      return people.ameis.includes(amei);
    case "department":
      return employees.get(amei)?.department === people.department;
  }
}

/** Resolves AMEI + year + document; reports what is missing. Null when the row cannot be planned. */
function rowContext(
  read: CellReader<string>,
  sheet: DataSheet,
  line: number,
  lookup: Lookup,
  options: GoalsImportOptions,
  issues: ImportIssue[],
): RowContext | null {
  const name = sheet.sheet.name;
  const columns: Readonly<Record<string, GoalsColumn>> = GOALS_COLUMNS[sheet.dataType];
  const report = (field: string | null, code: string, message: string) =>
    issues.push({ sheet: name, line, column: field === null ? null : columns[field].header, code, message });

  const amei = (read("amei") ?? "").toUpperCase();
  const yearText = read("year") ?? "";
  if (amei === "") report("amei", "REQUIRED", `"${columns.amei.header}" is required`);
  else if (!AMEI_PATTERN.test(amei)) report("amei", "INVALID_AMEI", `"${amei.slice(0, 50)}" is not a valid AMEI`);
  if (yearText === "") report("year", "REQUIRED", `"${columns.year.header}" is required`);
  else if (!YEAR_PATTERN.test(yearText)) report("year", "INVALID_YEAR", `"${yearText.slice(0, 50)}" is not a year`);
  if (issues.length > 0) return null;

  const employee = lookup.employees.get(amei);
  const cycle = lookup.cycles.get(Number(yearText));
  if (!employee) report("amei", "UNKNOWN_EMPLOYEE", `No employee with AMEI ${amei}`);
  if (!cycle) report("year", "UNKNOWN_CYCLE", `No cycle for year ${yearText}`);
  if (!employee || !cycle) return null;
  if (cycle.status !== "OTWARTY") {
    report("year", "CYCLE_NOT_OPEN", `Cycle ${cycle.year} is ${cycle.status}; goals change only in an open cycle`);
    return null;
  }

  const document = lookup.documents.get(documentKeyOf(employee.id, cycle.id)) ?? null;
  if (document && document.status !== "SZKIC" && !options.allowNonDraftDocuments) {
    const message = `The document of ${amei} for ${cycle.year} is ${document.status}; tick the override to change it`;
    report(null, "DOCUMENT_NOT_DRAFT", message);
    return null;
  }
  return { sheet: name, line, employee, cycle, document };
}

const ROW_PLANNERS: Readonly<Record<GoalsImportDataType, (read: CellReader<string>, ctx: RowContext) => RowResult>> = {
  performanceGoals: planPerformanceRow,
  developmentGoals: planDevelopmentRow,
  groupGoals: planGroupRow,
};

const PLAN_LIMIT_OF: Readonly<Record<GoalsImportDataType, "maxPerformanceGoals" | "maxDevelopmentGoals" | null>> = {
  performanceGoals: "maxPerformanceGoals",
  developmentGoals: "maxDevelopmentGoals",
  groupGoals: null,
};

function maxInPlanOf(ctx: RowContext | null, dataType: GoalsImportDataType): number | null {
  const limit = PLAN_LIMIT_OF[dataType];
  return ctx === null || limit === null ? null : ctx.cycle[limit];
}

function storedInPlanCount(document: SnapshotDocument | null, dataType: GoalsImportDataType): number {
  if (!document || dataType === "groupGoals") return 0;
  const goals = dataType === "performanceGoals" ? document.performanceGoals : document.developmentGoals;
  return goals.filter((goal) => goal.state === "W_PLANIE").length;
}

/** The row puts a goal into the plan that is not there yet (new W_PLANIE, or SZKIC -> W_PLANIE). */
function entersPlan(result: RowResult | null): boolean {
  const after = result?.after;
  if (!after || after.dataType === "groupGoals") return false;
  const before = result.before;
  const wasInPlan = before !== null && before.dataType !== "groupGoals" && before.state === "W_PLANIE";
  return after.state === "W_PLANIE" && !wasInPlan;
}

function storedGoalCount(document: SnapshotDocument | null, dataType: GoalsImportDataType): number {
  if (!document) return 0;
  if (dataType === "performanceGoals") return document.performanceGoals.length;
  return dataType === "developmentGoals" ? document.developmentGoals.length : 0;
}

const isValid = (c: Candidate): boolean => c.result !== null && c.issues.length === 0;

function reject(candidate: Candidate, code: string, message: string): void {
  candidate.issues.push({ sheet: candidate.sheet, line: candidate.line, column: null, code, message });
}

/** One row per record; the later rows for the same goal / Group goal are errors. */
function rejectDuplicates(candidates: readonly Candidate[]): void {
  const firstLine = new Map<string, Candidate>();
  for (const candidate of candidates.filter(isValid)) {
    const key = `${candidate.dataType}:${candidate.documentKey}:${candidate.result?.targetKey}`;
    const first = firstLine.get(key);
    if (first) reject(candidate, "DUPLICATE_ROW", `Same record as line ${first.line} of "${first.sheet}"`);
    else firstLine.set(key, candidate);
  }
}

/** Valid rows that add goals beyond the per-document limit are errors (counted in file order). */
function rejectOverLimit(candidates: readonly Candidate[], lookup: Lookup): void {
  const counts = new Map<string, number>();
  for (const candidate of candidates.filter((c) => isValid(c) && c.result?.addsGoal)) {
    const key = `${candidate.dataType}:${candidate.documentKey}`;
    const stored = storedGoalCount(lookup.documents.get(candidate.documentKey ?? "") ?? null, candidate.dataType);
    const count = (counts.get(key) ?? stored) + 1;
    counts.set(key, count);
    const max = MAX_GOALS[candidate.dataType];
    if (count > max) reject(candidate, "TOO_MANY_GOALS", `A document may have at most ${max} goals of this kind`);
  }
}

/**
 * v2-05: valid rows that put a goal into a plan already holding the cycle's maximum are errors
 * (counted in file order, after the goals already in the plan). A goal never leaves the plan in an
 * import (STATE_DOWNGRADE), so the count only grows.
 */
function rejectOverPlanLimit(candidates: readonly Candidate[], lookup: Lookup): void {
  const counts = new Map<string, number>();
  for (const candidate of candidates.filter((c) => isValid(c) && c.maxInPlan !== null && entersPlan(c.result))) {
    const key = `${candidate.dataType}:${candidate.documentKey}`;
    const document = lookup.documents.get(candidate.documentKey ?? "") ?? null;
    const inPlan = counts.get(key) ?? storedInPlanCount(document, candidate.dataType);
    if (isPlanFull(inPlan, candidate.maxInPlan)) {
      reject(candidate, "GOALS_MAX_REACHED", `The plan may hold at most ${candidate.maxInPlan} goals of this kind`);
      continue;
    }
    counts.set(key, inPlan + 1);
  }
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

function fieldChanges(before: GoalsRecord | null, after: GoalsRecord): FieldChange[] {
  const b = before as Readonly<Record<string, string | number | boolean | null>> | null;
  const a = after as Readonly<Record<string, string | number | boolean | null>>;
  return DIFF_FIELDS[after.dataType]
    .filter((field) => b === null || b[field] !== a[field])
    .map((field) => ({ field, before: b === null ? null : b[field], after: a[field] }));
}

function skip(sheet: string, row: RawRow, key: string, reason: SkipReason): SkippedRow {
  return { sheet, line: row.line, key, reason };
}

/** Validates and diffs a workbook against a snapshot of the database, within HR's scope. Pure. */
export function planGoals(
  workbook: RawWorkbook,
  snapshot: GoalsSnapshot,
  options: GoalsImportOptions = DEFAULT_GOALS_IMPORT_OPTIONS,
): GoalsPlan {
  const mapped = mapWorkbook(workbook);
  const base = {
    kind: ImportKind.CELE_I_DOKUMENTY,
    totalRows: mapped.sheets.reduce((sum, s) => sum + s.sheet.table.rows.length, 0),
    created: [],
    changed: [],
    deactivated: [],
    unchangedCount: 0,
    errors: [],
    appliedScope: { ...options },
  };
  const lookup = lookupOf(snapshot);
  const unknownPeople = options.limitToScope ? scopeAmeis(options.people).filter((a) => !lookup.employees.has(a)) : [];
  if (unknownPeople.length > 0) {
    const message = `Unknown AMEI in the chosen scope: ${unknownPeople.join(", ")}`;
    mapped.fileErrors.push({ line: null, column: null, code: "SCOPE_UNKNOWN_PEOPLE", message, people: unknownPeople });
  }
  if (mapped.fileErrors.length > 0) return { ...base, fileErrors: mapped.fileErrors, skipped: mapped.unknownSheets };

  const skipped: SkippedRow[] = [...mapped.unknownSheets];
  const candidates: Candidate[] = [];
  for (const sheet of mapped.sheets) {
    const name = sheet.sheet.name;
    const typeInScope = !options.limitToScope || options.dataTypes.includes(sheet.dataType);
    for (const row of sheet.sheet.table.rows) {
      const read = cellReader(sheet, row);
      const amei = (read("amei") ?? "").toUpperCase();
      if (!typeInScope) {
        skipped.push(skip(name, row, amei, "DATA_TYPE_NOT_SELECTED"));
        continue;
      }
      if (options.limitToScope && !personInScope(amei, options.people, lookup.employees)) {
        skipped.push(skip(name, row, amei, "PERSON_NOT_SELECTED"));
        continue;
      }
      const issues: ImportIssue[] = [];
      const ctx = rowContext(read, sheet, row.line, lookup, options, issues);
      const result = ctx ? ROW_PLANNERS[sheet.dataType](read, ctx) : null;
      issues.push(...(result?.issues ?? []));
      const documentKey = ctx ? documentKeyOf(ctx.employee.id, ctx.cycle.id) : null;
      const maxInPlan = maxInPlanOf(ctx, sheet.dataType);
      candidates.push({ dataType: sheet.dataType, sheet: name, line: row.line, issues, result, documentKey, maxInPlan });
    }
  }
  rejectDuplicates(candidates);
  rejectOverLimit(candidates, lookup);
  rejectOverPlanLimit(candidates, lookup);

  const created: PlannedChange<GoalsRecord>[] = [];
  const changed: PlannedChange<GoalsRecord>[] = [];
  let unchangedCount = 0;
  for (const candidate of candidates.filter(isValid)) {
    const { before, after } = candidate.result as RowResult & { after: GoalsRecord };
    const fields = fieldChanges(before, after);
    const change = { sheet: candidate.sheet, line: candidate.line, key: after.amei, before, after, fields };
    if (before === null) created.push(change);
    else if (fields.length > 0) changed.push(change);
    else unchangedCount += 1;
  }
  const errors = candidates.flatMap((c) => c.issues);
  return { ...base, created, changed, unchangedCount, errors, fileErrors: [], skipped };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

// One import may write tens of thousands of goals row by row, so it gets more time than a form save.
const GOALS_IMPORT_TIMEOUT_MS = 5 * 60_000;
const LOCK_CHUNK_SIZE = 5000;

/**
 * Locks the documents of the people and cycles the file names (in id order), and only those: every
 * goal, acknowledgement and status write locks its document row first (goal-document.ts,
 * workflow.ts), so the re-planned state holds until the import commits while everyone else keeps
 * working. Documents created concurrently are caught by the unique key (goals-write.ts).
 */
async function lockNamedDocuments(tx: Prisma.TransactionClient, workbook: RawWorkbook): Promise<void> {
  const { ameis, years } = namedKeys(mapWorkbook(workbook));
  if (ameis.length === 0 || years.length === 0) return;
  const sorted = [...ameis].sort();
  for (let start = 0; start < sorted.length; start += LOCK_CHUNK_SIZE) {
    const chunk = sorted.slice(start, start + LOCK_CHUNK_SIZE);
    await tx.$executeRaw`
      SELECT d.id FROM gedp_document d
      JOIN employee e ON e.id = d.employee_id
      JOIN cycle c ON c.id = d.cycle_id
      WHERE e.amei IN (${Prisma.join(chunk)}) AND c.year IN (${Prisma.join(years)})
      ORDER BY d.id
      FOR UPDATE OF d`;
  }
  // v2-05: the named cycles too, FOR SHARE like the goal forms (goal-document.ts), so HR cannot
  // change the goal limits between the re-plan and the commit. After the documents, in the same
  // order as the forms (document, then cycle); share locks do not block each other.
  await tx.$executeRaw`SELECT id FROM cycle WHERE year IN (${Prisma.join(years)}) ORDER BY id FOR SHARE`;
}

export const goalsImport: ImportHandler<GoalsRecord, RawWorkbook, GoalsImportOptions> = {
  kind: ImportKind.CELE_I_DOKUMENTY,
  txOptions: { timeout: GOALS_IMPORT_TIMEOUT_MS },
  read: readWorkbook,
  lockForWrite: lockNamedDocuments,
  plan: async (db, workbook, ctx) => {
    const options = ctx.options ?? DEFAULT_GOALS_IMPORT_OPTIONS;
    const { ameis, years } = namedKeys(mapWorkbook(workbook));
    const scopePeople = options.limitToScope ? scopeAmeis(options.people) : [];
    const snapshot = await loadGoalsSnapshot(db, [...ameis, ...scopePeople], years);
    return planGoals(workbook, snapshot, options);
  },
  apply: applyGoals,
};
