import "server-only";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { DocumentStatusValue } from "@/domain/document-status";
import { GOAL_PROGRESS_VALUES, progressFromPercent, type GoalProgress } from "@/domain/performance-goal";
import { isAccessError, type Viewer } from "@/server/permissions";
import { STATUS_BUCKETS, type StatusBucket } from "@/server/reports/filters";
import { reportScopeWhere } from "@/server/reports/population";
import { resolveReportViewer } from "@/server/reports/service";

// Home page "Statystyki" data (HOME-15, RPT-10, RPT-11, RPT-13).
// Reuses resolveReportViewer and reportScopeWhere from the reports module so the counts match
// RPT-01 (document status) and RPT-04 (Goal Centre progress) exactly, and employees without
// reports never receive any statistics payload.

export type HomeStatisticsDb = Pick<
  PrismaClient,
  "employee" | "cycle" | "gedpDocument" | "performanceGoal" | "developmentGoal"
>;

export interface StatusCountsSummary {
  counts: Record<StatusBucket, number>;
  total: number;
}

export interface GoalProgressCountsSummary {
  counts: Record<GoalProgress, number>;
  total: number;
}

export interface HomeStatisticsData {
  year: number;
  /** True when "Moja organizacja" covers all active White Collar employees (live HR); false = subtree. */
  isCompanyWide: boolean;
  documents: {
    organisation: StatusCountsSummary;
    directReports: StatusCountsSummary;
  };
  goalCentre: {
    organisation: GoalProgressCountsSummary;
    directReports: GoalProgressCountsSummary;
  };
}

const zeroCounts = <K extends string>(keys: readonly K[]): Record<K, number> =>
  Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

async function loadStatusSummary(
  db: Pick<PrismaClient, "employee" | "gedpDocument">,
  where: Prisma.EmployeeWhereInput,
  cycleId: number,
): Promise<StatusCountsSummary> {
  const [total, grouped] = await Promise.all([
    db.employee.count({ where }),
    db.gedpDocument.groupBy({
      by: ["status"],
      where: { cycleId, employee: where },
      _count: { _all: true },
    }),
  ]);
  const counts = zeroCounts(STATUS_BUCKETS);
  let withDocument = 0;
  for (const row of grouped) {
    const status = row.status as DocumentStatusValue;
    const count = row._count._all;
    counts[status] = count;
    withDocument += count;
  }
  counts.NONE = Math.max(0, total - withDocument);
  return { counts, total };
}

async function loadGoalProgressSummary(
  db: Pick<PrismaClient, "performanceGoal" | "developmentGoal">,
  where: Prisma.EmployeeWhereInput,
  cycleId: number,
): Promise<GoalProgressCountsSummary> {
  const goalWhere = { state: "W_PLANIE" as const, document: { cycleId, employee: where } };
  const select = { progress: true } as const;
  const [performance, development] = await Promise.all([
    db.performanceGoal.findMany({ where: goalWhere, select }),
    db.developmentGoal.findMany({ where: goalWhere, select }),
  ]);
  const counts = zeroCounts(GOAL_PROGRESS_VALUES);
  for (const goal of [...performance, ...development]) {
    counts[progressFromPercent(goal.progress)] += 1;
  }
  return { counts, total: performance.length + development.length };
}

/**
 * Loads org-wide (or subtree) and direct-report statistics for the home page.
 * Returns null when the viewer is neither a live HR admin nor a manager with reports,
 * or when the requested cycle year does not exist.
 */
export async function loadHomeStatistics(
  db: HomeStatisticsDb,
  viewer: Viewer,
  year: number,
): Promise<HomeStatisticsData | null> {
  let resolved: Viewer;
  try {
    resolved = await resolveReportViewer(db, viewer);
  } catch (error: unknown) {
    if (isAccessError(error)) return null;
    throw error;
  }

  const cycle = await db.cycle.findUnique({ where: { year }, select: { id: true, year: true } });
  if (!cycle) return null;

  const orgWhere = reportScopeWhere(resolved);
  const directWhere: Prisma.EmployeeWhereInput = { AND: [orgWhere, { managerId: resolved.id }] };

  const [orgDocuments, directDocuments, orgGoals, directGoals] = await Promise.all([
    loadStatusSummary(db, orgWhere, cycle.id),
    loadStatusSummary(db, directWhere, cycle.id),
    loadGoalProgressSummary(db, orgWhere, cycle.id),
    loadGoalProgressSummary(db, directWhere, cycle.id),
  ]);

  return {
    year: cycle.year,
    isCompanyWide: resolved.isHrAdmin,
    documents: {
      organisation: orgDocuments,
      directReports: directDocuments,
    },
    goalCentre: {
      organisation: orgGoals,
      directReports: directGoals,
    },
  };
}
