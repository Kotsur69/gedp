import "server-only";
import type { PrismaClient } from "@/generated/prisma/client";
import type { ExportFormat } from "@/domain/data-export";
import { writeAudit } from "@/server/audit";
import { buildFile, MIME_TYPES } from "@/server/export/workbook";
import { ForbiddenError, type Viewer } from "@/server/permissions";
import { groupCompletionRows, loadCompletionRows } from "@/server/team";
import {
  buildCompletenessReport,
  buildOverdueReport,
  buildProgressReport,
  buildStatusReport,
  reportPeople,
  type Report,
} from "./builders";
import type { ReportFilters, ReportKind } from "./filters";
import { loadFilterOptions, loadPopulation, type ReportFilterOptions, type ReportPerson } from "./population";
import { reportTable, type ReportFileLabels } from "./tables";

// Reports screen and downloads (RPT-01..05, RPT-13). Access is decided here from LIVE rows, never
// from the session snapshot: an HR flag counts only while the row is still an active HR admin, and
// anyone else must still have direct reports. A demoted HR user therefore gets their own subtree
// (or nothing), at once. Every download is audited before the file leaves the server.

export const AUDIT_ENTITY = "report_export";
export const AUDIT_ACTION = "EXPORT";

export type ReportDb = Pick<
  PrismaClient,
  | "employee"
  | "cycle"
  | "groupGoalTemplate"
  | "groupGoalAck"
  | "performanceGoal"
  | "developmentGoal"
  | "documentStatusHistory"
  | "auditLog"
>;

/**
 * The viewer the report scope is built for: HR only while the live row is an active HR admin;
 * otherwise a manager, who must have at least one direct report (N+2 and above always do).
 * Throws ForbiddenError for everyone else.
 */
export async function resolveReportViewer(db: Pick<PrismaClient, "employee">, viewer: Viewer): Promise<Viewer> {
  const demo = viewer.demoSandboxIds ? { demoSandboxIds: viewer.demoSandboxIds } : {};
  if (viewer.isHrAdmin) {
    const liveHr = await db.employee.findFirst({
      where: { id: viewer.id, isActive: true, isHrAdmin: true },
      select: { id: true },
    });
    if (liveHr) return { id: viewer.id, isHrAdmin: true, ...demo };
  }
  const report = await db.employee.findFirst({ where: { managerId: viewer.id }, select: { id: true } });
  if (!report) throw new ForbiddenError("view", "reports: HR or managers only");
  return { id: viewer.id, isHrAdmin: false, ...demo };
}

const documentIdsOf = (people: readonly ReportPerson[]): number[] =>
  people.flatMap((person) => (person.document ? [person.document.id] : []));

/** Latest move to DO_WALIDACJI per document (RPT-03 "since"). */
async function loadValidationSince(db: ReportDb, people: readonly ReportPerson[]): Promise<Map<number, Date>> {
  const waiting = people.flatMap((person) => (person.document?.status === "DO_WALIDACJI" ? [person.document.id] : []));
  if (waiting.length === 0) return new Map();
  const rows = await db.documentStatusHistory.groupBy({
    by: ["documentId"],
    where: { documentId: { in: waiting }, toStatus: "DO_WALIDACJI" },
    _max: { createdAt: true },
  });
  return new Map(rows.flatMap((row) => (row._max.createdAt ? [[row.documentId, row._max.createdAt] as const] : [])));
}

async function loadGoalsInPlan(db: ReportDb, documentIds: readonly number[]) {
  if (documentIds.length === 0) return [];
  const where = { documentId: { in: [...documentIds] }, state: "W_PLANIE" as const };
  const select = { documentId: true, progress: true } as const;
  const [performance, development] = await Promise.all([
    db.performanceGoal.findMany({ where, select }),
    db.developmentGoal.findMany({ where, select }),
  ]);
  return [...performance, ...development];
}

/** One report for an already resolved viewer (resolveReportViewer). */
export async function loadReport(
  db: ReportDb,
  viewer: Viewer,
  cycleId: number,
  filters: ReportFilters,
  now: Date,
): Promise<Report> {
  const people = await loadPopulation(db, viewer, cycleId, filters);
  switch (filters.report) {
    case "status":
      return buildStatusReport(people, filters.status);
    case "completeness": {
      const rows = await loadCompletionRows(db, cycleId, documentIdsOf(people));
      return buildCompletenessReport(people, groupCompletionRows(rows), filters.issue);
    }
    case "overdue":
      return buildOverdueReport(people, await loadValidationSince(db, people), filters.days, now);
    case "progress":
      return buildProgressReport(people, await loadGoalsInPlan(db, documentIdsOf(people)));
  }
}

export interface ReportPage {
  /** True when the report covers the whole company (live HR); false = the viewer's subtree. */
  isCompanyWide: boolean;
  report: Report;
  options: ReportFilterOptions;
}

/** Everything the reports screen renders. Throws ForbiddenError for people without access. */
export async function loadReportPage(
  db: ReportDb,
  viewer: Viewer,
  cycleId: number,
  filters: ReportFilters,
  now: Date = new Date(),
): Promise<ReportPage> {
  const resolved = await resolveReportViewer(db, viewer);
  const [report, options] = await Promise.all([
    loadReport(db, resolved, cycleId, filters, now),
    loadFilterOptions(db, resolved),
  ]);
  return { isCompanyWide: resolved.isHrAdmin, report, options };
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** ASCII only, so every browser and OS keeps the name: gedp-raport-status-2027-20270131-0905.xlsx */
export function reportFileName(kind: ReportKind, year: number, format: ExportFormat, now: Date): string {
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
  return `gedp-raport-${kind}-${year}-${stamp}.${format}`;
}

export interface ReportFile {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  /** Data rows in the file (without the header). */
  rowCount: number;
}

/** RPT-05: the report as .xlsx or CSV, recorded in the audit log before it is returned. */
export async function buildReportFile(
  db: ReportDb,
  viewer: Viewer,
  cycle: { id: number; year: number },
  filters: ReportFilters,
  format: ExportFormat,
  labels: ReportFileLabels,
  now: Date = new Date(),
): Promise<ReportFile> {
  const resolved = await resolveReportViewer(db, viewer);
  const report = await loadReport(db, resolved, cycle.id, filters, now);
  const table = reportTable(report, labels);
  const bytes = await buildFile(format, [table]);
  const fileName = reportFileName(filters.report, cycle.year, format, now);

  await writeAudit(db, {
    actorId: viewer.id,
    entity: AUDIT_ENTITY,
    entityId: cycle.year,
    action: AUDIT_ACTION,
    after: {
      fileName,
      format,
      year: cycle.year,
      filters,
      scope: resolved.isHrAdmin ? "company" : "subtree",
      rowCount: table.rows.length,
      // The people actually named in the file; RPT-04 is aggregated per department and names nobody.
      exportedAmeis: reportPeople(report).map((person) => person.amei),
    },
  });
  return { fileName, mimeType: MIME_TYPES[format], bytes, rowCount: table.rows.length };
}
