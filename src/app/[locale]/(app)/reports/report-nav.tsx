import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { REPORT_KINDS, reportQuery, type ReportFilters } from "@/server/reports/filters";
import { REPORT_TITLE_KEY } from "./report-ui";

// Report switcher: plain links, so every report has its own URL (bookmarkable, back button works).
// People filters carry over; filters that belong to one report do not.

export async function ReportNav({ filters }: { filters: ReportFilters }) {
  const t = await getTranslations("reports");
  return (
    <nav aria-label={t("reportsNav")} className="mt-6">
      <ul className="grid grid-cols-2 gap-1 rounded-2xl border border-line bg-canvas p-1 sm:grid-cols-4">
        {REPORT_KINDS.map((kind) => {
          const isActive = kind === filters.report;
          return (
            <li key={kind}>
              <Link
                href={`/reports?${reportQuery(filters, { report: kind })}`}
                aria-current={isActive ? "page" : undefined}
                className={`flex min-h-11 items-center justify-center rounded-xl px-3 text-center text-sm font-semibold transition duration-200 focus-visible:outline-3 focus-visible:outline-offset-1 focus-visible:outline-accent motion-reduce:transition-none ${
                  isActive ? "bg-surface text-accent shadow-card" : "text-ink-soft hover:bg-surface/60 hover:text-ink"
                }`}
              >
                {t(REPORT_TITLE_KEY[kind])}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
