"use server";

import { z } from "zod";
import { getTranslations } from "next-intl/server";
import { EXPORT_FORMATS } from "@/domain/data-export";
import { requireEmployee } from "@/server/current-employee";
import { getSelectedCycle } from "@/server/cycles";
import { db } from "@/server/db";
import { isAccessError } from "@/server/permissions";
import { COMPLETENESS_ISSUES, parseReportFilters, type CompletenessIssue } from "@/server/reports/filters";
import { ReportError } from "@/server/reports/population";
import { buildReportFile } from "@/server/reports/service";
import { REPORT_COLUMNS, type ReportColumn, type ReportFileLabels } from "@/server/reports/tables";

// RPT-05: a report as .xlsx or CSV. The payload is untrusted: the filters travel as the page's own
// query string and are parsed again here, the cycle comes from the server-side selection (cookie),
// and WHO the file may contain is decided by the service from live rows (HR or the subtree). The
// file goes back as base64 in the action response (a POST with Next's origin check), never through
// a GET URL that a link or prefetch could trigger, and every download is audited first.

export type ReportDownloadError = "FORBIDDEN" | "NO_CYCLE" | "TOO_LARGE" | "FAILED";
export type ReportDownloadResult =
  | { ok: true; fileName: string; mimeType: string; base64: string }
  | { ok: false; code: ReportDownloadError };

/** A report URL's query string is a few hundred characters; anything longer is not ours. */
const MAX_QUERY_LENGTH = 2000;

const downloadSchema = z
  .object({ query: z.string().max(MAX_QUERY_LENGTH), format: z.enum(EXPORT_FORMATS) })
  .strict();

async function fileLabels(): Promise<ReportFileLabels> {
  const [t, tStatus, tProgress] = await Promise.all([
    getTranslations("reports"),
    getTranslations("glossary.documentStatus"),
    getTranslations("glossary.goalProgress"),
  ]);
  const column = Object.fromEntries(REPORT_COLUMNS.map((key) => [key, t(`columns.${key}`)]));
  const issue = Object.fromEntries(COMPLETENESS_ISSUES.map((key) => [key, t(`completenessChecks.${key}`)]));
  return {
    sheetName: {
      status: t("documentStatus"),
      completeness: t("completeness"),
      overdue: t("overdueValidations"),
      progress: t("goalProgress"),
    },
    column: column as Record<ReportColumn, string>,
    status: {
      NONE: t("statusNone"),
      SZKIC: tStatus("SZKIC"),
      DO_WALIDACJI: tStatus("DO_WALIDACJI"),
      ZWROCONY: tStatus("ZWROCONY"),
      ZMIENIONY_PRZEZ_N1: tStatus("ZMIENIONY_PRZEZ_N1"),
      ZATWIERDZONY: tStatus("ZATWIERDZONY"),
    },
    issue: issue as Record<CompletenessIssue, string>,
    progress: { DO_ROZPOCZECIA: tProgress("TO_START"), W_TRAKCIE: tProgress("ONGOING"), UKONCZONY: tProgress("COMPLETED") },
    yes: t("fileYes"),
    no: t("fileNo"),
    noDepartment: t("noDepartment"),
    noValidator: t("noValidator"),
    total: t("total"),
  };
}

export async function downloadReportAction(raw: unknown): Promise<ReportDownloadResult> {
  const viewer = await requireEmployee();
  const parsed = downloadSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "FAILED" };
  const filters = parseReportFilters(Object.fromEntries(new URLSearchParams(parsed.data.query)));

  const selected = await getSelectedCycle();
  const cycle = selected
    ? await db().cycle.findUnique({ where: { year: selected.year }, select: { id: true, year: true } })
    : null;
  if (!cycle) return { ok: false, code: "NO_CYCLE" };

  try {
    const file = await buildReportFile(db(), viewer, cycle, filters, parsed.data.format, await fileLabels());
    return { ok: true, fileName: file.fileName, mimeType: file.mimeType, base64: Buffer.from(file.bytes).toString("base64") };
  } catch (error: unknown) {
    if (isAccessError(error)) return { ok: false, code: "FORBIDDEN" };
    if (error instanceof ReportError) return { ok: false, code: error.code };
    console.error("[reports] download failed", error);
    return { ok: false, code: "FAILED" };
  }
}
