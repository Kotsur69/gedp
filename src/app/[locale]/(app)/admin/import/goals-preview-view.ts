import "server-only";
import { GOALS_IMPORT_DATA_TYPES, type GoalsImportDataType } from "@/domain/goals-import";
import type { GoalsRecord } from "@/server/import/goals-model";
import type { ImportIssue, ImportPreview, PlannedChange, SkippedRow } from "@/server/import/pipeline";
import { MAX_PREVIEW_ERRORS, MAX_PREVIEW_ROWS } from "./preview-view";

// Trims a goals import preview (HR-11, HR-12) to what the "Cele i dokumenty" tab shows: counts for
// the whole file (people, records, new documents, documents changed through the override) and a
// bounded number of rows per table. Full records stay on the server.

export interface GoalsPreviewRow {
  sheet: string;
  line: number | null;
  dataType: GoalsImportDataType;
  amei: string;
  name: string;
  /** Goal title, development action or Group goal type. */
  label: string;
  /** SZKIC, or the status of a document HR changes through the override. */
  documentStatus: string;
  /** The import creates the person's document for the cycle. */
  newDocument: boolean;
  fields: readonly { field: string; before: string; after: string }[];
}

/** The English message stays on the server: the UI translates `code`, and messages can quote cells. */
export type GoalsPreviewIssue = Pick<ImportIssue, "line" | "column" | "code" | "people"> & { sheet: string | null };

export interface GoalsPreviewView {
  fileName: string;
  fingerprint: string;
  totalRows: number;
  unchangedCount: number;
  errorRowCount: number;
  counts: {
    created: number;
    changed: number;
    errors: number;
    skipped: number;
    /** Distinct people with at least one record to write. */
    people: number;
    /** Records to write (new + changed). */
    records: number;
    newDocuments: number;
    /** Documents outside SZKIC that the import changes (override ticked). */
    nonDraftDocuments: number;
  };
  byType: Readonly<Record<GoalsImportDataType, { created: number; changed: number }>>;
  created: readonly GoalsPreviewRow[];
  changed: readonly GoalsPreviewRow[];
  errors: readonly GoalsPreviewIssue[];
  fileErrors: readonly GoalsPreviewIssue[];
  skipped: readonly SkippedRow[];
}

const display = (value: unknown): string => (value === null || value === undefined ? "" : String(value));

function labelOf(record: GoalsRecord): string {
  if (record.dataType === "performanceGoals") return record.title;
  return record.dataType === "developmentGoals" ? record.actionTitle : record.goalType;
}

function toRow(change: PlannedChange<GoalsRecord>, withFields: boolean): GoalsPreviewRow {
  const { after } = change;
  return {
    sheet: change.sheet ?? "",
    line: change.line,
    dataType: after.dataType,
    amei: after.amei,
    name: after.employeeName,
    label: labelOf(after),
    documentStatus: after.documentStatus,
    newDocument: after.documentId === null,
    fields: withFields ? change.fields.map((f) => ({ field: f.field, before: display(f.before), after: display(f.after) })) : [],
  };
}

function toIssue({ sheet, line, column, code, people }: ImportIssue): GoalsPreviewIssue {
  return people ? { sheet: sheet ?? null, line, column, code, people } : { sheet: sheet ?? null, line, column, code };
}

const distinct = (values: readonly string[]): number => new Set(values).size;

/** Pure. */
export function toGoalsPreviewView(preview: ImportPreview<GoalsRecord>): GoalsPreviewView {
  const writes = [...preview.created, ...preview.changed];
  const skipped = preview.skipped ?? [];
  const byType = Object.fromEntries(
    GOALS_IMPORT_DATA_TYPES.map((type) => [
      type,
      {
        created: preview.created.filter((c) => c.after.dataType === type).length,
        changed: preview.changed.filter((c) => c.after.dataType === type).length,
      },
    ]),
  ) as Record<GoalsImportDataType, { created: number; changed: number }>;
  return {
    fileName: preview.fileName,
    fingerprint: preview.fingerprint,
    totalRows: preview.totalRows,
    unchangedCount: preview.unchangedCount,
    errorRowCount: preview.errorRowCount,
    counts: {
      created: preview.created.length,
      changed: preview.changed.length,
      errors: preview.errors.length,
      skipped: skipped.length,
      people: distinct(writes.map((c) => c.after.amei)),
      records: writes.length,
      newDocuments: distinct(writes.filter((c) => c.after.documentId === null).map((c) => `${c.after.employeeId}:${c.after.cycleId}`)),
      nonDraftDocuments: distinct(writes.filter((c) => c.after.documentStatus !== "SZKIC").map((c) => String(c.after.documentId))),
    },
    byType,
    created: preview.created.slice(0, MAX_PREVIEW_ROWS).map((c) => toRow(c, false)),
    changed: preview.changed.slice(0, MAX_PREVIEW_ROWS).map((c) => toRow(c, true)),
    errors: preview.errors.slice(0, MAX_PREVIEW_ERRORS).map(toIssue),
    fileErrors: preview.fileErrors.map(toIssue),
    skipped: skipped.slice(0, MAX_PREVIEW_ROWS),
  };
}
