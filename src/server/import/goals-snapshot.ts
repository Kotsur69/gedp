import "server-only";
import { DEMO_AMEI_PREFIX, isDemoMode } from "@/server/demo-config";
import type { GoalsSnapshot, SnapshotDocument, StoredGoalState } from "./goals-model";
import type { ImportDb } from "./pipeline";

// Read side of the goals import (HR-11): loads only what the file and the scope name - those people,
// those cycles, their documents with goals and acknowledgements - into a GoalsSnapshot. Everything is
// ordered by id, so the same database state always gives the same plan and the same fingerprint.
// Large IN lists are chunked to stay far below Postgres' bind-parameter limit.

const IN_CHUNK_SIZE = 5000;

async function chunked<T, R>(items: readonly T[], load: (chunk: T[]) => Promise<R[]>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += IN_CHUNK_SIZE) {
    results.push(...(await load(items.slice(start, start + IN_CHUNK_SIZE))));
  }
  return results;
}

/** Calendar-day columns (@db.Date) are stored as UTC midnight, so the UTC day is the day. */
const isoDate = (value: Date | null): string | null => (value ? value.toISOString().slice(0, 10) : null);

const catalogSelect = { select: { id: true, namePl: true, nameEn: true, isActive: true }, orderBy: { id: "asc" } } as const;

async function loadDocuments(db: ImportDb, employeeIds: number[], cycleIds: number[]): Promise<SnapshotDocument[]> {
  if (employeeIds.length === 0 || cycleIds.length === 0) return [];
  const rows = await chunked(employeeIds, (chunk) =>
    db.gedpDocument.findMany({
      where: { cycleId: { in: cycleIds }, employeeId: { in: chunk } },
      orderBy: { id: "asc" },
      select: {
        id: true,
        employeeId: true,
        cycleId: true,
        status: true,
        performanceGoals: {
          orderBy: { id: "asc" },
          select: {
            id: true, title: true, description: true, measures: true, startDate: true, dueDate: true, targetTypeId: true,
            targetValue: true, weight: true, progress: true, state: true,
          },
        },
        developmentGoals: {
          orderBy: { id: "asc" },
          select: {
            id: true, competencyId: true, competencyCustom: true, developmentAreaId: true, actionTitle: true, actionDescription: true,
            startDate: true, endDate: true, progress: true, state: true,
          },
        },
        groupGoalAcks: { orderBy: { templateId: "asc" }, select: { templateId: true, hsCommitment: true } },
      },
    }),
  );
  return rows.map((doc) => ({
    id: doc.id,
    employeeId: doc.employeeId,
    cycleId: doc.cycleId,
    status: doc.status,
    performanceGoals: doc.performanceGoals.map(({ targetValue, startDate, dueDate, state, ...goal }) => ({
      ...goal,
      target: targetValue,
      startDate: isoDate(startDate),
      dueDate: isoDate(dueDate),
      state: state as StoredGoalState,
    })),
    developmentGoals: doc.developmentGoals.map(({ startDate, endDate, state, ...goal }) => ({
      ...goal,
      startDate: isoDate(startDate),
      endDate: isoDate(endDate),
      state: state as StoredGoalState,
    })),
    acks: doc.groupGoalAcks,
  }));
}

/** `ameis`: every AMEI the file or the scope names; `years`: every well-formed year in the file. */
export async function loadGoalsSnapshot(
  db: ImportDb,
  ameis: readonly string[],
  years: readonly number[],
): Promise<GoalsSnapshot> {
  const people = await chunked([...new Set(ameis)], (chunk) =>
    db.employee.findMany({
      where: isDemoMode()
        ? { AND: [{ amei: { in: chunk } }, { NOT: { amei: { startsWith: DEMO_AMEI_PREFIX } } }] }
        : { amei: { in: chunk } },
      orderBy: { id: "asc" },
      select: { id: true, amei: true, firstName: true, lastName: true, department: true },
    }),
  );
  const cycles = years.length === 0 ? [] : await db.cycle.findMany({
    where: { year: { in: [...new Set(years)] } },
    orderBy: { year: "asc" },
    select: {
      id: true,
      year: true,
      status: true,
      maxPerformanceGoals: true,
      maxDevelopmentGoals: true,
      minGoalWeight: true,
      targetTypes: {
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
        select: { id: true, code: true, namePl: true, nameEn: true, isNumeric: true, isActive: true },
      },
      competencies: catalogSelect,
      developmentAreas: catalogSelect,
      groupGoalTemplates: { orderBy: { sortOrder: "asc" }, select: { id: true, type: true } },
    },
  });
  const employees = people.map(({ firstName, lastName, ...person }) => ({ ...person, name: `${firstName} ${lastName}`.trim() }));
  const documents = await loadDocuments(db, employees.map((e) => e.id), cycles.map((c) => c.id));
  return { employees, cycles, documents };
}
