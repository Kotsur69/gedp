import "server-only";
import { GOAL_PROGRESS_VALUES, type GoalProgress } from "@/domain/performance-goal";
import { TIME_ZONE } from "@/i18n/format";
import type { Cell, SheetTable } from "@/server/export/sheets";
import type { CompletenessReport, OverdueReport, ProgressReport, ProgressRow, Report, StatusReport } from "./builders";
import { statusBucketOf } from "./builders";
import { COMPLETENESS_ISSUES, type CompletenessIssue, type ReportKind, type StatusBucket } from "./filters";
import type { ReportPerson } from "./population";

// A report as one table for the .xlsx / CSV download (RPT-05). Headers and status names are in the
// viewer's language (the action passes the translated labels), because these files are read by
// people; AMEIs and ISO dates stay as they are, so the file can still be filtered and joined.

export const REPORT_COLUMNS = [
  "name",
  "amei",
  "department",
  "location",
  "manager",
  "status",
  "weightSum",
  "validator",
  "validatorAmei",
  "inValidationSince",
  "daysWaiting",
  "people",
  "goals",
  "completedShare",
] as const;
export type ReportColumn = (typeof REPORT_COLUMNS)[number];

export interface ReportFileLabels {
  sheetName: Readonly<Record<ReportKind, string>>;
  column: Readonly<Record<ReportColumn, string>>;
  status: Readonly<Record<StatusBucket, string>>;
  issue: Readonly<Record<CompletenessIssue, string>>;
  progress: Readonly<Record<GoalProgress, string>>;
  yes: string;
  no: string;
  noDepartment: string;
  noValidator: string;
  total: string;
}

/** Excel refuses sheet names over 31 characters or with any of : \ / ? * [ ]. */
const MAX_SHEET_NAME_LENGTH = 31;
const SHEET_NAME_FORBIDDEN = /[:\\/?*[\]]/g;
const FALLBACK_SHEET_NAME = "Report";

export function sheetName(name: string): string {
  return name.replace(SHEET_NAME_FORBIDDEN, " ").trim().slice(0, MAX_SHEET_NAME_LENGTH) || FALLBACK_SHEET_NAME;
}

// en-CA formats as YYYY-MM-DD.
const isoDay = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

/** YYYY-MM-DD in company time (the day the screen shows). */
export const isoDateInCompanyTime = (date: Date): string => isoDay.format(date);

type Table = Omit<SheetTable, "name">;

const personCells = (person: ReportPerson): Cell[] => [
  person.name,
  person.amei,
  person.department,
  person.location,
  person.manager?.name ?? null,
];

function statusTable(report: StatusReport, labels: ReportFileLabels): Table {
  const c = labels.column;
  return {
    headers: [c.name, c.amei, c.department, c.location, c.manager, c.status],
    rows: report.rows.map((person) => [...personCells(person), labels.status[statusBucketOf(person)]]),
  };
}

function completenessTable(report: CompletenessReport, labels: ReportFileLabels): Table {
  const c = labels.column;
  return {
    headers: [
      c.name,
      c.amei,
      c.department,
      c.location,
      c.manager,
      c.status,
      ...COMPLETENESS_ISSUES.map((issue) => labels.issue[issue]),
      c.weightSum,
    ],
    rows: report.rows.map((row) => [
      ...personCells(row.person),
      labels.status[statusBucketOf(row.person)],
      ...COMPLETENESS_ISSUES.map((issue) => (row.issues.includes(issue) ? labels.yes : labels.no)),
      row.weightSum,
    ]),
  };
}

function overdueTable(report: OverdueReport, labels: ReportFileLabels): Table {
  const c = labels.column;
  return {
    headers: [c.validator, c.validatorAmei, c.name, c.amei, c.department, c.location, c.inValidationSince, c.daysWaiting],
    rows: report.groups.flatMap((group) =>
      group.items.map((item): Cell[] => [
        group.validator?.name ?? labels.noValidator,
        group.validator?.amei ?? null,
        item.person.name,
        item.person.amei,
        item.person.department,
        item.person.location,
        isoDateInCompanyTime(item.since),
        item.daysWaiting,
      ]),
    ),
  };
}

const PERCENT = 100;

/** Share of completed goals in whole percent; null with no goals (nothing to compare). */
export function completedShare(row: ProgressRow): number | null {
  return row.goals === 0 ? null : Math.round((row.progress.UKONCZONY / row.goals) * PERCENT);
}

function progressTable(report: ProgressReport, labels: ReportFileLabels): Table {
  const c = labels.column;
  const cells = (row: ProgressRow, department: string): Cell[] => [
    department,
    row.people,
    row.goals,
    ...GOAL_PROGRESS_VALUES.map((value) => row.progress[value]),
    completedShare(row),
  ];
  return {
    headers: [c.department, c.people, c.goals, ...GOAL_PROGRESS_VALUES.map((v) => labels.progress[v]), c.completedShare],
    rows: [
      ...report.rows.map((row) => cells(row, row.department ?? labels.noDepartment)),
      cells(report.total, labels.total),
    ],
  };
}

function tableOf(report: Report, labels: ReportFileLabels): Table {
  switch (report.kind) {
    case "status":
      return statusTable(report, labels);
    case "completeness":
      return completenessTable(report, labels);
    case "overdue":
      return overdueTable(report, labels);
    case "progress":
      return progressTable(report, labels);
  }
}

export function reportTable(report: Report, labels: ReportFileLabels): SheetTable {
  return { name: sheetName(labels.sheetName[report.kind]), ...tableOf(report, labels) };
}
