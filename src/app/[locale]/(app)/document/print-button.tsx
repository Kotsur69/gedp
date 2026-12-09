"use client";

import { useEffect } from "react";
import { PrinterIcon } from "@/components/shell/icons";

// v2-18: "Drukuj / Zapisz jako PDF" = the browser's own print dialog (Chrome and Edge offer "Save
// as PDF" there), so no PDF library. Every section must be on paper, also the collapsed ones and
// also when the person presses Ctrl+P instead of the button: `beforeprint` opens them all and
// `afterprint` closes again the ones that were closed. globals.css shows a closed section's content
// under print as well, for browsers that lay out the page before the event has run.

/** Sections (and the cancelled-goals lists) that must be open on paper. */
const PRINT_EXPAND_SELECTOR = "details[data-print-expand]";

/** Opens every closed section and returns how to close them again. */
function expandForPrint(root: ParentNode): () => void {
  const closed = [...root.querySelectorAll<HTMLDetailsElement>(PRINT_EXPAND_SELECTOR)].filter((details) => !details.open);
  for (const details of closed) details.open = true;
  return () => {
    for (const details of closed) details.open = false;
  };
}

export function PrintButton({ label, hintId }: { label: string; hintId: string }) {
  useEffect(() => {
    let restore: (() => void) | null = null;
    const handleBeforePrint = () => {
      // A second beforeprint without afterprint must not lose the sections to close again.
      restore ??= expandForPrint(document);
    };
    const handleAfterPrint = () => {
      restore?.();
      restore = null;
    };
    window.addEventListener("beforeprint", handleBeforePrint);
    window.addEventListener("afterprint", handleAfterPrint);
    return () => {
      window.removeEventListener("beforeprint", handleBeforePrint);
      window.removeEventListener("afterprint", handleAfterPrint);
    };
  }, []);

  return (
    <button
      type="button"
      onClick={() => window.print()}
      aria-describedby={hintId}
      className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl bg-(image:--am-gradient) px-5 font-semibold text-on-brand shadow-panel transition-[opacity,translate] duration-200 hover:opacity-90 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-accent active:translate-y-px motion-reduce:transition-none print:hidden"
    >
      <PrinterIcon />
      {label}
    </button>
  );
}
