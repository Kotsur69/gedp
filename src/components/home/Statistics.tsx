"use client";

import { useState } from "react";
import Link from "next/link";
import { Pie, PieChart, Tooltip } from "recharts";
import type { GoalProgress } from "@/domain/performance-goal";
import type { HomeStatisticsData } from "@/server/home-statistics";
import type { StatusBucket } from "@/server/reports/filters";
import { CheckIcon } from "@/components/shell/icons";

// HOME-15, RPT-10, RPT-11: "Statystyki" section on the home page.
// Uses Branding semantic CSS tokens from globals.css (no raw hex values) and pairs every
// Recharts donut with an accessible legend + exact count/percentage list.

export interface StatisticsLabels {
  heading: string;
  filtersLabel: string;
  documentsFilter: string;
  goalCentreFilter: string;
  documentsChartTitle: string;
  goalCentreChartTitle: string;
  myOrganisation: string;
  myDirectReports: string;
  emptyPeople: string;
  emptyGoals: string;
  noFiltersSelected: string;
  openReports: string;
  status: Record<StatusBucket, string>;
  goalProgress: Record<GoalProgress, string>;
  totalPeopleOrg: string;
  totalPeopleDirect: string;
  totalGoalsOrg: string;
  totalGoalsDirect: string;
  chartSummaryOrgDocuments: string;
  chartSummaryDirectDocuments: string;
  chartSummaryOrgGoals: string;
  chartSummaryDirectGoals: string;
}

interface Props {
  data: HomeStatisticsData;
  labels: StatisticsLabels;
}

interface ChartSlice {
  key: string;
  name: string;
  value: number;
  percent: number;
  fill: string;
}

const DOCUMENT_BUCKET_ORDER: readonly StatusBucket[] = [
  "ZATWIERDZONY",
  "DO_WALIDACJI",
  "ZWROCONY",
  "SZKIC",
  "NONE",
];

const DOCUMENT_BUCKET_COLOR: Readonly<Record<StatusBucket, string>> = {
  ZATWIERDZONY: "var(--color-chart-approved)",
  DO_WALIDACJI: "var(--color-chart-validation)",
  ZWROCONY: "var(--color-chart-returned)",
  SZKIC: "var(--color-chart-draft)",
  NONE: "var(--color-chart-none)",
};

const GOAL_PROGRESS_ORDER: readonly GoalProgress[] = ["UKONCZONY", "W_TRAKCIE", "DO_ROZPOCZECIA"];

const GOAL_PROGRESS_COLOR: Readonly<Record<GoalProgress, string>> = {
  UKONCZONY: "var(--color-chart-approved)",
  W_TRAKCIE: "var(--color-chart-returned)",
  DO_ROZPOCZECIA: "var(--color-chart-none)",
};

const DONUT_SIZE = 200;
const INNER_RADIUS = 58;
const OUTER_RADIUS = 88;
const PERCENT = 100;

function toPercent(value: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((value / total) * PERCENT);
}

function buildDocumentSlices(
  counts: Record<StatusBucket, number>,
  total: number,
  statusLabels: Record<StatusBucket, string>,
): ChartSlice[] {
  return DOCUMENT_BUCKET_ORDER.map((bucket) => ({
    key: bucket,
    name: statusLabels[bucket],
    value: counts[bucket],
    percent: toPercent(counts[bucket], total),
    fill: DOCUMENT_BUCKET_COLOR[bucket],
  }));
}

function buildGoalProgressSlices(
  counts: Record<GoalProgress, number>,
  total: number,
  progressLabels: Record<GoalProgress, string>,
): ChartSlice[] {
  return GOAL_PROGRESS_ORDER.map((bucket) => ({
    key: bucket,
    name: progressLabels[bucket],
    value: counts[bucket],
    percent: toPercent(counts[bucket], total),
    fill: GOAL_PROGRESS_COLOR[bucket],
  }));
}

export function Statistics({ data, labels }: Props) {
  const [showDocuments, setShowDocuments] = useState(true);
  const [showGoalCentre, setShowGoalCentre] = useState(false);

  const orgDocSlices = buildDocumentSlices(
    data.documents.organisation.counts,
    data.documents.organisation.total,
    labels.status,
  );
  const directDocSlices = buildDocumentSlices(
    data.documents.directReports.counts,
    data.documents.directReports.total,
    labels.status,
  );
  const orgGoalSlices = buildGoalProgressSlices(
    data.goalCentre.organisation.counts,
    data.goalCentre.organisation.total,
    labels.goalProgress,
  );
  const directGoalSlices = buildGoalProgressSlices(
    data.goalCentre.directReports.counts,
    data.goalCentre.directReports.total,
    labels.goalProgress,
  );

  const hasVisibleCharts = showDocuments || showGoalCentre;

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="statistics" className="text-2xl font-semibold text-ink">
          {labels.heading}
        </h2>
        <Link
          href="/reports"
          className="text-sm font-semibold text-accent underline-offset-4 hover:underline"
        >
          {labels.openReports}
        </Link>
      </div>

      {/* RPT-11: toggle filters with checkmark. Mid-year, annual review and potential are LATER. */}
      <div role="group" aria-label={labels.filtersLabel} className="mt-4 flex flex-wrap gap-2.5">
        <FilterToggle
          label={labels.documentsFilter}
          active={showDocuments}
          onToggle={() => setShowDocuments((prev) => !prev)}
        />
        <FilterToggle
          label={labels.goalCentreFilter}
          active={showGoalCentre}
          onToggle={() => setShowGoalCentre((prev) => !prev)}
        />
      </div>

      {!hasVisibleCharts ? (
        <p className="mt-5 text-sm text-ink-soft">{labels.noFiltersSelected}</p>
      ) : (
        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
          {showDocuments && (
            <>
              <DonutCard
                categoryTitle={labels.documentsChartTitle}
                scopeTitle={labels.myOrganisation}
                total={data.documents.organisation.total}
                totalLabel={labels.totalPeopleOrg}
                summaryLabel={labels.chartSummaryOrgDocuments}
                emptyLabel={labels.emptyPeople}
                slices={orgDocSlices}
              />
              <DonutCard
                categoryTitle={labels.documentsChartTitle}
                scopeTitle={labels.myDirectReports}
                total={data.documents.directReports.total}
                totalLabel={labels.totalPeopleDirect}
                summaryLabel={labels.chartSummaryDirectDocuments}
                emptyLabel={labels.emptyPeople}
                slices={directDocSlices}
              />
            </>
          )}
          {showGoalCentre && (
            <>
              <DonutCard
                categoryTitle={labels.goalCentreChartTitle}
                scopeTitle={labels.myOrganisation}
                total={data.goalCentre.organisation.total}
                totalLabel={labels.totalGoalsOrg}
                summaryLabel={labels.chartSummaryOrgGoals}
                emptyLabel={labels.emptyGoals}
                slices={orgGoalSlices}
              />
              <DonutCard
                categoryTitle={labels.goalCentreChartTitle}
                scopeTitle={labels.myDirectReports}
                total={data.goalCentre.directReports.total}
                totalLabel={labels.totalGoalsDirect}
                summaryLabel={labels.chartSummaryDirectGoals}
                emptyLabel={labels.emptyGoals}
                slices={directGoalSlices}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function FilterToggle({
  label,
  active,
  onToggle,
}: {
  label: string;
  active: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onToggle}
      className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border px-4 py-2 text-sm transition-colors duration-200 motion-reduce:transition-none ${
        active
          ? "border-brand-orange/60 bg-notice-surface font-semibold text-ink"
          : "border-line-strong bg-surface font-medium text-ink-soft hover:border-accent/50 hover:text-ink"
      }`}
    >
      {active && <CheckIcon className="size-4 shrink-0 text-accent" />}
      <span>{label}</span>
    </button>
  );
}

function DonutCard({
  categoryTitle,
  scopeTitle,
  total,
  totalLabel,
  summaryLabel,
  emptyLabel,
  slices,
}: {
  categoryTitle: string;
  scopeTitle: string;
  total: number;
  totalLabel: string;
  summaryLabel: string;
  emptyLabel: string;
  slices: readonly ChartSlice[];
}) {
  const nonZero = slices.filter((slice) => slice.value > 0);
  const breakdown = slices.map((slice) => `${slice.name}: ${slice.value} (${slice.percent}%)`).join(", ");
  const accessibleChartLabel = `${summaryLabel}. ${breakdown}`;

  return (
    <article className="flex flex-col rounded-2xl border border-line bg-surface p-5 shadow-panel">
      <header className="text-center">
        <p className="text-xs font-semibold tracking-wider text-ink-soft uppercase">{categoryTitle}</p>
        <h3 className="mt-0.5 text-lg font-semibold text-ink">{scopeTitle}</h3>
        <p className="mt-0.5 text-xs text-ink-soft">{totalLabel}</p>
      </header>

      {total === 0 ? (
        <p className="my-12 text-center text-sm text-ink-soft">{emptyLabel}</p>
      ) : (
        <>
          <div className="relative mx-auto mt-3 flex size-[200px] items-center justify-center">
            <div role="img" aria-label={accessibleChartLabel} className="size-[200px]">
              <PieChart width={DONUT_SIZE} height={DONUT_SIZE}>
                <Pie
                  data={nonZero}
                  dataKey="value"
                  nameKey="name"
                  cx="50%"
                  cy="50%"
                  innerRadius={INNER_RADIUS}
                  outerRadius={OUTER_RADIUS}
                  startAngle={90}
                  endAngle={-270}
                  paddingAngle={nonZero.length > 1 ? 2 : 0}
                  stroke="var(--color-surface)"
                  strokeWidth={2}
                  isAnimationActive={false}
                />
                <Tooltip content={<ChartTooltip />} />
              </PieChart>
            </div>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center text-center"
            >
              <span className="text-3xl leading-none font-bold text-ink tabular-nums">{total}</span>
            </div>
          </div>

          <ul className="mt-4 space-y-1.5 border-t border-line pt-3 text-sm">
            {slices.map((slice) => (
              <li key={slice.key} className="flex items-center justify-between gap-3">
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="size-3 shrink-0 rounded-sm"
                    style={{ backgroundColor: slice.fill }}
                  />
                  <span className={slice.value === 0 ? "truncate text-ink-soft" : "truncate text-ink"}>
                    {slice.name}
                  </span>
                </span>
                <span className="shrink-0 tabular-nums">
                  <span className={slice.value === 0 ? "font-medium text-ink-soft" : "font-semibold text-ink"}>
                    {slice.value}
                  </span>{" "}
                  <span className="text-xs text-ink-soft">({slice.percent}%)</span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </article>
  );
}

interface TooltipPayloadEntry {
  payload?: ChartSlice;
}

function ChartTooltip({ active, payload }: { active?: boolean; payload?: readonly TooltipPayloadEntry[] }) {
  const slice = active ? payload?.[0]?.payload : undefined;
  if (!slice) return null;
  return (
    <div className="rounded-xl border border-line bg-surface px-3 py-2 text-xs text-ink shadow-panel">
      <p className="font-semibold">{slice.name}</p>
      <p className="mt-0.5 text-ink-soft tabular-nums">
        {slice.value} ({slice.percent}%)
      </p>
    </div>
  );
}
