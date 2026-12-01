"use server";

import type { ExportErrorCode } from "@/domain/data-export";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import { exportEmployeeData, parseEmployeeExportRequest } from "@/server/export/employee-data";
import { ExportError } from "@/server/export/scope";
import { isAccessError } from "@/server/permissions";

// The audit log viewer's only Server Action: "export all data of this employee" (SEC-04). The
// viewer itself has no actions at all - it is a read-only page. Like the HR-08 export, the file
// goes back as base64 in a POST response, never through a GET URL a link or prefetch could trigger,
// so every download is a deliberate, audited request. HR is checked here and again in the service.

export type EmployeeExportResult =
  | { ok: true; fileName: string; mimeType: string; base64: string }
  | { ok: false; code: ExportErrorCode };

export async function exportEmployeeDataAction(raw: unknown): Promise<EmployeeExportResult> {
  const viewer = await requireEmployee();
  if (!viewer.isHrAdmin) return { ok: false, code: "FORBIDDEN" };
  const parsed = parseEmployeeExportRequest(raw);
  if (!parsed.ok) return parsed;
  try {
    const file = await exportEmployeeData(db(), viewer, parsed.amei);
    return { ok: true, fileName: file.fileName, mimeType: file.mimeType, base64: Buffer.from(file.bytes).toString("base64") };
  } catch (error: unknown) {
    if (isAccessError(error)) return { ok: false, code: "FORBIDDEN" };
    if (error instanceof ExportError) return { ok: false, code: error.code };
    console.error("[audit] employee data export failed", error);
    return { ok: false, code: "FAILED" };
  }
}
