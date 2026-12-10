import Link from "next/link";
import type { DocumentStatus } from "@/generated/prisma/enums";
import { CompassIcon, DocumentIcon } from "@/components/shell/icons";
import { DOCUMENT_STATUS_TONE as STATUS_TONE } from "@/components/workflow/status-tone";

// HOME-13: tiles of the "Dashboard" tab (id gedpCycle). "Continuous feedback" and "My potential" are LATER.

type Props = {
  labelledBy: string;
  heading: string;
  goalCentreLabel: string;
  documentLabel: string;
  /** null = the person has no document for this year yet. */
  documentStatus: DocumentStatus | null;
  documentStatusText: string;
};

const TILE =
  "relative flex h-full min-h-36 flex-col justify-between gap-4 overflow-hidden rounded-2xl border p-4 sm:min-h-40 sm:p-5";

/** The light (surface) tile link, shared with the "Moje informacje" tiles (v2-20). */
export const SURFACE_TILE = `${TILE} border-line bg-surface text-ink shadow-panel transition-[translate,box-shadow,border-color] duration-200 hover:-translate-y-0.5 hover:border-accent/40 hover:shadow-card focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent active:translate-y-0 motion-reduce:transition-none motion-reduce:hover:translate-y-0`;

/** The icon badge of a surface tile. */
export const SURFACE_TILE_ICON = "flex size-11 items-center justify-center rounded-xl bg-canvas text-accent ring-1 ring-line";

export function HomeTiles({
  labelledBy,
  heading,
  goalCentreLabel,
  documentLabel,
  documentStatus,
  documentStatusText,
}: Props) {
  return (
    <section aria-labelledby={labelledBy} className="mt-8">
      <h2 id={labelledBy} className="sr-only">
        {heading}
      </h2>
      <ul className="grid grid-cols-2 gap-4 sm:max-w-xl">
        <li>
          {/* G1-01: opens the Goal Centre of the year chosen in the header. */}
          <Link
            href="/goal-centre"
            className={`${TILE} border-transparent bg-(image:--am-gradient) text-on-brand shadow-panel transition-[translate,box-shadow] duration-200 hover:-translate-y-0.5 hover:shadow-card focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent active:translate-y-0 motion-reduce:transition-none motion-reduce:hover:translate-y-0`}
          >
            <span
              aria-hidden="true"
              className="flex size-11 items-center justify-center rounded-xl bg-on-brand/15 ring-1 ring-on-brand/30"
            >
              <CompassIcon className="size-6" />
            </span>
            <span className="text-lg leading-tight font-semibold">{goalCentreLabel}</span>
          </Link>
        </li>
        <li>
          {/* v2-18: opens the document page of the year chosen in the header; the status stays a small chip. */}
          <Link href="/document" className={SURFACE_TILE}>
            <span aria-hidden="true" className={SURFACE_TILE_ICON}>
              <DocumentIcon className="size-6" />
            </span>
            <span className="flex flex-col items-start gap-1.5">
              <span className="text-lg leading-tight font-semibold">{documentLabel}</span>
              <span
                className={`rounded-md border px-2 py-px text-xs leading-snug font-semibold ${STATUS_TONE[documentStatus ?? "NONE"]}`}
              >
                {documentStatusText}
              </span>
            </span>
          </Link>
        </li>
      </ul>
    </section>
  );
}
