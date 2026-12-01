import { getTranslations } from "next-intl/server";
import { InfoIcon } from "@/components/shell/icons";
import { DOCUMENT_STATUS_TONE } from "@/components/workflow/status-tone";
import { statusBucketOf, type CompletenessReport } from "@/server/reports/builders";
import { COMPLETENESS_ISSUES, reportQuery, type ReportFilters } from "@/server/reports/filters";
import {
  CELL,
  CountTile,
  CountTiles,
  EmptyState,
  HEAD,
  PersonHeader,
  REPORT_TABLE_LIMIT,
  ResultCount,
  ROW,
  TableFrame,
} from "./report-ui";

// RPT-02: who does not meet the closing conditions of slide 5 yet. Each gap is written out as text
// (never colour alone); the weight gap shows the current sum against the cycle's required sum.

type Props = { report: CompletenessReport; filters: ReportFilters; year: number };

export async function CompletenessReportView({ report, filters, year }: Props) {
  const [t, tStatus] = await Promise.all([getTranslations("reports"), getTranslations("glossary.documentStatus")]);
  const shown = report.rows.slice(0, REPORT_TABLE_LIMIT);
  const title = t("completeness");
  const countText = {
    shownOf: t("shownOf", { shown: shown.length, total: report.rows.length }),
    count: t("people", { count: report.rows.length }),
  };

  return (
    <section aria-labelledby="report-title" className="mt-8">
      <h2 id="report-title" className="text-xl font-semibold text-ink">
        {title}
      </h2>
      <p className="mt-1 text-sm font-semibold text-ink-soft tabular-nums">
        {t("completenessSummary", { incomplete: report.incomplete, total: report.total })}
      </p>
      <CountTiles label={t("columns.checks")}>
        <CountTile
          href={`/reports?${reportQuery(filters, { issue: null })}`}
          label={t("allIssues")}
          count={report.incomplete}
          isActive={filters.issue === null}
          hint={t("showAll")}
        />
        {COMPLETENESS_ISSUES.map((issue) => (
          <CountTile
            key={issue}
            href={`/reports?${reportQuery(filters, { issue })}`}
            label={t(`completenessChecks.${issue}`)}
            count={report.counts[issue]}
            isActive={filters.issue === issue}
            hint={t("showOnly")}
          />
        ))}
      </CountTiles>

      <ResultCount shown={shown.length} total={report.rows.length} text={countText} />
      {shown.length === 0 ? (
        <EmptyState>{report.total > 0 && filters.issue === null ? t("allComplete") : t("empty")}</EmptyState>
      ) : (
        <TableFrame caption={t("tableCaption", { report: title, year })} minWidth="min-w-[48rem]">
          <thead>
            <tr>
              <th scope="col" className={HEAD}>
                {t("columns.name")}
              </th>
              <th scope="col" className={HEAD}>
                {t("columns.manager")}
              </th>
              <th scope="col" className={HEAD}>
                {t("columns.status")}
              </th>
              <th scope="col" className={HEAD}>
                {t("columns.checks")}
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const bucket = statusBucketOf(row.person);
              return (
                <tr key={row.person.id} className={ROW}>
                  <PersonHeader person={row.person} />
                  <td className={`${CELL} text-ink`}>
                    <span className="block">{row.person.manager?.name ?? "–"}</span>
                    {row.person.department && <span className="block text-ink-soft">{row.person.department}</span>}
                  </td>
                  <td className={CELL}>
                    <span
                      className={`inline-block rounded-lg border px-2.5 py-0.5 text-sm font-semibold whitespace-nowrap ${DOCUMENT_STATUS_TONE[bucket]}`}
                    >
                      {bucket === "NONE" ? t("statusNone") : tStatus(bucket)}
                    </span>
                  </td>
                  <td className={CELL}>
                    <ul className="flex flex-wrap gap-1.5">
                      {row.issues.map((issue) => (
                        <li
                          key={issue}
                          className="inline-flex items-start gap-1 rounded-lg bg-notice-surface px-2 py-1 text-xs font-semibold text-notice"
                        >
                          <InfoIcon className="mt-px size-3.5 shrink-0" />
                          <span>
                            {t(`completenessChecks.${issue}`)}
                            {issue === "weightSumNot100" && (
                              <span className="font-normal tabular-nums">
                                {" "}
                                ({t("weightSumValue", { current: row.weightSum, required: report.requiredWeightSum })})
                              </span>
                            )}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </TableFrame>
      )}
    </section>
  );
}
