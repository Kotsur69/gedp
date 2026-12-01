import "server-only";
import { z } from "zod";
import { DOCUMENT_STATUSES } from "@/domain/document-status";

// Report filters (RPT-01..04). They arrive as URL search params - untrusted - and are parsed here,
// on the server, for the page AND again for every download, so a hand-edited URL or action payload
// can only ever narrow a report: the viewer's scope is applied separately (population.ts) and
// always ANDed in. An invalid value falls back to "no filter", never to an error page.

export const REPORT_KINDS = ["status", "completeness", "overdue", "progress"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

/** RPT-01 buckets: "NONE" = the person has not opened the cycle's document yet. */
export const STATUS_BUCKETS = ["NONE", ...DOCUMENT_STATUSES] as const;
export type StatusBucket = (typeof STATUS_BUCKETS)[number];

/** RPT-02 checks, in slide 5 order (messages: reports.completenessChecks.*). */
export const COMPLETENESS_ISSUES = [
  "groupGoalsNotAcknowledged",
  "noSafetyCommitment",
  "weightSumNot100",
  "noDevelopmentGoal",
] as const;
export type CompletenessIssue = (typeof COMPLETENESS_ISSUES)[number];

/** RPT-03: "Do walidacji" for longer than N days; N is chosen on the screen. */
export const DEFAULT_OVERDUE_DAYS = 7;
export const MIN_OVERDUE_DAYS = 1;
export const MAX_OVERDUE_DAYS = 365;

export const MAX_FILTER_TEXT_LENGTH = 200;
// employee.id is Postgres int4.
const MAX_DB_ID = 2_147_483_647;
const ID_PATTERN = /^[1-9]\d{0,9}$/;
const DAYS_PATTERN = /^[1-9]\d{0,2}$/;

const firstValue = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);

const optionalText = z
  .preprocess(
    firstValue,
    z
      .string()
      .trim()
      .max(MAX_FILTER_TEXT_LENGTH)
      .refine((value) => !value.includes("\u0000"))
      .nullish(),
  )
  .transform((value) => (value ? value : null))
  .catch(null);

const managerIdSchema = z
  .preprocess(firstValue, z.string().regex(ID_PATTERN).transform(Number).pipe(z.number().max(MAX_DB_ID)).nullish())
  .transform((value) => value ?? null)
  .catch(null);

const daysSchema = z
  .preprocess(
    firstValue,
    z.string().regex(DAYS_PATTERN).transform(Number).pipe(z.number().min(MIN_OVERDUE_DAYS).max(MAX_OVERDUE_DAYS)),
  )
  .catch(DEFAULT_OVERDUE_DAYS);

const reportFiltersSchema = z.object({
  report: z.preprocess(firstValue, z.enum(REPORT_KINDS)).catch("status"),
  department: optionalText,
  location: optionalText,
  managerId: managerIdSchema,
  status: z.preprocess(firstValue, z.enum(STATUS_BUCKETS).nullish()).transform((v) => v ?? null).catch(null),
  issue: z.preprocess(firstValue, z.enum(COMPLETENESS_ISSUES).nullish()).transform((v) => v ?? null).catch(null),
  days: daysSchema,
});

export interface ReportFilters {
  report: ReportKind;
  /** People filters (RPT-01: dział, przełożony, lokalizacja), shared by every report. */
  department: string | null;
  location: string | null;
  /** Direct manager (N+1) of the listed people. */
  managerId: number | null;
  /** RPT-01 only: one status bucket. */
  status: StatusBucket | null;
  /** RPT-02 only: one completeness check. */
  issue: CompletenessIssue | null;
  /** RPT-03 only: the N in "longer than N days". */
  days: number;
}

/** Search params (or a download payload) -> filters. Never throws. */
export function parseReportFilters(raw: unknown): ReportFilters {
  const source = raw !== null && typeof raw === "object" ? raw : {};
  return reportFiltersSchema.parse(source);
}

export type ReportLinkOverrides = Partial<Pick<ReportFilters, "report" | "status" | "issue">>;

/**
 * Query string for a report link. People filters are kept across reports; the report-specific ones
 * (status, issue, days) only within their own report, so switching reports never applies a hidden
 * filter. Default values are left out to keep URLs short.
 */
export function reportQuery(filters: ReportFilters, overrides: ReportLinkOverrides = {}): string {
  const report = overrides.report ?? filters.report;
  const sameReport = report === filters.report;
  const status = "status" in overrides ? overrides.status : sameReport ? filters.status : null;
  const issue = "issue" in overrides ? overrides.issue : sameReport ? filters.issue : null;

  const params = new URLSearchParams({ report });
  if (filters.department) params.set("department", filters.department);
  if (filters.location) params.set("location", filters.location);
  if (filters.managerId !== null) params.set("managerId", String(filters.managerId));
  if (report === "status" && status) params.set("status", status);
  if (report === "completeness" && issue) params.set("issue", issue);
  if (report === "overdue" && sameReport && filters.days !== DEFAULT_OVERDUE_DAYS) {
    params.set("days", String(filters.days));
  }
  return params.toString();
}

/** True when any people filter narrows the report (the screen offers "clear filters" then). */
export function hasPeopleFilters(filters: ReportFilters): boolean {
  return filters.department !== null || filters.location !== null || filters.managerId !== null;
}
