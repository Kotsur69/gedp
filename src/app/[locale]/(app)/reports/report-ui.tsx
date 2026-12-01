import type { ReactNode } from "react";
import Link from "next/link";
import type { ReportKind } from "@/server/reports/filters";
import type { PersonRef } from "@/server/reports/population";

// Building blocks shared by the four report views: table cells in the style of the HR document
// list, count tiles that double as filters, and the "shown N of M" line. Display only.

/** Rows rendered on screen per report; the download always holds every row. */
export const REPORT_TABLE_LIMIT = 200;

/** Message key (reports.*) of each report's title. */
export const REPORT_TITLE_KEY = {
  status: "documentStatus",
  completeness: "completeness",
  overdue: "overdueValidations",
  progress: "goalProgress",
} as const satisfies Record<ReportKind, string>;

export const CELL = "border-b border-line px-3 py-3 align-top";
export const HEAD =
  "border-b border-line-strong px-3 py-2 text-left text-xs font-semibold tracking-[0.06em] text-ink-soft uppercase";
export const NUMBER_HEAD = `${HEAD} text-right`;
export const NUMBER_CELL = `${CELL} text-right tabular-nums`;
export const ROW = "transition-colors duration-150 hover:bg-canvas motion-reduce:transition-none";

/**
 * A horizontally scrollable table frame: wide tables scroll inside it, never the page. The frame is
 * a focusable, named region so keyboard users can scroll it too (WCAG 2.1.1).
 */
export function TableFrame({ caption, minWidth, children }: { caption: string; minWidth: string; children: ReactNode }) {
  return (
    <div
      role="region"
      aria-label={caption}
      tabIndex={0}
      className="mt-3 overflow-x-auto rounded-2xl border border-line bg-surface focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <table className={`w-full ${minWidth} border-collapse text-sm`}>
        <caption className="sr-only">{caption}</caption>
        {children}
      </table>
    </div>
  );
}

/** Row header: name, then AMEI under it. */
export function PersonHeader({ person }: { person: PersonRef }) {
  return (
    <th scope="row" className={`${CELL} text-left font-normal`}>
      <span className="block font-semibold text-ink">{person.name}</span>
      <span className="block text-ink-soft tabular-nums">{person.amei}</span>
    </th>
  );
}

/** Department and location, stacked; empty values are left out. */
export function PlaceCell({ department, location }: { department: string | null; location: string | null }) {
  return (
    <td className={`${CELL} text-ink`}>
      {department && <span className="block">{department}</span>}
      {location && <span className="block text-ink-soft">{location}</span>}
    </td>
  );
}

type CountTileProps = {
  href: string;
  label: string;
  count: number;
  isActive: boolean;
  /** What selecting does, for screen readers only ("Pokaż tylko te osoby"). */
  hint: string;
};

/**
 * A count that is also a filter link; the selected one is marked for sight and screen readers. The
 * visible text stays the accessible name (WCAG 2.5.3); the hint is appended, never replaces it.
 */
export function CountTile({ href, label, count, isActive, hint }: CountTileProps) {
  return (
    <li>
      <Link
        href={href}
        scroll={false}
        aria-current={isActive ? "true" : undefined}
        className={`flex h-full min-h-11 flex-col justify-between gap-1 rounded-2xl border p-4 transition duration-200 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none ${
          isActive ? "border-accent bg-canvas ring-1 ring-accent" : "border-line bg-surface hover:border-accent"
        }`}
      >
        <span className="text-2xl font-semibold text-ink tabular-nums">{count}</span>
        <span className={`text-sm font-semibold ${isActive ? "text-accent" : "text-ink-soft"}`}>{label}</span>
        <span className="sr-only">{hint}</span>
      </Link>
    </li>
  );
}

export function CountTiles({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul aria-label={label} className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
      {children}
    </ul>
  );
}

/** "Shown N of M" when the screen list was cut; otherwise the number of people. */
export function ResultCount({ shown, total, text }: { shown: number; total: number; text: { shownOf: string; count: string } }) {
  return (
    <p role="status" className="mt-6 text-sm font-semibold text-ink-soft tabular-nums">
      {shown < total ? text.shownOf : text.count}
    </p>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="mt-3 rounded-2xl border border-dashed border-line-strong p-6 text-ink-soft">{children}</p>;
}
