import type { CalendarDay } from "@/domain/calendar-date";

// Audit log viewer (HR-09): the pure, client-safe part. The change-type vocabulary of the filter,
// the before/after diff of one entry, value previews and company-time day boundaries. Queries live
// in src/server/audit-log.ts; nothing here touches the database.

/** "entity" (every change of that kind) or "entity:action" (one change type). */
export interface ChangeTypeFilter {
  entity: string;
  action: string | null;
}

const CHANGE_TYPE_PATTERN = /^([a-z][a-z0-9_]{0,99})(?::([A-Z][A-Z0-9_]{0,99}))?$/;

/** Null for anything that is not a well-formed change type (the filter then matches nothing). */
export function parseChangeType(value: string): ChangeTypeFilter | null {
  const match = CHANGE_TYPE_PATTERN.exec(value);
  if (!match?.[1]) return null;
  return { entity: match[1], action: match[2] ?? null };
}

export function changeTypeValue(entity: string, action?: string | null): string {
  return action ? `${entity}:${action}` : entity;
}

// ---------------------------------------------------------------------------
// Before / after diff
// ---------------------------------------------------------------------------

export interface AuditDiffRow {
  /** Top-level field name; "" when a snapshot is not an object (the whole value is one row). */
  key: string;
  /** undefined = the field is absent from that snapshot. */
  before: unknown;
  after: unknown;
  changed: boolean;
}

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * One row per top-level field, in the order the fields first appear (before, then fields only
 * `after` has). Nested values are compared as a whole. Either snapshot may be null (a create has
 * no before, a delete no after): then every field counts as changed. When both exist, a field only
 * one side records is context (writers store partial snapshots, e.g. only the edited field before
 * and the full row after), so only fields present on both sides and different count as changed.
 */
export function diffSnapshots(before: unknown, after: unknown): AuditDiffRow[] {
  const beforeIsMissing = before === null || before === undefined;
  const afterIsMissing = after === null || after === undefined;
  if (beforeIsMissing && afterIsMissing) return [];
  const beforeOk = beforeIsMissing || isRecord(before);
  const afterOk = afterIsMissing || isRecord(after);
  if (!beforeOk || !afterOk) {
    return [{ key: "", before: before ?? undefined, after: after ?? undefined, changed: !sameValue(before, after) }];
  }
  const b: JsonRecord = isRecord(before) ? before : {};
  const a: JsonRecord = isRecord(after) ? after : {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])];
  return keys.map((key) => {
    const [beforeValue, afterValue] = [b[key], a[key]];
    const onBothSides = Object.hasOwn(b, key) && Object.hasOwn(a, key);
    const changed = beforeIsMissing || afterIsMissing ? true : onBothSides && !sameValue(beforeValue, afterValue);
    return { key, before: beforeValue, after: afterValue, changed };
  });
}

// ---------------------------------------------------------------------------
// Value preview
// ---------------------------------------------------------------------------

/** A data export lists every exported AMEI; the viewer shows the first few and the count of the rest. */
export const MAX_PREVIEW_ITEMS = 20;
/** Long free text (goal descriptions, announcements) is cut in the list view. */
export const MAX_PREVIEW_CHARS = 600;

export interface ValuePreview {
  /** null = absent or SQL/JSON null. */
  text: string | null;
  /** Array items left out of the preview. */
  hiddenItems: number;
  /** The text was cut at MAX_PREVIEW_CHARS. */
  truncated: boolean;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value) ?? String(value);
}

/** Text shown for one value. Big arrays are sliced BEFORE serialising, so a huge export row stays cheap. */
export function previewValue(value: unknown): ValuePreview {
  if (value === null || value === undefined) return { text: null, hiddenItems: 0, truncated: false };
  const isLongArray = Array.isArray(value) && value.length > MAX_PREVIEW_ITEMS;
  const shown = isLongArray ? value.slice(0, MAX_PREVIEW_ITEMS) : value;
  const hiddenItems = isLongArray ? value.length - MAX_PREVIEW_ITEMS : 0;
  const text = stringify(shown);
  if (text.length <= MAX_PREVIEW_CHARS) return { text, hiddenItems, truncated: false };
  return { text: `${text.slice(0, MAX_PREVIEW_CHARS)}…`, hiddenItems, truncated: true };
}

// ---------------------------------------------------------------------------
// Day boundaries in company time
// ---------------------------------------------------------------------------

const MS_PER_DAY = 86_400_000;

/** Offset of `timeZone` from UTC at `instant`, in ms (Warsaw: +1 h in winter, +2 h in summer). */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value);
  const wallClockAsUtc = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return wallClockAsUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The instant a calendar day starts in `timeZone` (DST-safe: the offset is re-read at the result). */
export function startOfZonedDay(day: CalendarDay, timeZone: string): Date {
  const naive = Date.UTC(day.year, day.month - 1, day.day);
  const firstGuess = naive - zoneOffsetMs(new Date(naive), timeZone);
  return new Date(naive - zoneOffsetMs(new Date(firstGuess), timeZone));
}

/** The instant the NEXT day starts: the exclusive upper bound of a range that ends on `day`. */
export function endOfZonedDay(day: CalendarDay, timeZone: string): Date {
  const next = new Date(Date.UTC(day.year, day.month - 1, day.day) + MS_PER_DAY);
  return startOfZonedDay(
    { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() },
    timeZone,
  );
}
