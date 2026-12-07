import type { ReactNode } from "react";
import { BrandLogo } from "@/components/brand-logo";

// Branded card for the 404 / 403 / 500 pages. Plain and synchronous on purpose: the server
// boundaries (not-found, forbidden) and the client error boundaries (error, global-error) share it,
// so it reads no request data and no translations itself. Styling comes only from theme tokens in
// globals.css (an external stylesheet), so it renders under the nonce CSP in both themes.

type StatusCardProps = {
  /** HTTP status shown as the large gradient figure ("404"). */
  code: string;
  title: string;
  description: string;
  /** Top-right slot, e.g. the language switch (server pages only). */
  aside?: ReactNode;
  /** Actions: one primary, at most one secondary. */
  children: ReactNode;
  /** Small print under the actions, e.g. the error reference. */
  footnote?: ReactNode;
  /** Moves focus to the title when the card replaces content in place (client error boundaries). */
  focusTitle?: boolean;
};

const ACTION_BASE =
  "inline-flex min-h-11 cursor-pointer items-center justify-center rounded-xl px-5 font-semibold tracking-[0.04em] transition duration-200 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none";

/** Gradient call to action (the one primary action of the page). */
export const PRIMARY_ACTION = `${ACTION_BASE} bg-(image:--am-gradient) text-on-brand hover:opacity-90`;

/** Outlined secondary action. */
export const SECONDARY_ACTION = `${ACTION_BASE} border border-line-strong bg-surface text-accent hover:border-accent`;

export function StatusCard({ code, title, description, aside, children, footnote, focusTitle }: StatusCardProps) {
  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <div className="w-full max-w-md rounded-3xl border border-surface/90 bg-surface/75 p-8 shadow-card backdrop-blur-xl">
        <header className="flex items-start justify-between gap-4">
          <BrandLogo className="h-[60px] w-auto" />
          {aside}
        </header>
        <p
          aria-hidden="true"
          className="mt-10 inline-block bg-(image:--heading-gradient) bg-clip-text text-7xl leading-none font-semibold tracking-tight text-transparent tabular-nums forced-colors:bg-none forced-colors:text-[CanvasText]"
        >
          {code}
        </p>
        <h1
          id="status-title"
          tabIndex={focusTitle ? -1 : undefined}
          // Only for the in-place error swap, where focus would otherwise stay on the dead content.
          autoFocus={focusTitle}
          className="mt-5 text-2xl font-semibold text-ink outline-none"
        >
          {title}
        </h1>
        <p className="mt-2 leading-relaxed text-ink-soft">{description}</p>
        <div className="mt-8 flex flex-wrap gap-3">{children}</div>
        {footnote ? <p className="mt-6 text-xs text-ink-soft">{footnote}</p> : null}
      </div>
    </main>
  );
}
