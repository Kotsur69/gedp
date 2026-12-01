import "server-only";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { DocumentStatusValue } from "@/domain/document-status";
import { scopedEmployeesWhere, type Viewer } from "@/server/permissions";
import type { ReportFilters } from "./filters";

// WHO a report covers (RPT-13). Every report starts from the same people query:
//
//   HR admin (live row)  - every active White Collar employee
//   anyone else          - their SUBTREE only: people below them in employee_hierarchy (or with them
//                          as direct manager, for a closure that lags a manager change), never
//                          themselves, their peers or anyone above them
//
// The permission module's scopedEmployeesWhere is always the first AND term, so a report can never
// show more than the viewer may view anyway. Unlike the "Mój zespół" list, people the viewer only
// validates through a WF-09 override are NOT included: RPT-13 limits reports to the subtree.
// The user's filters (department, manager, location) are ANDed after the scope, so they can only
// narrow it - a manager id from outside the subtree simply matches nobody.

/** Upper bound of one report; HR is asked to narrow the filters above it. */
export const REPORT_PEOPLE_LIMIT = 20_000;

export type ReportErrorCode = "TOO_LARGE";

export class ReportError extends Error {
  constructor(
    readonly code: ReportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ReportError";
  }
}

/** Only people obliged to fill a GEDP document are counted (ACC-01: active White Collar). */
const OBLIGED: Prisma.EmployeeWhereInput = { isActive: true, isWhiteCollar: true };

/** The viewer's report scope before any filter (also the source of the filter options). */
export function reportScopeWhere(viewer: Viewer): Prisma.EmployeeWhereInput {
  if (viewer.isHrAdmin) return scopedEmployeesWhere(viewer, OBLIGED);
  return scopedEmployeesWhere(viewer, {
    AND: [
      OBLIGED,
      { id: { not: viewer.id } },
      {
        OR: [{ ancestors: { some: { ancestorId: viewer.id, depth: { gte: 1 } } } }, { managerId: viewer.id }],
      },
    ],
  });
}

/** Scope AND the people filters of the screen. */
export function reportPeopleWhere(viewer: Viewer, filters: ReportFilters): Prisma.EmployeeWhereInput {
  const narrowing: Prisma.EmployeeWhereInput[] = [];
  if (filters.department !== null) narrowing.push({ department: filters.department });
  if (filters.location !== null) narrowing.push({ location: filters.location });
  if (filters.managerId !== null) narrowing.push({ managerId: filters.managerId });
  return { AND: [reportScopeWhere(viewer), ...narrowing] };
}

const personRefSelect = { id: true, amei: true, firstName: true, lastName: true } satisfies Prisma.EmployeeSelect;

export interface PersonRef {
  id: number;
  amei: string;
  name: string;
}

export interface ReportPerson extends PersonRef {
  department: string | null;
  location: string | null;
  manager: PersonRef | null;
  /** WF-09 validator; the person RPT-03 groups by when there is no manager. */
  validatorOverride: PersonRef | null;
  /** The person's document in the cycle; null = not opened yet. */
  document: { id: number; status: DocumentStatusValue; updatedAt: Date } | null;
}

type PersonRefRow = Prisma.EmployeeGetPayload<{ select: typeof personRefSelect }>;

export const toPersonRef = (row: PersonRefRow): PersonRef => ({
  id: row.id,
  amei: row.amei,
  name: `${row.firstName} ${row.lastName}`,
});

export type PopulationDb = Pick<PrismaClient, "employee">;

/** A manager / validator reference plus whether it sits below the viewer (closure rows, depth >= 1). */
const scopedRefSelect = (viewer: Viewer) =>
  ({
    ...personRefSelect,
    ancestors: { where: { ancestorId: viewer.id, depth: { gte: 1 } }, select: { depth: true }, take: 1 },
  }) satisfies Prisma.EmployeeSelect;

type ScopedRefRow = PersonRefRow & { ancestors: readonly { depth: number }[] };

/**
 * A manager or WF-09 validator is named only when the viewer may see them: HR always, a manager when
 * it is themselves or someone in their subtree. Someone outside (possible while the closure lags a
 * manager change, or for an override validator set anywhere) is left out, never named.
 */
export function visibleRef(viewer: Viewer, row: ScopedRefRow | null): PersonRef | null {
  if (!row) return null;
  const isVisible = viewer.isHrAdmin || row.id === viewer.id || row.ancestors.length > 0;
  return isVisible ? toPersonRef(row) : null;
}

/** The people of one report, sorted by surname, first name and id (the database order). */
export async function loadPopulation(
  db: PopulationDb,
  viewer: Viewer,
  cycleId: number,
  filters: ReportFilters,
): Promise<ReportPerson[]> {
  const refSelect = scopedRefSelect(viewer);
  const rows = await db.employee.findMany({
    where: reportPeopleWhere(viewer, filters),
    select: {
      ...personRefSelect,
      department: true,
      location: true,
      manager: { select: refSelect },
      validatorOverride: { select: refSelect },
      documents: { where: { cycleId }, select: { id: true, status: true, updatedAt: true }, take: 1 },
    },
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { id: "asc" }],
    take: REPORT_PEOPLE_LIMIT + 1,
  });
  if (rows.length > REPORT_PEOPLE_LIMIT) throw new ReportError("TOO_LARGE", "Too many people in the report");

  return rows.map((row) => ({
    ...toPersonRef(row),
    department: row.department,
    location: row.location,
    manager: visibleRef(viewer, row.manager),
    validatorOverride: visibleRef(viewer, row.validatorOverride),
    document: row.documents[0] ?? null,
  }));
}

export interface ReportFilterOptions {
  departments: string[];
  locations: string[];
  /** Direct managers of people in the scope: the viewer and managers inside the subtree (HR: all). */
  managers: PersonRef[];
}

const byPolishName = (a: string, b: string): number => a.localeCompare(b, "pl");

/** Filter choices, taken from the viewer's scope only, so no option names anyone outside it. */
export async function loadFilterOptions(db: PopulationDb, viewer: Viewer): Promise<ReportFilterOptions> {
  const scope = reportScopeWhere(viewer);
  const [departments, locations, managers] = await Promise.all([
    db.employee.findMany({ where: scope, distinct: ["department"], select: { department: true } }),
    db.employee.findMany({ where: scope, distinct: ["location"], select: { location: true } }),
    db.employee.findMany({
      where: scopedEmployeesWhere(viewer, { directReports: { some: scope } }),
      select: personRefSelect,
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { id: "asc" }],
    }),
  ]);
  return {
    departments: departments.flatMap((row) => (row.department ? [row.department] : [])).toSorted(byPolishName),
    locations: locations.flatMap((row) => (row.location ? [row.location] : [])).toSorted(byPolishName),
    managers: managers.map(toPersonRef),
  };
}
