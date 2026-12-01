import { getTranslations } from "next-intl/server";
import { GOAL_PROGRESS_VALUES, type GoalProgress } from "@/domain/performance-goal";
import type { ProgressReport, ProgressRow } from "@/server/reports/builders";
import { completedShare } from "@/server/reports/tables";
import { CELL, EmptyState, HEAD, NUMBER_CELL, NUMBER_HEAD, ROW, TableFrame } from "./report-ui";

// RPT-04: goals in the plan per department by progress. The bar is a 100% split of the department's
// goals; the exact numbers stand next to it in their own columns, so colour is never the only cue.

type Props = { report: ProgressReport; year: number };

/** Message keys (glossary.goalProgress.*) and bar colours per progress value. */
const PROGRESS_KEY: Readonly<Record<GoalProgress, "TO_START" | "ONGOING" | "COMPLETED">> = {
  DO_ROZPOCZECIA: "TO_START",
  W_TRAKCIE: "ONGOING",
  UKONCZONY: "COMPLETED",
};
const PROGRESS_FILL: Readonly<Record<GoalProgress, string>> = {
  DO_ROZPOCZECIA: "bg-line-strong",
  W_TRAKCIE: "bg-brand-coral",
  UKONCZONY: "bg-accent",
};
const PERCENT = 100;

export async function ProgressReportView({ report, year }: Props) {
  const [t, tProgress] = await Promise.all([getTranslations("reports"), getTranslations("glossary.goalProgress")]);
  const title = t("goalProgress");
  const progressLabel = (value: GoalProgress): string => tProgress(PROGRESS_KEY[value]);

  return (
    <section aria-labelledby="report-title" className="mt-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h2 id="report-title" className="text-xl font-semibold text-ink">
          {title}
        </h2>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-ink-soft">
          {GOAL_PROGRESS_VALUES.map((value) => (
            <li key={value} className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className={`inline-block size-3 rounded-sm ${PROGRESS_FILL[value]}`} />
              {progressLabel(value)}
            </li>
          ))}
        </ul>
      </div>
      {report.rows.length === 0 ? (
        <EmptyState>{t("progressNone")}</EmptyState>
      ) : (
        <TableFrame caption={t("tableCaption", { report: title, year })} minWidth="min-w-[56rem]">
          <thead>
            <tr>
              <th scope="col" className={HEAD}>
                {t("columns.department")}
              </th>
              <th scope="col" className={NUMBER_HEAD}>
                {t("columns.people")}
              </th>
              <th scope="col" className={NUMBER_HEAD}>
                {t("columns.goals")}
              </th>
              <th scope="col" className={`${HEAD} w-1/4`}>
                {t("columns.progress")}
              </th>
              {GOAL_PROGRESS_VALUES.map((value) => (
                <th key={value} scope="col" className={NUMBER_HEAD}>
                  {progressLabel(value)}
                </th>
              ))}
              <th scope="col" className={NUMBER_HEAD}>
                {t("columns.completedShare")}
              </th>
            </tr>
          </thead>
          <tbody>
            {report.rows.map((row) => (
              <ProgressTableRow key={row.department ?? ""} row={row} label={row.department ?? t("noDepartment")} />
            ))}
          </tbody>
          <tfoot className="bg-canvas font-semibold">
            <ProgressTableRow row={report.total} label={t("total")} />
          </tfoot>
        </TableFrame>
      )}
    </section>
  );
}

async function ProgressTableRow({ row, label }: { row: ProgressRow; label: string }) {
  const t = await getTranslations("reports");
  const share = completedShare(row);
  const barLabel = t("progressBarLabel", {
    toStart: row.progress.DO_ROZPOCZECIA,
    ongoing: row.progress.W_TRAKCIE,
    completed: row.progress.UKONCZONY,
  });
  return (
    <tr className={ROW}>
      <th scope="row" className={`${CELL} text-left font-semibold text-ink`}>
        {label}
      </th>
      <td className={`${NUMBER_CELL} text-ink`}>{row.people}</td>
      <td className={`${NUMBER_CELL} text-ink`}>{row.goals}</td>
      <td className={`${CELL} align-middle`}>
        {row.goals === 0 ? (
          <span className="text-ink-soft">{t("noGoals")}</span>
        ) : (
          <div role="img" aria-label={barLabel} className="flex h-2.5 overflow-hidden rounded-full bg-line">
            {GOAL_PROGRESS_VALUES.map((value) =>
              row.progress[value] === 0 ? null : (
                <div
                  key={value}
                  className={PROGRESS_FILL[value]}
                  style={{ width: `${(row.progress[value] / row.goals) * PERCENT}%` }}
                />
              ),
            )}
          </div>
        )}
      </td>
      {GOAL_PROGRESS_VALUES.map((value) => (
        <td key={value} className={`${NUMBER_CELL} text-ink`}>
          {row.progress[value]}
        </td>
      ))}
      <td className={`${NUMBER_CELL} text-ink`}>{share === null ? "–" : `${share}%`}</td>
    </tr>
  );
}
