import "server-only";
import { z } from "zod";
import { EXPORT_DATA_TYPES, type ExportDataType } from "@/domain/data-export";
import { writeAudit } from "@/server/audit";
import { loadCvOf, type CvReadDb } from "@/server/cv";
import { AMEI_PATTERN } from "@/server/import/structure-columns";
import { requireActiveHrAdmin, scopedEmployeesWhere, type Viewer } from "@/server/permissions";
import { countCvEntries, cvSheets } from "./cv-sheets";
import { ExportError, exportEmployeeSelect, MAX_EXPORT_TOTAL_ROWS, type ResolvedScope } from "./scope";
import { AUDIT_ENTITY, type ExportDb, type ExportFile } from "./service";
import { employeeSheet, exportHeaders, loadSheets, SHEET_NAMES, type ExportSheet } from "./sheets";
import { buildXlsx, MIME_TYPES } from "./workbook";

// "Export all data of this employee" (SEC-04, GDPR access request), started from the audit log
// viewer (HR-09). Reuses the HR-08 sheets: the person's employee row plus, for EVERY cycle they have
// a document in, the document, Group goals, performance goals, development goals and status history.
// One .xlsx, one sheet per data type, rows of all years together (each row carries its year).
//
// HR only, re-checked against the live row. Audited like every export (entity data_export) BEFORE the
// file leaves the server, with the person in `exportedAmeis`, so the export itself shows up when HR
// filters the audit log by that person. Retention is open (Q-12): nothing here deletes anything.
//
// v2-21: plus the person's CV (two sheets, cv-sheets.ts) - the only export that carries the CV
// header's address and phone.

export const EMPLOYEE_EXPORT_ACTION = "EXPORT_EMPLOYEE";

/** The HR-08 tables plus the CV (v2-21). */
export type EmployeeExportDb = ExportDb & CvReadDb;

/** Every type except the employee sheet is loaded per cycle. */
const PER_CYCLE_TYPES = EXPORT_DATA_TYPES.filter((type) => type !== "employees");

const employeeExportSchema = z
  .object({
    amei: z
      .string()
      .trim()
      .transform((value) => value.toUpperCase())
      .pipe(z.string().regex(AMEI_PATTERN)),
  })
  .strict();

export type ParsedEmployeeExport = { ok: true; amei: string } | { ok: false; code: "INVALID_REQUEST" };

/** The payload comes from the browser: one AMEI, nothing else. */
export function parseEmployeeExportRequest(raw: unknown): ParsedEmployeeExport {
  const parsed = employeeExportSchema.safeParse(raw);
  return parsed.success ? { ok: true, amei: parsed.data.amei } : { ok: false, code: "INVALID_REQUEST" };
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** ASCII only: gedp-dane-pracownika-AM0001-20270131-0905.xlsx */
export function employeeExportFileName(amei: string, now: Date): string {
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
  return `gedp-dane-pracownika-${amei}-${stamp}.xlsx`;
}

/**
 * Concatenates the per-cycle sheets of one data type (cycles are loaded in year order). With no
 * cycle at all the sheet still exists, headers only, so the file says "no data" instead of omitting it.
 */
function mergeByType(perCycle: readonly ExportSheet[][], dataType: ExportDataType): ExportSheet {
  const rows = perCycle.flatMap((sheets) => sheets.filter((sheet) => sheet.dataType === dataType).flatMap((sheet) => sheet.rows));
  return { dataType, name: SHEET_NAMES[dataType], headers: exportHeaders(dataType), rows };
}

async function loadEmployeeSheets(db: ExportDb, viewer: Viewer, amei: string) {
  const person = await db.employee.findFirst({ where: scopedEmployeesWhere(viewer, { amei }), select: exportEmployeeSelect });
  if (!person) throw new ExportError("UNKNOWN_PEOPLE", "Unknown AMEI", [amei]);

  const cycles = await db.cycle.findMany({
    where: { documents: { some: { employeeId: person.id } } },
    select: { id: true, year: true },
    orderBy: { year: "asc" },
  });
  // One after another: the pool is capped at a few connections per process (src/server/db.ts).
  const perCycle: ExportSheet[][] = [];
  let totalRows = 1; // the employee row
  for (const cycle of cycles) {
    const scope: ResolvedScope = {
      cycle,
      people: [person],
      documentWhere: { cycleId: cycle.id, employee: scopedEmployeesWhere(viewer, { id: person.id }) },
    };
    const sheets = await loadSheets(db, scope, PER_CYCLE_TYPES);
    totalRows += sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0);
    if (totalRows > MAX_EXPORT_TOTAL_ROWS) throw new ExportError("TOO_LARGE", "Too many rows for one file");
    perCycle.push(sheets);
  }
  const cycleSheets = PER_CYCLE_TYPES.map((type) => mergeByType(perCycle, type));
  return { person, years: cycles.map((cycle) => cycle.year), sheets: [employeeSheet([person]), ...cycleSheets] };
}

export async function exportEmployeeData(
  db: EmployeeExportDb,
  viewer: Viewer,
  amei: string,
  now: Date = new Date(),
): Promise<ExportFile> {
  await requireActiveHrAdmin(db, viewer);
  const { person, years, sheets } = await loadEmployeeSheets(db, viewer, amei);
  const records = Object.fromEntries(sheets.map((sheet) => [sheet.dataType, sheet.rows.length]));
  const cv = await loadCvOf(db, person.id);
  const fileName = employeeExportFileName(person.amei, now);
  const bytes = await buildXlsx([...sheets, ...cvSheets(cv)]);

  await writeAudit(db, {
    actorId: viewer.id,
    entity: AUDIT_ENTITY,
    entityId: person.id,
    action: EMPLOYEE_EXPORT_ACTION,
    after: {
      fileName,
      format: "xlsx",
      years,
      dataTypes: sheets.map((sheet) => sheet.dataType),
      people: { kind: "one", amei: person.amei },
      peopleCount: 1,
      exportedAmeis: [person.amei],
      records,
      cvEntries: countCvEntries(cv),
    },
  });
  return { fileName, mimeType: MIME_TYPES.xlsx, bytes, preview: { people: 1, records } };
}
