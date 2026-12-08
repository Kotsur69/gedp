"use client";

import { useTranslations } from "next-intl";
import { DEVELOPMENT_GOAL_ERROR_CODES } from "@/domain/development-goal";
import { SKIP_REASONS, type SkipReason } from "@/domain/goals-import";
import { PERFORMANCE_GOAL_ERROR_CODES } from "@/domain/performance-goal";
import { GROUP_GOAL_TYPES } from "@/server/import/goals-columns";
import { GOALS_IMPORT_ISSUE_CODES } from "@/server/import/goals-model";
import type { SkippedRow } from "@/server/import/pipeline";
import type { GoalsPreviewIssue, GoalsPreviewRow } from "./goals-preview-view";
import { CELL, HEAD, TableShell } from "./preview-tables";

// Presentational tables of the goals import preview (HR-11, HR-12): errors, new and changed records
// and skipped rows. Every row names its worksheet and spreadsheet line, so HR can find it in the file.

/** Codes the glossary translates: the importer's own plus the goal forms' (same rule, same words). */
const ISSUE_CODES = [
  ...GOALS_IMPORT_ISSUE_CODES,
  ...PERFORMANCE_GOAL_ERROR_CODES,
  ...DEVELOPMENT_GOAL_ERROR_CODES,
  "COMMITMENT_REQUIRED",
  "COMMITMENT_TOO_LONG",
] as const;
type IssueCode = (typeof ISSUE_CODES)[number];

/** Diff fields of every data type (DIFF_FIELDS in goals-model.ts); goals-messages.test.ts keeps them in the glossary. */
const FIELD_KEYS = [
  "title", "description", "measures", "targetType", "target", "dueDate", "progress", "weight", "state",
  "competency", "competencyCustom", "developmentArea", "actionTitle", "actionDescription", "startDate", "endDate",
  "acknowledged", "hsCommitment",
] as const;
type FieldKey = (typeof FIELD_KEYS)[number];
type GroupType = (typeof GROUP_GOAL_TYPES)[number];

const isOneOf = <T extends string>(list: readonly T[], value: string): value is T => (list as readonly string[]).includes(value);

function useLabels() {
  const t = useTranslations("admin.import.goals");
  const tCommon = useTranslations("common");
  return {
    field: (field: string) => (isOneOf<FieldKey>(FIELD_KEYS, field) ? t(`fields.${field}`) : field),
    value: (raw: string) => {
      if (raw === "true") return tCommon("yes");
      if (raw === "false") return tCommon("no");
      return raw === "" ? "—" : raw;
    },
    record: (row: GoalsPreviewRow) => {
      const { label } = row;
      return row.dataType === "groupGoals" && isOneOf<GroupType>(GROUP_GOAL_TYPES, label) ? t(`groupTypes.${label}`) : label;
    },
  };
}

type IssueTableProps = { title: string; issues: readonly GoalsPreviewIssue[]; total: number };

export function GoalsErrorTable({ title, issues, total }: IssueTableProps) {
  const t = useTranslations("admin.import");
  const reason = (code: string) => t(`goals.issue.${isOneOf<IssueCode>(ISSUE_CODES, code) ? code : "UNKNOWN"}`);
  return (
    <TableShell title={title} total={total} shown={issues.length}>
      <thead>
        <tr>
          <th scope="col" className={HEAD}>{t("goals.sheet")}</th>
          <th scope="col" className={HEAD}>{t("rowHeader")}</th>
          <th scope="col" className={HEAD}>{t("column")}</th>
          <th scope="col" className={HEAD}>{t("reason")}</th>
        </tr>
      </thead>
      <tbody>
        {issues.map((issue, index) => (
          // Issues have no id and one row may have several, so sheet + line + position keeps keys unique.
          <tr key={`${issue.sheet}-${issue.line}-${index}`}>
            <td className={CELL}>{issue.sheet ?? "—"}</td>
            <td className={`${CELL} tabular-nums`}>{issue.line ?? "—"}</td>
            <td className={CELL}>{issue.column ? <code>{issue.column}</code> : "—"}</td>
            <td className={CELL}>
              {reason(issue.code)}
              {issue.people && issue.people.length > 0 && (
                <span className="block text-ink-soft">{t("people", { people: issue.people.join(", ") })}</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </TableShell>
  );
}

type ChangeTableProps = { title: string; rows: readonly GoalsPreviewRow[]; total: number; showChanges: boolean };

export function GoalsChangeTable({ title, rows, total, showChanges }: ChangeTableProps) {
  const t = useTranslations("admin.import");
  const labels = useLabels();
  return (
    <TableShell title={title} total={total} shown={rows.length}>
      <thead>
        <tr>
          <th scope="col" className={HEAD}>{t("goals.sheet")}</th>
          <th scope="col" className={HEAD}>{t("rowHeader")}</th>
          <th scope="col" className={HEAD}>AMEI</th>
          <th scope="col" className={HEAD}>{t("employee")}</th>
          <th scope="col" className={HEAD}>{t("goals.record")}</th>
          {showChanges && <th scope="col" className={HEAD}>{t("changes")}</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={`${row.sheet}-${row.line}`}>
            <td className={CELL}>{row.sheet}</td>
            <td className={`${CELL} tabular-nums`}>{row.line ?? "—"}</td>
            <td className={CELL}>{row.amei}</td>
            <td className={CELL}>{row.name}</td>
            <td className={CELL}>
              {labels.record(row)}
              {row.newDocument && <span className="block text-sm text-ink-soft">{t("goals.newDocument")}</span>}
              {row.documentStatus !== "SZKIC" && (
                <span className="block text-sm font-semibold text-notice">
                  {t("goals.nonDraftDocument", { status: row.documentStatus })}
                </span>
              )}
            </td>
            {showChanges && (
              <td className={CELL}>
                <ul>
                  {row.fields.map((f) => (
                    <li key={f.field}>
                      {labels.field(f.field)}: {labels.value(f.before)} → {labels.value(f.after)}
                    </li>
                  ))}
                </ul>
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </TableShell>
  );
}

type SkippedTableProps = { title: string; rows: readonly SkippedRow[]; total: number };

/** HR-12: rows outside the chosen scope ("pominięte") - listed, never written. */
export function SkippedTable({ title, rows, total }: SkippedTableProps) {
  const t = useTranslations("admin.import");
  return (
    <TableShell title={title} total={total} shown={rows.length}>
      <thead>
        <tr>
          <th scope="col" className={HEAD}>{t("goals.sheet")}</th>
          <th scope="col" className={HEAD}>{t("rowHeader")}</th>
          <th scope="col" className={HEAD}>AMEI</th>
          <th scope="col" className={HEAD}>{t("reason")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={`${row.sheet}-${row.line}`}>
            <td className={CELL}>{row.sheet ?? "—"}</td>
            <td className={`${CELL} tabular-nums`}>{row.line}</td>
            <td className={CELL}>{row.key || "—"}</td>
            <td className={CELL}>{t(`goals.skipReason.${isOneOf<SkipReason>(SKIP_REASONS, row.reason) ? row.reason : "UNKNOWN_SHEET"}`)}</td>
          </tr>
        ))}
      </tbody>
    </TableShell>
  );
}
