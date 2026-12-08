"use client";

import { useEffect } from "react";

/**
 * v2-08: /goal-centre#performance-goals (where the old section URLs redirect) streams its sections
 * in after the Suspense fallback, so the browser's own jump to the anchor finds nothing. Rendered
 * after the sections, this repeats the jump once they are on the page. Instant, like the browser's.
 */
export function ScrollToHash() {
  useEffect(() => {
    const id = sectionIdFromHash(window.location.hash);
    if (id) document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, []);
  return null;
}

/** The anchor's id; null when there is none or it is malformed (the URL is user input). */
function sectionIdFromHash(hash: string): string | null {
  try {
    return decodeURIComponent(hash.slice(1)) || null;
  } catch {
    return null;
  }
}
