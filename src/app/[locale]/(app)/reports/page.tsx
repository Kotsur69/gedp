import { Suspense } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";
import { requireEmployee } from "@/server/current-employee";
import { getSelectedCycle } from "@/server/cycles";
import { db } from "@/server/db";
import { getVisibleTabs } from "@/server/navigation";
import { isAccessError } from "@/server/permissions";
import { parseReportFilters, reportQuery, type ReportFilters } from "@/server/reports/filters";
import { ReportError } from "@/server/reports/population";
import { loadReportPage, type ReportPage } from "@/server/reports/service";
import { CompletenessReportView } from "./completeness-report";
import { OverdueReportView } from "./overdue-report";
import { ProgressReportView } from "./progress-report";
import { ReportDownload } from "./report-download";
import { ReportFilterForm } from "./report-filters";
import { ReportNav } from "./report-nav";
import { REPORT_TITLE_KEY } from "./report-ui";
import { StatusReportView } from "./status-report";

// Reports (RPT-01..05, RPT-13) for the cycle year picked in the header. Open to HR and to anyone with
// a team; everyone else gets 404, like the role tabs. WHO a report covers is decided on the server
// from live rows (src/server/reports/service.ts): HR sees every active White Collar employee, a
// manager only their own subtree. Filters live in the URL and are parsed again on every request.

type SearchParams = Record<string, string | string[] | undefined>;
type Props = { searchParams: Promise<SearchParams> };

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: t("header.screen", { app: t("common.appName"), screen: t("reports.title") }) };
}

export default function ReportsPage({ searchParams }: Props) {
  return (
    <Suspense fallback={null}>
      <GuardedReports searchParams={searchParams} />
    </Suspense>
  );
}

type Loaded = { kind: "ok"; page: ReportPage } | { kind: "forbidden" } | { kind: "tooLarge" } | { kind: "noCycle" };

async function load(filters: ReportFilters, cycleId: number | null): Promise<Loaded> {
  if (cycleId === null) return { kind: "noCycle" };
  const viewer = await requireEmployee();
  try {
    return { kind: "ok", page: await loadReportPage(db(), viewer, cycleId, filters) };
  } catch (error: unknown) {
    if (isAccessError(error)) return { kind: "forbidden" };
    if (error instanceof ReportError) return { kind: "tooLarge" };
    throw error;
  }
}

async function GuardedReports({ searchParams }: Props) {
  const tabs = await getVisibleTabs();
  if (!tabs.includes("myTeam") && !tabs.includes("administrator")) notFound();

  const [selected, params, t, tGlossary] = await Promise.all([
    getSelectedCycle(),
    searchParams,
    getTranslations("reports"),
    getTranslations("glossary"),
  ]);
  const filters = parseReportFilters(params);
  const cycle = selected
    ? await db().cycle.findUnique({ where: { year: selected.year }, select: { id: true, year: true } })
    : null;
  const loaded = await load(filters, cycle?.id ?? null);
  // The session flag can lag the live row: a demoted HR user without a team is turned away here.
  if (loaded.kind === "forbidden") notFound();

  const reportTitle = t(REPORT_TITLE_KEY[filters.report]);
  // The client part gets only the messages it renders.
  const { reports } = await getMessages();
  const downloadMessages = {
    reports: {
      download: reports.download,
      downloadHint: reports.downloadHint,
      downloadXlsx: reports.downloadXlsx,
      downloadCsv: reports.downloadCsv,
      downloadXlsxLabel: reports.downloadXlsxLabel,
      downloadCsvLabel: reports.downloadCsvLabel,
      downloading: reports.downloading,
      downloaded: reports.downloaded,
      downloadErrors: reports.downloadErrors,
    },
  };

  return (
    <section
      aria-labelledby="screen-title"
      className="rounded-3xl border border-surface/90 bg-surface/75 p-6 shadow-card backdrop-blur-xl sm:p-8"
    >
      {selected && (
        <p className="text-xs font-semibold tracking-wider text-accent uppercase">
          {tGlossary("cycleYear", { year: selected.year })}
        </p>
      )}
      <h1 id="screen-title" className="mt-1 text-2xl font-semibold text-ink sm:text-3xl">
        {t("title")}
      </h1>
      <p className="mt-2 max-w-prose text-ink-soft">{t("intro")}</p>

      {loaded.kind === "noCycle" || !cycle ? (
        <p className="mt-6 text-ink-soft">{t("noCycle")}</p>
      ) : (
        <>
          {loaded.kind === "ok" && (
            <p className="mt-3 inline-flex rounded-lg border border-line-strong px-2.5 py-1 text-sm font-semibold text-ink">
              {loaded.page.isCompanyWide ? t("scopeCompany") : t("scopeSubtree")}
            </p>
          )}
          <ReportNav filters={filters} />
          <p className="mt-4 max-w-prose text-sm text-ink-soft">{t(`descriptions.${filters.report}`)}</p>

          {loaded.kind === "tooLarge" ? (
            <p className="mt-6 max-w-3xl rounded-xl bg-notice-surface px-4 py-3 text-sm font-semibold text-notice">
              {t("tooLarge")}
            </p>
          ) : (
            <>
              <ReportFilterForm filters={filters} options={loaded.page.options} />
              <NextIntlClientProvider messages={downloadMessages}>
                <ReportDownload query={reportQuery(filters)} reportTitle={reportTitle} />
              </NextIntlClientProvider>
              <ReportView page={loaded.page} filters={filters} year={cycle.year} />
            </>
          )}
        </>
      )}
    </section>
  );
}

function ReportView({ page, filters, year }: { page: ReportPage; filters: ReportFilters; year: number }) {
  const { report } = page;
  switch (report.kind) {
    case "status":
      return <StatusReportView report={report} filters={filters} year={year} />;
    case "completeness":
      return <CompletenessReportView report={report} filters={filters} year={year} />;
    case "overdue":
      return <OverdueReportView report={report} year={year} />;
    case "progress":
      return <ProgressReportView report={report} year={year} />;
  }
}
