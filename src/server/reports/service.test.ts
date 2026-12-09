import ExcelJS from "exceljs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../../tests/setup/db-client";
import { HIERARCHY_TX_OPTIONS, rebuildHierarchy } from "../hierarchy";
import { ForbiddenError, scopedEmployeesWhere, type Viewer } from "../permissions";
import { DAY_MS, reportPeople, type Report } from "./builders";
import { parseReportFilters, REPORT_KINDS, type ReportFilters } from "./filters";
import { reportPeopleWhere, reportScopeWhere } from "./population";
import { AUDIT_ENTITY, buildReportFile, loadReportPage, reportFileName, resolveReportViewer } from "./service";
import type { ReportFileLabels } from "./tables";

const viewer = (id: number, isHrAdmin = false): Viewer => ({ id, isHrAdmin });

describe("[RPT-13] report scope (query shape)", () => {
  it("always ANDs the permission scope in first, for HR and for managers", () => {
    for (const v of [viewer(7), viewer(7, true)]) {
      const where = reportScopeWhere(v);
      expect((where.AND as unknown[])[0]).toEqual((scopedEmployeesWhere(v).AND as unknown[])[0]);
    }
  });

  it("a manager's scope is the subtree only: never the viewer, never WF-09-only people", () => {
    const where = JSON.stringify(reportScopeWhere(viewer(7)));
    expect(where).toContain('"id":{"not":7}');
    expect(where).toContain('"ancestors":{"some":{"ancestorId":7,"depth":{"gte":1}}}');
    // The permission scope itself mentions the override; the subtree term must not add it again.
    const subtreeTerm = JSON.stringify((reportScopeWhere(viewer(7)).AND as unknown[])[1]);
    expect(subtreeTerm).not.toContain("validatorOverrideId");
  });

  it("the screen filters are ANDed after the scope, so they can only narrow it", () => {
    const filters = parseReportFilters({ department: "IT", location: "Kraków", managerId: "3" });
    const where = reportPeopleWhere(viewer(7), filters);
    expect(where.AND).toEqual([reportScopeWhere(viewer(7)), { department: "IT" }, { location: "Kraków" }, { managerId: 3 }]);
  });
});

describe("reportFileName", () => {
  it("is ASCII with the report, year and UTC time", () => {
    expect(reportFileName("overdue", 2027, "csv", new Date("2027-01-31T09:05:00Z"))).toBe(
      "gedp-raport-overdue-2027-20270131-0905.csv",
    );
  });
});

const LABELS: ReportFileLabels = {
  sheetName: { status: "Status", completeness: "Kompletność", overdue: "Zaległe", progress: "Postęp" },
  column: {
    name: "Imię i nazwisko",
    amei: "AMEI",
    department: "Dział",
    location: "Lokalizacja",
    manager: "Przełożony",
    status: "Status",
    weightSum: "Suma wag",
    validator: "Walidator",
    validatorAmei: "AMEI walidatora",
    inValidationSince: "Do walidacji od",
    daysWaiting: "Dni",
    people: "Osoby",
    goals: "Cele",
    completedShare: "% ukończonych",
  },
  status: {
    NONE: "Brak",
    SZKIC: "Szkic",
    DO_WALIDACJI: "Do walidacji",
    ZWROCONY: "Zwrócony",
    ZMIENIONY_PRZEZ_N1: "Zmieniony przez N+1",
    ZATWIERDZONY: "Zatwierdzony",
  },
  issue: {
    groupGoalsNotAcknowledged: "Cele Grupy",
    noSafetyCommitment: "BHP",
    weightSumNot100: "Wagi",
    noDevelopmentGoal: "Rozwój",
  },
  progress: { DO_ROZPOCZECIA: "Do rozpoczęcia", W_TRAKCIE: "W trakcie", UKONCZONY: "Ukończone" },
  yes: "TAK",
  no: "NIE",
  noDepartment: "Bez działu",
  noValidator: "Brak walidatora",
  total: "Razem",
};

describe.skipIf(!hasTestDb)("reports - database", () => {
  // skipIf still runs this body to collect tests, so only connect when a test DB exists.
  const db = hasTestDb ? createTestDb() : null!;
  const NOW = new Date("2027-03-01T12:00:00Z");
  let ids: Map<string, number>;
  let cycle: { id: number; year: number };
  const id = (amei: string): number => {
    const value = ids.get(amei);
    if (value === undefined) throw new Error(`unknown test person ${amei}`);
    return value;
  };
  const as = (amei: string, isHrAdmin = amei === "HR"): Viewer => viewer(id(amei), isHrAdmin);
  const filters = (raw: Record<string, string> = {}): ReportFilters => parseReportFilters(raw);
  const load = async (amei: string, raw: Record<string, string> = {}): Promise<Report> =>
    (await loadReportPage(db, as(amei), cycle.id, filters(raw), NOW)).report;
  const ameis = (report: Report): string[] => reportPeople(report).map((p) => p.amei).toSorted();

  // TOP -> M1 -> {A, B, INACT, BLUE}; TOP -> M2 -> C; OUT -> D; X has no manager and M1 as WF-09
  // override; HR is admin. INACT is inactive, BLUE is not White Collar.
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
      { amei: "OUT", managerAmei: null },
      { amei: "D", managerAmei: "OUT" },
      { amei: "X", managerAmei: null },
      { amei: "HR", managerAmei: null },
    ]);
    const set = (amei: string, data: Record<string, unknown>) => db.employee.update({ where: { id: id(amei) }, data });
    await set("HR", { isHrAdmin: true, department: "HR", location: "Kraków" });
    await set("X", { validatorOverrideId: id("M1"), department: "IT", location: "Kraków" });
    await set("INACT", { isActive: false, department: "IT", location: "Kraków" });
    await set("BLUE", { isWhiteCollar: false, department: "IT", location: "Kraków" });
    await set("A", { department: "IT", location: "Kraków" });
    await set("B", { department: "IT", location: "Warszawa" });
    await set("C", { department: "IT", location: "Kraków" });
    await set("D", { department: "IT", location: "Kraków" });
    await set("M1", { department: "Ops", location: "Kraków" });
    await set("M2", { department: "Ops", location: "Gdańsk" });
    await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);

    cycle = await db.cycle.create({ data: { year: 2027, status: "OTWARTY" }, select: { id: true, year: true } });
    await db.groupGoalTemplate.createMany({
      data: [
        { cycleId: cycle.id, type: "PRZYWODZTWO", contentPl: "p", contentEn: "p", sortOrder: 1 },
        { cycleId: cycle.id, type: "WARTOSCI", contentPl: "w", contentEn: "w", sortOrder: 2 },
        { cycleId: cycle.id, type: "BHP", contentPl: "b", contentEn: "b", sortOrder: 3 },
      ],
    });

    const sentDaysAgo: Readonly<Record<string, number>> = { A: 10, C: 20, D: 30, X: 30, INACT: 40, BLUE: 40 };
    for (const [amei, days] of Object.entries(sentDaysAgo)) {
      const doc = await db.gedpDocument.create({ data: { employeeId: id(amei), cycleId: cycle.id, status: "DO_WALIDACJI" } });
      await db.documentStatusHistory.create({
        data: {
          documentId: doc.id,
          fromStatus: "SZKIC",
          toStatus: "DO_WALIDACJI",
          authorId: id(amei),
          createdAt: new Date(NOW.getTime() - days * DAY_MS),
        },
      });
      await db.performanceGoal.create({ data: { documentId: doc.id, title: "Cel", weight: 100, state: "W_PLANIE", progress: 100 } });
    }
    await db.gedpDocument.create({ data: { employeeId: id("B"), cycleId: cycle.id, status: "SZKIC" } });
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("[RPT-13] a manager's reports and filter options never include anyone outside the subtree", async () => {
    const outside = ["TOP", "M1", "M2", "C", "OUT", "D", "X", "HR", "INACT", "BLUE"];
    for (const report of REPORT_KINDS) {
      const page = await loadReportPage(db, as("M1"), cycle.id, filters({ report, days: "1" }), NOW);
      const listed = ameis(page.report);
      expect(listed.every((amei) => ["A", "B"].includes(amei)), `${report}: ${listed.join()}`).toBe(true);
      for (const amei of outside) expect(listed).not.toContain(amei);
      expect(page.isCompanyWide).toBe(false);
      expect(page.options.managers.map((m) => m.amei)).toEqual(["M1"]);
      expect(page.options.departments).toEqual(["IT"]);
      expect(page.options.locations).toEqual(["Kraków", "Warszawa"]);
    }
    expect(ameis(await load("M1"))).toEqual(["A", "B"]);
    const progress = await load("M1", { report: "progress" });
    expect(progress.kind === "progress" && progress.total.people).toBe(2);
  });

  it("[RPT-13] a manager or validator outside the subtree is never named, even while the closure lags", async () => {
    // Moved out of M1's team without rebuilding employee_hierarchy: the closure still lists A and B
    // under M1, but their new manager / override validator sit outside M1's subtree.
    await db.employee.update({ where: { id: id("A") }, data: { managerId: id("OUT") } });
    await db.employee.update({ where: { id: id("B") }, data: { managerId: null, validatorOverrideId: id("HR") } });
    const report = await load("M1");
    if (report.kind !== "status") throw new Error("expected the status report");
    expect(report.rows.map((p) => [p.amei, p.manager, p.validatorOverride])).toEqual([
      ["A", null, null],
      ["B", null, null],
    ]);
    // HR may see everyone, so HR still gets the names.
    const hr = await load("HR", { department: "IT", location: "Kraków" });
    if (hr.kind !== "status") throw new Error("expected the status report");
    expect(hr.rows.find((p) => p.amei === "A")?.manager?.amei).toBe("OUT");
  });

  it("[RPT-13] N+2 sees the whole subtree below them, not themselves", async () => {
    expect(ameis(await load("TOP"))).toEqual(["A", "B", "C", "M1", "M2"]);
    const page = await loadReportPage(db, as("TOP"), cycle.id, filters(), NOW);
    expect(page.options.managers.map((m) => m.amei).toSorted()).toEqual(["M1", "M2", "TOP"]);
  });

  it("HR sees every active White Collar employee", async () => {
    const page = await loadReportPage(db, as("HR"), cycle.id, filters(), NOW);
    expect(page.isCompanyWide).toBe(true);
    expect(ameis(page.report)).toEqual(["A", "B", "C", "D", "HR", "M1", "M2", "OUT", "TOP", "X"]);
  });

  it("filters combine (AND) and a manager filter outside the subtree matches nobody", async () => {
    expect(ameis(await load("HR", { department: "IT" }))).toEqual(["A", "B", "C", "D", "X"]);
    expect(ameis(await load("HR", { department: "IT", location: "Kraków" }))).toEqual(["A", "C", "D", "X"]);
    expect(ameis(await load("HR", { department: "IT", location: "Kraków", managerId: String(id("M1")) }))).toEqual(["A"]);
    expect(ameis(await load("HR", { department: "IT", location: "Kraków", status: "SZKIC" }))).toEqual([]);
    expect(ameis(await load("HR", { location: "Warszawa", status: "SZKIC" }))).toEqual(["B"]);
    expect(ameis(await load("HR", { department: "Ops", report: "completeness" }))).toEqual(["M1", "M2"]);
    // M2 manages C, who is outside M1's subtree: the filter narrows M1's scope, it never widens it.
    expect(ameis(await load("M1", { managerId: String(id("M2")) }))).toEqual([]);
  });

  it("[RPT-03] overdue validations per validator, from the status history, N configurable", async () => {
    const report = await load("HR", { report: "overdue", days: "15" });
    if (report.kind !== "overdue") throw new Error("expected the overdue report");
    const summary = report.groups.map((g) => [
      g.validator?.amei,
      g.isOverride,
      g.items.map((i) => [i.person.amei, i.daysWaiting]),
    ]);
    expect(summary).toEqual([
      ["M1", true, [["X", 30]]],
      ["M2", false, [["C", 20]]],
      ["OUT", false, [["D", 30]]],
    ]);
    expect(ameis(await load("HR", { report: "overdue", days: "25" }))).toEqual(["D", "X"]);
  });

  it("[RPT-02] completeness lists people without a document and with unacknowledged goals", async () => {
    const report = await load("M1", { report: "completeness" });
    if (report.kind !== "completeness") throw new Error("expected the completeness report");
    expect(report.rows.map((r) => [r.person.amei, r.issues, r.weightSum])).toEqual([
      ["A", ["groupGoalsNotAcknowledged", "noSafetyCommitment", "noDevelopmentGoal"], 100],
      ["B", ["groupGoalsNotAcknowledged", "noSafetyCommitment", "weightSumNot100", "noDevelopmentGoal"], 0],
    ]);
  });

  it("[RPT-04] goal progress per department counts goals in the plan of the scope only", async () => {
    const report = await load("HR", { report: "progress" });
    if (report.kind !== "progress") throw new Error("expected the progress report");
    // A, C, D and X have one completed goal each; INACT and BLUE are outside every report.
    expect(report.rows.map((r) => [r.department, r.people, r.goals, r.progress.UKONCZONY])).toEqual([
      ["HR", 1, 0, 0],
      ["IT", 5, 4, 4],
      ["Ops", 2, 0, 0],
      [null, 2, 0, 0],
    ]);
  });

  it("people without a team, and demoted HR without one, are refused", async () => {
    await expect(resolveReportViewer(db, as("A"))).rejects.toBeInstanceOf(ForbiddenError);
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: false } });
    // The session still says HR; the live row does not.
    await expect(resolveReportViewer(db, as("HR", true))).rejects.toBeInstanceOf(ForbiddenError);
    // A manager whose session claims HR (stale or forged flag) gets the subtree, not the company.
    expect(await resolveReportViewer(db, as("M1", true))).toEqual({ id: id("M1"), isHrAdmin: false });
  });

  it("[RPT-05] every report downloads as .xlsx and CSV, holds only the subtree, and is audited", async () => {
    for (const report of REPORT_KINDS) {
      for (const format of ["xlsx", "csv"] as const) {
        const file = await buildReportFile(db, as("M1"), cycle, filters({ report, days: "1" }), format, LABELS, NOW);
        expect(file.bytes.byteLength).toBeGreaterThan(0);
        expect(file.fileName).toBe(reportFileName(report, 2027, format, NOW));
        const text = format === "csv" ? new TextDecoder().decode(file.bytes) : await xlsxText(file.bytes);
        for (const amei of ["C", "D", "X", "OUT", "HR", "INACT", "BLUE"]) {
          expect(text, `${report}.${format} leaks ${amei}`).not.toMatch(new RegExp(`(^|[;\\t])${amei}([;\\t]|$)`, "m"));
        }
      }
    }
    const audit = await db.auditLog.findMany({ where: { entity: AUDIT_ENTITY }, orderBy: { id: "asc" } });
    expect(audit).toHaveLength(REPORT_KINDS.length * 2);
    expect(audit[0]).toMatchObject({ actorId: id("M1"), action: "EXPORT", entityId: "2027" });
    expect(audit[0]?.after).toMatchObject({ scope: "subtree", exportedAmeis: ["A", "B"], rowCount: 2 });
  });

  it("[RPT-05] the CSV has a BOM, ';' separators and translated headers", async () => {
    const file = await buildReportFile(db, as("HR"), cycle, filters({ status: "SZKIC" }), "csv", LABELS, NOW);
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(file.bytes);
    expect(text.startsWith("﻿")).toBe(true);
    expect(text).toContain("Imię i nazwisko;AMEI;Dział;Lokalizacja;Przełożony;Status");
    expect(text).toContain("Test B;B;IT;Warszawa;Test M1;Szkic");
    expect(file.rowCount).toBe(1);
  });
});

/** Every cell of the first sheet, one row per line, tab-separated. */
async function xlsxText(bytes: Uint8Array): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.buffer as ArrayBuffer);
  const lines: string[] = [];
  workbook.worksheets[0]?.eachRow((row) => {
    lines.push((row.values as unknown[]).slice(1).map((v) => String(v ?? "")).join("\t"));
  });
  return lines.join("\n");
}
