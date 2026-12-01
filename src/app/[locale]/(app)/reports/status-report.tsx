import { getTranslations } from "next-intl/server";
import { DOCUMENT_STATUS_TONE } from "@/components/workflow/status-tone";
import { statusBucketOf, type StatusReport } from "@/server/reports/builders";
import { reportQuery, STATUS_BUCKETS, type ReportFilters, type StatusBucket } from "@/server/reports/filters";
import {
  CELL,
  CountTile,
  CountTiles,
  EmptyState,
  HEAD,
  PersonHeader,
  PlaceCell,
  REPORT_TABLE_LIMIT,
  ResultCount,
  ROW,
  TableFrame,
} from "./report-ui";

// RPT-01: people per document status. The tiles are the counts AND the status filter; the people
// filters (department, manager, location) already narrowed both on the server.

type Props = { report: StatusReport; filters: ReportFilters; year: number };

export async function StatusReportView({ report, filters, year }: Props) {
  const [t, tStatus] = await Promise.all([getTranslations("reports"), getTranslations("glossary.documentStatus")]);
  const label = (bucket: StatusBucket): string => (bucket === "NONE" ? t("statusNone") : tStatus(bucket));
  const shown = report.rows.slice(0, REPORT_TABLE_LIMIT);
  const title = t("documentStatus");
  const countText = {
    shownOf: t("shownOf", { shown: shown.length, total: report.rows.length }),
    count: t("people", { count: report.rows.length }),
  };

  return (
    <section aria-labelledby="report-title" className="mt-8">
      <h2 id="report-title" className="text-xl font-semibold text-ink">
        {title}
      </h2>
      <CountTiles label={t("columns.status")}>
        <CountTile
          href={`/reports?${reportQuery(filters, { status: null })}`}
          label={t("allPeople")}
          count={report.total}
          isActive={filters.status === null}
          hint={t("showAll")}
        />
        {STATUS_BUCKETS.map((bucket) => (
          <CountTile
            key={bucket}
            href={`/reports?${reportQuery(filters, { status: bucket })}`}
            label={label(bucket)}
            count={report.counts[bucket]}
            isActive={filters.status === bucket}
            hint={t("showOnly")}
          />
        ))}
      </CountTiles>

      <ResultCount shown={shown.length} total={report.rows.length} text={countText} />
      {shown.length === 0 ? (
        <EmptyState>{t("empty")}</EmptyState>
      ) : (
        <TableFrame caption={t("tableCaption", { report: title, year })} minWidth="min-w-[44rem]">
          <thead>
            <tr>
              <th scope="col" className={HEAD}>
                {t("columns.name")}
              </th>
              <th scope="col" className={HEAD}>
                {t("columns.department")}
              </th>
              <th scope="col" className={HEAD}>
                {t("columns.manager")}
              </th>
              <th scope="col" className={HEAD}>
                {t("columns.status")}
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((person) => {
              const bucket = statusBucketOf(person);
              return (
                <tr key={person.id} className={ROW}>
                  <PersonHeader person={person} />
                  <PlaceCell department={person.department} location={person.location} />
                  <td className={`${CELL} text-ink`}>{person.manager?.name ?? "–"}</td>
                  <td className={CELL}>
                    <span
                      className={`inline-block rounded-lg border px-2.5 py-0.5 text-sm font-semibold whitespace-nowrap ${DOCUMENT_STATUS_TONE[bucket]}`}
                    >
                      {label(bucket)}
                    </span>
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
