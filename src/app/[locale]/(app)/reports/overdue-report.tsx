import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/i18n/format";
import { limitGroups, type OverdueGroup, type OverdueReport } from "@/server/reports/builders";
import {
  CELL,
  EmptyState,
  HEAD,
  NUMBER_CELL,
  NUMBER_HEAD,
  PersonHeader,
  PlaceCell,
  REPORT_TABLE_LIMIT,
  ROW,
  TableFrame,
} from "./report-ui";

// RPT-03: documents waiting in "Do walidacji" longer than N days, one block per validator (the live
// N+1, else the WF-09 override), the validator with most waiting documents first. The screen shows
// at most REPORT_TABLE_LIMIT rows in total, like the other reports; the download holds them all.

type Props = { report: OverdueReport; year: number };

export async function OverdueReportView({ report, year }: Props) {
  const t = await getTranslations("reports");
  const title = t("overdueValidations");
  const shownGroups = limitGroups(report.groups, REPORT_TABLE_LIMIT);
  const shown = shownGroups.reduce((sum, group) => sum + group.items.length, 0);

  return (
    <section aria-labelledby="report-title" className="mt-8">
      <h2 id="report-title" className="text-xl font-semibold text-ink">
        {title}
      </h2>
      {report.total === 0 ? (
        <EmptyState>{t("overdueNone", { days: report.days })}</EmptyState>
      ) : (
        <>
          <p role="status" className="mt-1 text-sm font-semibold text-ink-soft tabular-nums">
            {t("overdueSummary", { count: report.total, days: report.days })}
          </p>
          {shown < report.total && (
            <p className="mt-1 text-sm text-ink-soft tabular-nums">{t("shownOf", { shown, total: report.total })}</p>
          )}
          <div className="mt-4 flex flex-col gap-6">
            {shownGroups.map((group, index) => (
              <OverdueBlock
                key={`${group.isOverride ? "override" : "manager"}-${group.validator?.id ?? "none"}`}
                group={group}
                headingId={`overdue-group-${index}`}
                caption={t("tableCaption", { report: title, year })}
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

type BlockProps = { group: OverdueGroup; headingId: string; caption: string };

async function OverdueBlock({ group, headingId, caption }: BlockProps) {
  const [t, locale] = await Promise.all([getTranslations("reports"), getLocale()]);
  const validatorName = group.validator?.name ?? t("noValidator");
  return (
    <section aria-labelledby={headingId}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
        <h3 id={headingId} className="flex flex-wrap items-center gap-2 text-base font-semibold text-ink">
          <span>
            {validatorName}
            {group.validator && <span className="font-normal text-ink-soft tabular-nums"> ({group.validator.amei})</span>}
          </span>
          {group.isOverride && (
            <span className="rounded-lg border border-accent/50 px-2 py-0.5 text-xs font-semibold text-accent">
              {t("overrideValidator")}
            </span>
          )}
        </h3>
        <span className="rounded-lg bg-notice-surface px-2.5 py-0.5 text-sm font-semibold text-notice tabular-nums">
          {t("overdueGroupCount", { count: group.items.length })}
        </span>
      </div>
      <TableFrame caption={`${caption}: ${validatorName}`} minWidth="min-w-[40rem]">
        <thead>
          <tr>
            <th scope="col" className={HEAD}>
              {t("columns.name")}
            </th>
            <th scope="col" className={HEAD}>
              {t("columns.department")}
            </th>
            <th scope="col" className={HEAD}>
              {t("columns.inValidationSince")}
            </th>
            <th scope="col" className={NUMBER_HEAD}>
              {t("columns.daysWaiting")}
            </th>
          </tr>
        </thead>
        <tbody>
          {group.items.map((item) => (
            <tr key={item.documentId} className={ROW}>
              <PersonHeader person={item.person} />
              <PlaceCell department={item.person.department} location={item.person.location} />
              <td className={`${CELL} text-ink tabular-nums`}>{formatDate(item.since, locale as Locale)}</td>
              <td className={`${NUMBER_CELL} font-semibold text-notice`}>
                {t("daysWaitingValue", { days: item.daysWaiting })}
              </td>
            </tr>
          ))}
        </tbody>
      </TableFrame>
    </section>
  );
}
