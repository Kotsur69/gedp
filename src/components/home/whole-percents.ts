// Pure percentage helpers for the home statistics legend (RPT-10). Kept out of the "use client"
// component module so server code and tests can import them as plain functions.

const FULL_PERCENT = 100;

/**
 * Whole-number percentages that always add up to 100 (largest remainder method), so a legend
 * never shows 99% or 101%. All zeros when the total is not positive.
 */
export function toWholePercents(values: readonly number[], total: number): number[] {
  if (total <= 0) return values.map(() => 0);
  const exact = values.map((value) => (value / total) * FULL_PERCENT);
  const floors = exact.map(Math.floor);
  const missing = FULL_PERCENT - floors.reduce((sum, value) => sum + value, 0);
  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .toSorted((a, b) => b.remainder - a.remainder);
  const bumped = new Set(byRemainder.slice(0, Math.max(0, missing)).map((entry) => entry.index));
  return floors.map((value, index) => (bumped.has(index) ? value + 1 : value));
}

/** "<1%" for a non-empty bucket that rounds to 0, so a visible slice never reads as nothing. */
export function formatPercent(value: number, percent: number): string {
  return value > 0 && percent === 0 ? "<1%" : `${percent}%`;
}
