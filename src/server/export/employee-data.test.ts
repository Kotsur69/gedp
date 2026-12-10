import ExcelJS from "exceljs";
import { describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "@/server/permissions";
import {
  EMPLOYEE_EXPORT_ACTION,
  employeeExportFileName,
  exportEmployeeData,
  parseEmployeeExportRequest,
} from "./employee-data";
import { ExportError } from "./scope";
import type { EmployeeExportDb } from "./employee-data";
import { AUDIT_ENTITY } from "./service";

// SEC-04 "export all data of this employee" against an in-memory stand-in for Prisma. Data queries
// honour the cycle (so per-cycle loading is exercised) but are ADVERSARIAL about people: they return
// every person's rows, so the test proves the file holds only the one employee.

const HR = { id: 1, isHrAdmin: true };
const NOW = new Date("2027-01-31T08:05:00Z");
const CYCLES = [
  { id: 6, year: 2026 },
  { id: 7, year: 2027 },
];

const person = (id: number, amei: string, firstName: string, lastName: string) => ({
  id, amei, email: `${amei.toLowerCase()}@example.com`, firstName, lastName, department: "Sprzedaż", position: null,
  location: null, hireDate: null, isWhiteCollar: true, isActive: true, isHrAdmin: false, manager: null, validatorOverride: null,
});
const PEOPLE = [person(11, "AM0001", "Łucja", "Żółkiewska"), person(12, "AM0002", "Bartosz", "Nowak")];

type Where = Record<string, unknown>;
/** cycleId of a document filter, whether given directly or as `{ document: { cycleId } }`. */
const cycleOf = (where: Where): number => (where.cycleId ?? (where.document as Where).cycleId) as number;

const goal = (employeeId: number, cycleId: number, title: string) => ({
  cycleId, title, description: null, measures: null, targetValue: null, dueDate: null, progress: 0, weight: 50,
  state: "W_PLANIE", changedByManager: false, createdAt: NOW, updatedAt: NOW, targetType: null, document: { employeeId },
});
const GOALS = [goal(11, 6, "Cel Łucji 2026"), goal(11, 7, "Cel Łucji 2027"), goal(12, 7, "Cel Bartosza")];

// v2-21: the CV header (personal data) and entries; Bartosz's must never reach Łucja's file.
const PROFILES = new Map([
  [11, { address: "ul. Długa 1, Kraków", phone: "+48 600 100 200", summary: null, updatedAt: NOW, completedAt: null }],
  [12, { address: "ul. Krótka 9, Gdańsk", phone: "+48 500 999 999", summary: null, updatedAt: NOW, completedAt: null }],
]);
const LANGUAGES = [
  { id: 1, employeeId: 11, sortOrder: 0, language: "Polski", level: "NATIVE" },
  { id: 2, employeeId: 12, sortOrder: 0, language: "Język Bartosza", level: "B2" },
];
/** CV list tables: filtered by employeeId like Postgres would. */
const cvList = <T extends { employeeId: number }>(rows: T[]) => ({
  findMany: vi.fn(async ({ where }: { where: { employeeId: number } }) => rows.filter((row) => row.employeeId === where.employeeId)),
});

function fakeDb({ liveHr = true, cycles = CYCLES } = {}) {
  const byCycle = <T extends { cycleId: number }>(rows: T[]) =>
    vi.fn(async ({ where }: { where: Where }) => rows.filter((row) => row.cycleId === cycleOf(where)));
  const db = {
    employee: {
      findFirst: vi.fn(async ({ where }: { where: Where }) => {
        if ("isHrAdmin" in where) return liveHr ? { id: HR.id } : null; // requireActiveHrAdmin
        const amei = ((where.AND as Where[])[1] as { amei: string }).amei;
        return PEOPLE.find((p) => p.amei === amei) ?? null;
      }),
      // loadCvOf (v2-21)
      findUnique: vi.fn(async ({ where }: { where: { id: number } }) => {
        const p = PEOPLE.find((candidate) => candidate.id === where.id);
        return p ? { ...p, manager: null, profile: PROFILES.get(p.id) ?? null } : null;
      }),
    },
    cvExperience: cvList([]),
    cvActivity: cvList([]),
    cvLanguage: cvList(LANGUAGES),
    cvEducation: cvList([]),
    cvExecutiveEducation: cvList([]),
    cvAchievement: cvList([]),
    cvManagementExperience: cvList([]),
    cycle: { findMany: vi.fn().mockResolvedValue(cycles) },
    gedpDocument: {
      findMany: byCycle(
        CYCLES.flatMap((c) =>
          PEOPLE.map((p) => ({ cycleId: c.id, employeeId: p.id, status: "SZKIC", createdAt: NOW, updatedAt: NOW, validator: null, groupGoalAcks: [] })),
        ),
      ),
    },
    groupGoalTemplate: { findMany: vi.fn().mockResolvedValue([{ id: 1, type: "BHP", contentPl: "Bezpieczeństwo" }]) },
    performanceGoal: { findMany: byCycle(GOALS) },
    developmentGoal: { findMany: vi.fn().mockResolvedValue([]) },
    documentStatusHistory: {
      findMany: byCycle([
        { cycleId: 7, fromStatus: "SZKIC", toStatus: "DO_WALIDACJI", comment: null, createdAt: NOW, author: PEOPLE[0], document: { employeeId: 11 } },
        { cycleId: 7, fromStatus: "SZKIC", toStatus: "DO_WALIDACJI", comment: null, createdAt: NOW, author: PEOPLE[1], document: { employeeId: 12 } },
      ]),
    },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  };
  return { db, client: db as unknown as EmployeeExportDb };
}

async function readXlsx(bytes: Uint8Array) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(bytes) as unknown as ExcelJS.Buffer);
  return workbook;
}

function allText(workbook: ExcelJS.Workbook): string {
  const parts: string[] = [];
  workbook.eachSheet((sheet) => sheet.eachRow((row) => row.eachCell((cell) => parts.push(String(cell.value)))));
  return parts.join("\n");
}

describe("[SEC-04] export all data of one employee", () => {
  it("holds every part of every cycle for that person, and no one else", async () => {
    const { client } = fakeDb();
    const file = await exportEmployeeData(client, HR, "AM0001", NOW);
    const workbook = await readXlsx(file.bytes);

    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual([
      "Pracownicy", "Dokumenty", "Cele Grupy", "Cele wydajnościowe", "Cele rozwojowe", "Historia statusów",
      "CV - dane osobowe", "CV - sekcje",
    ]);
    expect(file.preview).toEqual({
      people: 1,
      records: { employees: 1, documents: 2, groupGoals: 2, performanceGoals: 2, developmentGoals: 0, statusHistory: 1 },
    });
    const text = allText(workbook);
    expect(text).toContain("Cel Łucji 2026");
    expect(text).toContain("Cel Łucji 2027");
    for (const outsider of ["AM0002", "Bartosz", "Cel Bartosza", "Krótka", "500 999"]) expect(text).not.toContain(outsider);
    // v2-21: the CV header's personal data and the entries (long layout: section, position, field, value).
    expect(text).toContain("ul. Długa 1, Kraków");
    expect(text).toContain("+48 600 100 200");
    const cvRows = workbook.getWorksheet("CV - sekcje")!.getRows(2, 2)!.map((row) => [1, 2, 3, 4].map((c) => row.getCell(c).value));
    expect(cvRows).toEqual([["language", 1, "language", "Polski"], ["language", 1, "level", "NATIVE"]]);

    // Rows of all years, in year order, each carrying its year.
    const goals = workbook.getWorksheet("Cele wydajnościowe")!;
    expect(goals.getRows(2, goals.rowCount - 1)!.map((row) => row.getCell(1).value)).toEqual([2026, 2027]);
    expect(file.fileName).toBe("gedp-dane-pracownika-AM0001-20270131-0805.xlsx");
  });

  it("still produces every sheet (headers only) for a person without any document", async () => {
    const { client } = fakeDb({ cycles: [] });
    const file = await exportEmployeeData(client, HR, "AM0001", NOW);
    const workbook = await readXlsx(file.bytes);
    expect(workbook.worksheets).toHaveLength(8);
    expect(file.preview.records).toMatchObject({ employees: 1, documents: 0, performanceGoals: 0 });
  });

  it("is audited as a data export naming the person, before the file is returned", async () => {
    const { db, client } = fakeDb();
    await exportEmployeeData(client, HR, "AM0001", NOW);
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    const { data } = db.auditLog.create.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(data).toMatchObject({ actorId: HR.id, entity: AUDIT_ENTITY, entityId: "11", action: EMPLOYEE_EXPORT_ACTION });
    expect(data.after).toMatchObject({ years: [2026, 2027], exportedAmeis: ["AM0001"], peopleCount: 1, cvEntries: 1 });
    // The audit row counts the CV; it never copies the personal data.
    expect(JSON.stringify(data.after)).not.toContain("Długa");
  });

  it("hands out no file when the audit write fails", async () => {
    const { db, client } = fakeDb();
    db.auditLog.create.mockRejectedValueOnce(new Error("audit down"));
    await expect(exportEmployeeData(client, HR, "AM0001", NOW)).rejects.toThrow("audit down");
  });

  it("refuses non-HR and demoted HR before reading any data", async () => {
    const { db, client } = fakeDb();
    await expect(exportEmployeeData(client, { id: 5, isHrAdmin: false }, "AM0001")).rejects.toBeInstanceOf(ForbiddenError);
    const demoted = fakeDb({ liveHr: false });
    await expect(exportEmployeeData(demoted.client, HR, "AM0001")).rejects.toBeInstanceOf(ForbiddenError);
    expect(db.cycle.findMany).not.toHaveBeenCalled();
    expect(demoted.db.auditLog.create).not.toHaveBeenCalled();
  });

  it("names an unknown AMEI instead of exporting nothing", async () => {
    const error = await exportEmployeeData(fakeDb().client, HR, "AM9999").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExportError);
    expect(error).toMatchObject({ code: "UNKNOWN_PEOPLE", ameis: ["AM9999"] });
  });
});

describe("[SEC-04] employee export request", () => {
  it("accepts one AMEI, upper-cased", () => {
    expect(parseEmployeeExportRequest({ amei: " am0001 " })).toEqual({ ok: true, amei: "AM0001" });
  });

  it.each([[{}], [{ amei: "AM 1" }], [{ amei: "AM0001", extra: 1 }], ["AM0001"], [null]])("rejects %j", (raw) => {
    expect(parseEmployeeExportRequest(raw)).toEqual({ ok: false, code: "INVALID_REQUEST" });
  });

  it("builds an ASCII file name", () => {
    expect(employeeExportFileName("AM0001", NOW)).toBe("gedp-dane-pracownika-AM0001-20270131-0805.xlsx");
  });
});
