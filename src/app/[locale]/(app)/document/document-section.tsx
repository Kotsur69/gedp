import type { ReactNode } from "react";
import { ChevronDownIcon } from "@/components/shell/icons";

// v2-18 building blocks of the document page: one accordion section per part (M4), and the label /
// value pairs and chips inside it. Native <details>/<summary>: keyboard and screen-reader support
// without client JS, and print-button.tsx opens every section before printing. Server-renderable.

type SectionProps = {
  /** Id of the section's heading; the section is named by it. */
  headingId: string;
  title: string;
  /** Short facts next to the title (e.g. "3 goals"), visible while the section is closed. */
  meta?: string;
  isOpen?: boolean;
  /** Print: start this section on a new sheet. */
  breaksPage?: boolean;
  children: ReactNode;
};

export function DocumentSection({ headingId, title, meta, isOpen = false, breaksPage = false, children }: SectionProps) {
  return (
    <details
      open={isOpen}
      data-print-expand
      aria-labelledby={headingId}
      className={`document-section group/section rounded-3xl border border-surface/90 bg-surface/75 shadow-card backdrop-blur-xl ${
        breaksPage ? "print:break-before-page" : ""
      }`}
    >
      <summary className="flex min-h-16 cursor-pointer list-none items-center justify-between gap-4 rounded-3xl px-6 py-4 transition-colors duration-200 hover:bg-surface/60 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none sm:px-8 [&::-webkit-details-marker]:hidden">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id={headingId} className="text-xl font-semibold break-words text-ink sm:text-2xl">
            {title}
          </h2>
          {meta && <span className="text-sm font-semibold text-ink-soft tabular-nums">{meta}</span>}
        </div>
        <ChevronDownIcon className="size-5 shrink-0 text-ink-soft transition-transform duration-200 group-open/section:rotate-180 motion-reduce:transition-none print:hidden" />
      </summary>
      <div className="border-t border-line px-6 pt-5 pb-6 sm:px-8 sm:pb-8">{children}</div>
    </details>
  );
}

/** A grid of label / value pairs; labels above values so long values wrap cleanly on paper too. */
export function Fields({ children, columns = 3 }: { children: ReactNode; columns?: 2 | 3 }) {
  const grid = columns === 3 ? "sm:grid-cols-2 lg:grid-cols-3" : "sm:grid-cols-2";
  return <dl className={`mt-3 grid gap-x-6 gap-y-3 text-sm ${grid} print:grid-cols-3`}>{children}</dl>;
}

export function Field({ label, isWide = false, children }: { label: string; isWide?: boolean; children: ReactNode }) {
  return (
    <div className={`min-w-0 ${isWide ? "sm:col-span-full print:col-span-full" : ""}`}>
      <dt className="text-xs font-semibold tracking-wide text-ink-soft uppercase">{label}</dt>
      <dd className="mt-0.5 break-words whitespace-pre-line text-ink">{children}</dd>
    </div>
  );
}

/** One goal: a card on screen, a framed block that never splits across sheets on paper. */
export function GoalCard({ children, isMuted = false }: { children: ReactNode; isMuted?: boolean }) {
  return (
    <article
      className={`rounded-2xl border border-line bg-surface p-4 break-inside-avoid sm:p-5 ${isMuted ? "opacity-75 print:opacity-100" : ""}`}
    >
      {children}
    </article>
  );
}

/** Title on the left, chips on the right. */
export function GoalHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <h3 className="min-w-0 font-semibold break-words text-ink">{title}</h3>
      {children && <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>}
    </div>
  );
}

export type ChipTone = "accent" | "muted" | "notice";

const CHIP_TONE: Readonly<Record<ChipTone, string>> = {
  accent: "border-accent/50 text-accent",
  muted: "border-line-strong text-ink-soft",
  notice: "border-brand-orange/60 bg-notice-surface text-notice",
};

/** The text carries the meaning; the tone only supports it (and is dropped on paper). */
export function Chip({ text, tone = "muted", children }: { text: string; tone?: ChipTone; children?: ReactNode }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-xs font-semibold ${CHIP_TONE[tone]}`}>
      {children}
      {text}
    </span>
  );
}

/** Cancelled goals of a part, collapsed under the active ones (opened for printing). */
export function CancelledGoals({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details data-print-expand className="group/cancelled mt-4 rounded-2xl border border-dashed border-line-strong">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-2xl px-4 py-2 text-sm font-semibold text-ink-soft transition-colors duration-200 hover:text-accent focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none [&::-webkit-details-marker]:hidden">
        {summary}
        <ChevronDownIcon className="size-4 shrink-0 transition-transform duration-200 group-open/cancelled:rotate-180 motion-reduce:transition-none print:hidden" />
      </summary>
      <div className="space-y-3 px-4 pb-4">{children}</div>
    </details>
  );
}
