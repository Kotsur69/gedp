"use client";

import { useState } from "react";
import Link from "next/link";
import type { GoalProgress } from "@/domain/performance-goal";
import type { HomeStatisticsData } from "@/server/home-statistics";
import type { StatusBucket } from "@/server/reports/filters";
import { CheckIcon } from "@/components/shell/icons";
import { formatPercent, toWholePercents } from "./whole-percents";

// HOME-15, RPT-10, RPT-11: "Statystyki" section on the home page.
// Donuts are plain SVG rings drawn with theme tokens from globals.css; every chart is paired
// with a legend listing exact counts and percentages, so nothing is conveyed by colour alone.

export interface StatisticsLabels {
  heading: string;
  /** Whom "Moja organizacja" covers: the whole company (live HR) or the viewer's structure. */
  scope: string;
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

type Props = {
  data: HomeStatisticsData;
  labels: StatisticsLabels;
};

interface ChartSlice {
  key: string;
  name: string;
  value: number;
  /** Display text, e.g. "34%" or "<1%". */
  percentLabel: string;
  color: string;
}

const DOCUMENT_BUCKET_ORDER: readonly StatusBucket[] = [
  "ZATWIERDZONY",
  "DO_WALIDACJI",
  "ZMIENIONY_PRZEZ_N1",
  "ZWROCONY",
  "SZKIC",
  "NONE",
];

const DOCUMENT_BUCKET_COLOR: Readonly<Record<StatusBucket, string>> = {
  ZATWIERDZONY: "var(--color-chart-approved)",
  DO_WALIDACJI: "var(--color-chart-validation)",
  ZMIENIONY_PRZEZ_N1: "var(--color-chart-changed)",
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

/** Ring geometry in SVG user units; the ring scales with DONUT_SIZE_PX. */
const DONUT_SIZE_PX = 200;
const VIEWBOX = 100;
const RING_RADIUS = 36.5;
const RING_WIDTH = 15;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** Gap between adjacent slices, in the same units as the circumference. */
const SLICE_GAP = 1.2;
/** Shortest drawn slice, so a 1-in-300 bucket still shows as a sliver instead of vanishing. */
const MIN_SLICE_DASH = 1.5;

function buildSlices<K extends string>(
  order: readonly K[],
  counts: Record<K, number>,
  total: number,
  names: Record<K, string>,
  colors: Readonly<Record<K, string>>,
): ChartSlice[] {
  const percents = toWholePercents(
    order.map((key) => counts[key]),
    total,
  );
  return order.map((key, index) => ({
    key,
    name: names[key],
    value: counts[key],
    percentLabel: formatPercent(counts[key], percents[index]),
    color: colors[key],
  }));
}

const describeSlice = (slice: ChartSlice): string => `${slice.name}: ${slice.value} (${slice.percentLabel})`;

export function Statistics({ data, labels }: Props) {
  const [showDocuments, setShowDocuments] = useState(true);
  const [showGoalCentre, setShowGoalCentre] = useState(false);

  const { organisation: orgDocs, directReports: directDocs } = data.documents;
  const { organisation: orgGoals, directReports: directGoals } = data.goalCentre;
  const documentSlices = (summary: typeof orgDocs) =>
    buildSlices(DOCUMENT_BUCKET_ORDER, summary.counts, summary.total, labels.status, DOCUMENT_BUCKET_COLOR);
  const goalSlices = (summary: typeof orgGoals) =>
    buildSlices(GOAL_PROGRESS_ORDER, summary.counts, summary.total, labels.goalProgress, GOAL_PROGRESS_COLOR);
  const hasVisibleCharts = showDocuments || showGoalCentre;

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="statistics" className="text-2xl font-semibold text-ink">
          {labels.heading}
        </h2>
        <Link href="/reports" className="text-sm font-semibold text-accent underline-offset-4 hover:underline">
          {labels.openReports}
        </Link>
      </div>
      <p className="mt-1 text-sm text-ink-soft">{labels.scope}</p>

      {/* RPT-11: toggle filters with a checkmark. Mid-year, annual review and potential come later. */}
      <div role="group" aria-label={labels.filtersLabel} className="mt-4 flex flex-wrap gap-2.5">
        <FilterToggle
          label={labels.documentsFilter}
          isActive={showDocuments}
          onToggle={() => setShowDocuments((prev) => !prev)}
        />
        <FilterToggle
          label={labels.goalCentreFilter}
          isActive={showGoalCentre}
          onToggle={() => setShowGoalCentre((prev) => !prev)}
        />
      </div>

      {hasVisibleCharts ? (
        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
          {showDocuments && (
            <>
              <DonutCard
                categoryTitle={labels.documentsChartTitle}
                scopeTitle={labels.myOrganisation}
                totalLabel={labels.totalPeopleOrg}
                summaryLabel={labels.chartSummaryOrgDocuments}
                emptyLabel={labels.emptyPeople}
                total={orgDocs.total}
                slices={documentSlices(orgDocs)}
              />
              <DonutCard
                categoryTitle={labels.documentsChartTitle}
                scopeTitle={labels.myDirectReports}
                totalLabel={labels.totalPeopleDirect}
                summaryLabel={labels.chartSummaryDirectDocuments}
                emptyLabel={labels.emptyPeople}
                total={directDocs.total}
                slices={documentSlices(directDocs)}
              />
            </>
          )}
          {showGoalCentre && (
            <>
              <DonutCard
                categoryTitle={labels.goalCentreChartTitle}
                scopeTitle={labels.myOrganisation}
                totalLabel={labels.totalGoalsOrg}
                summaryLabel={labels.chartSummaryOrgGoals}
                emptyLabel={labels.emptyGoals}
                total={orgGoals.total}
                slices={goalSlices(orgGoals)}
              />
              <DonutCard
                categoryTitle={labels.goalCentreChartTitle}
                scopeTitle={labels.myDirectReports}
                totalLabel={labels.totalGoalsDirect}
                summaryLabel={labels.chartSummaryDirectGoals}
                emptyLabel={labels.emptyGoals}
                total={directGoals.total}
                slices={goalSlices(directGoals)}
              />
            </>
          )}
        </div>
      ) : (
        <p className="mt-5 text-sm text-ink-soft">{labels.noFiltersSelected}</p>
      )}
    </div>
  );
}

function FilterToggle({ label, isActive, onToggle }: { label: string; isActive: boolean; onToggle: () => void }) {
  const tone = isActive
    ? "border-accent/60 bg-accent/10 font-semibold text-ink"
    : "border-line-strong bg-surface font-medium text-ink-soft hover:border-accent/50 hover:text-ink";
  return (
    <button
      type="button"
      aria-pressed={isActive}
      onClick={onToggle}
      className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border px-4 py-2 text-sm transition-colors duration-200 focus-visible:outline-3 focus-visible:outline-accent motion-reduce:transition-none ${tone}`}
    >
      {isActive && <CheckIcon className="size-4 shrink-0 text-accent" />}
      <span>{label}</span>
    </button>
  );
}

type DonutCardProps = {
  categoryTitle: string;
  scopeTitle: string;
  totalLabel: string;
  summaryLabel: string;
  emptyLabel: string;
  total: number;
  slices: readonly ChartSlice[];
};

function DonutCard({ categoryTitle, scopeTitle, totalLabel, summaryLabel, emptyLabel, total, slices }: DonutCardProps) {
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
          <Donut total={total} slices={slices} summaryLabel={summaryLabel} />
          <Legend slices={slices} />
        </>
      )}
    </article>
  );
}

interface RingArc {
  slice: ChartSlice;
  /** Drawn length of the slice along the ring. */
  dash: number;
  /** Negative start position along the ring (SVG dash offset). */
  offset: number;
}

/** Each non-empty slice becomes a dashed circle: its dash is the slice length, its offset where it starts. */
function toRingArcs(slices: readonly ChartSlice[], total: number): RingArc[] {
  const visible = slices.filter((slice) => slice.value > 0);
  const gap = visible.length > 1 ? SLICE_GAP : 0;
  const lengths = visible.map((slice) => (slice.value / total) * RING_CIRCUMFERENCE);
  const starts = lengths.map((_, index) => lengths.slice(0, index).reduce((sum, length) => sum + length, 0));
  return visible.map((slice, index) => ({
    slice,
    dash: Math.min(RING_CIRCUMFERENCE, Math.max(MIN_SLICE_DASH, lengths[index] - gap)),
    offset: -starts[index],
  }));
}

function Donut({ total, slices, summaryLabel }: { total: number; slices: readonly ChartSlice[]; summaryLabel: string }) {
  const arcs = toRingArcs(slices, total);
  const center = VIEWBOX / 2;

  return (
    <div className="relative mx-auto mt-3" style={{ width: DONUT_SIZE_PX, height: DONUT_SIZE_PX }}>
      {/* forced-color-adjust-none keeps the slice colours in Windows high-contrast mode. */}
      <svg
        role="img"
        aria-label={`${summaryLabel}. ${slices.map(describeSlice).join(", ")}`}
        viewBox={`0 0 ${VIEWBOX} ${VIEWBOX}`}
        className="size-full -rotate-90 forced-color-adjust-none"
      >
        {arcs.map(({ slice, dash, offset }) => (
          <circle
            key={slice.key}
            cx={center}
            cy={center}
            r={RING_RADIUS}
            fill="none"
            stroke={slice.color}
            strokeWidth={RING_WIDTH}
            strokeDasharray={`${dash} ${RING_CIRCUMFERENCE - dash}`}
            strokeDashoffset={offset}
          >
            {/* Hover tooltip for mouse users; assistive tech reads the svg's aria-label instead. */}
            <title>{describeSlice(slice)}</title>
          </circle>
        ))}
      </svg>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 flex items-center justify-center text-3xl leading-none font-bold text-ink tabular-nums"
      >
        {total}
      </span>
    </div>
  );
}

function Legend({ slices }: { slices: readonly ChartSlice[] }) {
  return (
    <ul className="mt-4 space-y-1.5 border-t border-line pt-3 text-sm">
      {slices.map((slice) => {
        const isEmpty = slice.value === 0;
        return (
          <li key={slice.key} className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className="size-3 shrink-0 rounded-sm forced-color-adjust-none"
                style={{ backgroundColor: slice.color }}
              />
              <span className={`truncate ${isEmpty ? "text-ink-soft" : "text-ink"}`}>{slice.name}</span>
            </span>
            <span className="shrink-0 tabular-nums">
              <span className={isEmpty ? "font-medium text-ink-soft" : "font-semibold text-ink"}>{slice.value}</span>{" "}
              <span className="text-xs text-ink-soft">({slice.percentLabel})</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
