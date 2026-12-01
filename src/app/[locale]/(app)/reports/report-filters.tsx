import Link from "next/link";
import { getTranslations } from "next-intl/server";
import {
  hasPeopleFilters,
  MAX_OVERDUE_DAYS,
  MIN_OVERDUE_DAYS,
  reportQuery,
  type ReportFilters,
} from "@/server/reports/filters";
import type { ReportFilterOptions } from "@/server/reports/population";

// People filters of every report (RPT-01: dział, przełożony, lokalizacja) plus N for RPT-03. A plain
// GET form: the filters become the URL, which the page parses and validates again, so it works
// without JavaScript and a filtered report can be bookmarked or sent to someone with the same access.
// Options come from the viewer's own scope only (population.ts).

const LABEL = "block text-sm font-semibold text-ink";
const CONTROL =
  "mt-1 block min-h-11 w-full rounded-xl border border-line-strong bg-surface px-3 text-base text-ink transition duration-200 hover:border-accent focus-visible:border-accent focus-visible:outline-3 focus-visible:outline-offset-1 focus-visible:outline-accent/40 motion-reduce:transition-none";

type Props = { filters: ReportFilters; options: ReportFilterOptions };

/** Keeps a value from the URL selectable even when it is not among today's options. */
const withCurrent = (values: readonly string[], current: string | null): string[] =>
  current !== null && !values.includes(current) ? [current, ...values] : [...values];

export async function ReportFilterForm({ filters, options }: Props) {
  const t = await getTranslations("reports.filters");
  const departments = withCurrent(options.departments, filters.department);
  const locations = withCurrent(options.locations, filters.location);
  // A manager id from an old link may no longer be on the list. It stays selected under a neutral
  // label - never a name, which could belong to someone outside the viewer's scope.
  const isUnknownManager =
    filters.managerId !== null && !options.managers.some((manager) => manager.id === filters.managerId);
  const isOverdue = filters.report === "overdue";

  return (
    <form method="get" aria-labelledby="report-filters-title" className="mt-6 rounded-2xl border border-line bg-surface p-4 sm:p-5">
      <h2 id="report-filters-title" className="text-base font-semibold text-ink">
        {t("title")}
      </h2>
      <input type="hidden" name="report" value={filters.report} />
      {/* The status / gap chosen on a count tile stays when the people filters change. */}
      {filters.report === "status" && filters.status && <input type="hidden" name="status" value={filters.status} />}
      {filters.report === "completeness" && filters.issue && <input type="hidden" name="issue" value={filters.issue} />}

      <div className={`mt-3 grid gap-4 sm:grid-cols-2 ${isOverdue ? "lg:grid-cols-4" : "lg:grid-cols-3"}`}>
        <div>
          <label htmlFor="report-department" className={LABEL}>
            {t("department")}
          </label>
          <select id="report-department" name="department" defaultValue={filters.department ?? ""} className={CONTROL}>
            <option value="">{t("anyDepartment")}</option>
            {departments.map((department) => (
              <option key={department} value={department}>
                {department}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="report-manager" className={LABEL}>
            {t("manager")}
          </label>
          <select
            id="report-manager"
            name="managerId"
            defaultValue={filters.managerId === null ? "" : String(filters.managerId)}
            className={CONTROL}
          >
            <option value="">{t("anyManager")}</option>
            {isUnknownManager && <option value={String(filters.managerId)}>{t("unknownManager")}</option>}
            {options.managers.map((manager) => (
              <option key={manager.id} value={manager.id}>
                {manager.name} ({manager.amei})
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="report-location" className={LABEL}>
            {t("location")}
          </label>
          <select id="report-location" name="location" defaultValue={filters.location ?? ""} className={CONTROL}>
            <option value="">{t("anyLocation")}</option>
            {locations.map((location) => (
              <option key={location} value={location}>
                {location}
              </option>
            ))}
          </select>
        </div>
        {isOverdue && (
          <div>
            <label htmlFor="report-days" className={LABEL}>
              {t("days")}
            </label>
            <input
              id="report-days"
              name="days"
              type="number"
              inputMode="numeric"
              min={MIN_OVERDUE_DAYS}
              max={MAX_OVERDUE_DAYS}
              step={1}
              required
              defaultValue={filters.days}
              aria-describedby="report-days-hint"
              className={`${CONTROL} tabular-nums`}
            />
            <p id="report-days-hint" className="mt-1 text-sm text-ink-soft">
              {t("daysHint", { min: MIN_OVERDUE_DAYS, max: MAX_OVERDUE_DAYS })}
            </p>
          </div>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          className="min-h-11 cursor-pointer rounded-xl bg-(image:--am-gradient) px-5 font-semibold tracking-[0.04em] text-on-brand transition duration-200 hover:opacity-90 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none"
        >
          {t("apply")}
        </button>
        {hasPeopleFilters(filters) && (
          <Link
            href={`/reports?${reportQuery({ ...filters, department: null, location: null, managerId: null })}`}
            className="inline-flex min-h-11 items-center rounded-xl px-3 font-semibold text-accent underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            {t("clear")}
          </Link>
        )}
      </div>
    </form>
  );
}
