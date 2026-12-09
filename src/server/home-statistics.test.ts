import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import { HIERARCHY_TX_OPTIONS, rebuildHierarchy } from "./hierarchy";
import { loadHomeStatistics, type HomeStatisticsDb } from "./home-statistics";
import type { Viewer } from "./permissions";
import { parseReportFilters } from "./reports/filters";
import { loadReportPage } from "./reports/service";

const viewer = (id: number, isHrAdmin = false): Viewer => ({ id, isHrAdmin });

function mockDb(overrides: {
  employeeFindFirst?: unknown;
  employeeCount?: number[];
  cycleFindUnique?: unknown;
  documentGroupBy?: unknown[][];
  perfGoals?: unknown[][];
  devGoals?: unknown[][];
}): HomeStatisticsDb {
  const countFn = vi.fn();
  for (const n of overrides.employeeCount ?? [0, 0]) countFn.mockResolvedValueOnce(n);

  const groupByFn = vi.fn();
  for (const rows of overrides.documentGroupBy ?? [[], []]) groupByFn.mockResolvedValueOnce(rows);

  const perfFn = vi.fn();
  for (const rows of overrides.perfGoals ?? [[], []]) perfFn.mockResolvedValueOnce(rows);

  const devFn = vi.fn();
  for (const rows of overrides.devGoals ?? [[], []]) devFn.mockResolvedValueOnce(rows);

  return {
    employee: {
      findFirst: vi.fn().mockResolvedValue(overrides.employeeFindFirst ?? null),
      count: countFn,
    },
    cycle: {
      findUnique: vi
        .fn()
        .mockResolvedValue("cycleFindUnique" in overrides ? overrides.cycleFindUnique : { id: 1, year: 2027 }),
    },
    gedpDocument: {
      groupBy: groupByFn,
    },
    performanceGoal: { findMany: perfFn },
    developmentGoal: { findMany: devFn },
  } as unknown as HomeStatisticsDb;
}

describe("loadHomeStatistics (unit)", () => {
  it("[HOME-15] returns null for employees without reports (not HR)", async () => {
    const db = mockDb({ employeeFindFirst: null });
    await expect(loadHomeStatistics(db, viewer(5, false), 2027)).resolves.toBeNull();
    expect(db.cycle.findUnique).not.toHaveBeenCalled();
  });

  it("returns null when the cycle does not exist", async () => {
    const db = mockDb({ employeeFindFirst: { id: 10 }, cycleFindUnique: null });
    await expect(loadHomeStatistics(db, viewer(1, true), 2099)).resolves.toBeNull();
  });

  it("[RPT-10/11] aggregates document statuses (including NONE) and goal progress for org and direct reports", async () => {
    const db = mockDb({
      employeeFindFirst: { id: 2 },
      employeeCount: [5, 2],
      documentGroupBy: [
        [
          { status: "ZATWIERDZONY", _count: { _all: 2 } },
          { status: "DO_WALIDACJI", _count: { _all: 1 } },
          { status: "SZKIC", _count: { _all: 1 } },
        ],
        [{ status: "ZATWIERDZONY", _count: { _all: 1 } }],
      ],
      perfGoals: [
        [{ progress: 0 }, { progress: 50 }, { progress: 100 }],
        [{ progress: 100 }],
      ],
      devGoals: [[{ progress: 25 }], []],
    });

    const stats = await loadHomeStatistics(db, viewer(1, false), 2027);
    expect(stats).toEqual({
      year: 2027,
      isCompanyWide: false,
      documents: {
        organisation: {
          total: 5,
          counts: { NONE: 1, SZKIC: 1, DO_WALIDACJI: 1, ZWROCONY: 0, ZMIENIONY_PRZEZ_N1: 0, ZATWIERDZONY: 2 },
        },
        directReports: {
          total: 2,
          counts: { NONE: 1, SZKIC: 0, DO_WALIDACJI: 0, ZWROCONY: 0, ZMIENIONY_PRZEZ_N1: 0, ZATWIERDZONY: 1 },
        },
      },
      goalCentre: {
        organisation: {
          total: 4,
          counts: { DO_ROZPOCZECIA: 1, W_TRAKCIE: 2, UKONCZONY: 1 },
        },
        directReports: {
          total: 1,
          counts: { DO_ROZPOCZECIA: 0, W_TRAKCIE: 0, UKONCZONY: 1 },
        },
      },
    });
  });
});

describe.skipIf(!hasTestDb)("loadHomeStatistics (database parity with RPT-01 / RPT-04)", () => {
  const db = hasTestDb ? createTestDb() : null!;
  let ids: Map<string, number>;
  let cycle: { id: number; year: number };
  const id = (amei: string): number => {
    const value = ids.get(amei);
    if (value === undefined) throw new Error(`unknown test person ${amei}`);
    return value;
  };
  const as = (amei: string, isHrAdmin = amei === "HR"): Viewer => viewer(id(amei), isHrAdmin);

  beforeEach(async () => {
    await resetTestDb(db);
    ids = await insertPeople(db, [
      { amei: "TOP", managerAmei: null },
      { amei: "M1", managerAmei: "TOP" },
      { amei: "M2", managerAmei: "TOP" },
      { amei: "A", managerAmei: "M1" },
      { amei: "B", managerAmei: "M1" },
      { amei: "INACT", managerAmei: "M1" },
      { amei: "BLUE", managerAmei: "M1" },
      { amei: "C", managerAmei: "M2" },
      { amei: "HR", managerAmei: null },
    ]);
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: true } });
    await db.employee.update({ where: { id: id("INACT") }, data: { isActive: false } });
    await db.employee.update({ where: { id: id("BLUE") }, data: { isWhiteCollar: false } });
    await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);

    cycle = await db.cycle.create({ data: { year: 2027, status: "OTWARTY" }, select: { id: true, year: true } });

    const docA = await db.gedpDocument.create({
      data: { employeeId: id("A"), cycleId: cycle.id, status: "ZATWIERDZONY" },
    });
    await db.gedpDocument.create({ data: { employeeId: id("B"), cycleId: cycle.id, status: "SZKIC" } });
    await db.gedpDocument.create({ data: { employeeId: id("M1"), cycleId: cycle.id, status: "DO_WALIDACJI" } });
    await db.gedpDocument.create({ data: { employeeId: id("C"), cycleId: cycle.id, status: "ZWROCONY" } });

    await db.performanceGoal.create({
      data: { documentId: docA.id, title: "Goal 1", weight: 100, state: "W_PLANIE", progress: 100 },
    });
    await db.developmentGoal.create({
      data: { documentId: docA.id, actionTitle: "Dev 1", state: "W_PLANIE", progress: 40 },
    });
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("[RPT-10/13] org and direct-report counts match RPT-01 exactly for managers and HR", async () => {
    for (const amei of ["TOP", "M1", "HR"] as const) {
      const v = as(amei);
      const stats = await loadHomeStatistics(db, v, cycle.year);
      expect(stats).not.toBeNull();

      const rptOrg = await loadReportPage(db, v, cycle.id, parseReportFilters({ report: "status" }));
      const rptDirect = await loadReportPage(
        db,
        v,
        cycle.id,
        parseReportFilters({ report: "status", managerId: String(v.id) }),
      );
      if (rptOrg.report.kind !== "status" || rptDirect.report.kind !== "status") {
        throw new Error("expected status reports");
      }

      expect(stats!.documents.organisation.counts).toEqual(rptOrg.report.counts);
      expect(stats!.documents.organisation.total).toEqual(rptOrg.report.total);
      expect(stats!.documents.directReports.counts).toEqual(rptDirect.report.counts);
      expect(stats!.documents.directReports.total).toEqual(rptDirect.report.total);
    }
  });

  it("[RPT-10/13] org and direct-report goal progress matches RPT-04 exactly for managers and HR", async () => {
    for (const amei of ["TOP", "M1", "HR"] as const) {
      const v = as(amei);
      const stats = await loadHomeStatistics(db, v, cycle.year);
      expect(stats).not.toBeNull();

      const rptOrg = await loadReportPage(db, v, cycle.id, parseReportFilters({ report: "progress" }));
      const rptDirect = await loadReportPage(
        db,
        v,
        cycle.id,
        parseReportFilters({ report: "progress", managerId: String(v.id) }),
      );
      if (rptOrg.report.kind !== "progress" || rptDirect.report.kind !== "progress") {
        throw new Error("expected progress reports");
      }

      expect(stats!.goalCentre.organisation.counts).toEqual(rptOrg.report.total.progress);
      expect(stats!.goalCentre.organisation.total).toEqual(rptOrg.report.total.goals);
      expect(stats!.goalCentre.directReports.counts).toEqual(rptDirect.report.total.progress);
      expect(stats!.goalCentre.directReports.total).toEqual(rptDirect.report.total.goals);
    }
    // Sanity check that the fixture exercises goals: TOP sees both of A's goals in plan.
    const top = await loadHomeStatistics(db, as("TOP"), cycle.year);
    expect(top!.goalCentre.organisation.total).toBe(2);
  });

  it("[HOME-15] individual contributors without reports receive null", async () => {
    await expect(loadHomeStatistics(db, as("A"), cycle.year)).resolves.toBeNull();
  });
});
