import { useTranslations } from "next-intl";
import {
  CV_FIELD_SPECS,
  CV_MAX_ENTRIES_PER_SECTION,
  CV_PHONE_MIN_DIGITS,
  CV_TEAM_SIZE_MAX,
  CV_YEAR_MAX,
  CV_YEAR_MIN,
  type CvEntryValues,
  type CvSection,
  type CvValue,
} from "@/domain/cv";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/i18n/format";
import type { CvActionErrorCode, CvActionResult } from "./actions";

// Client-safe helpers of the CV editor (v2-21): what the form edits (strings and a checkbox), the
// payload it sends (the shapes src/domain/cv.ts parses), labels and the read-only entry summary.

export type CvFormState = Readonly<Record<string, string | boolean>>;

/** Stored values -> form controls: null becomes "", numbers become text, the checkbox a boolean. */
export function toFormState(section: CvSection, values: CvEntryValues | null): CvFormState {
  const state: Record<string, string | boolean> = {};
  for (const spec of CV_FIELD_SPECS[section]) {
    const value = values?.[spec.name] ?? null;
    state[spec.name] = spec.kind === "current" ? value === true : value === null ? "" : String(value);
  }
  return state;
}

/** Form controls -> payload. A number field left empty is null; anything else not a number fails the schema. */
export function toPayload(section: CvSection, state: CvFormState): Record<string, CvValue> {
  const payload: Record<string, CvValue> = {};
  for (const spec of CV_FIELD_SPECS[section]) {
    const value = state[spec.name];
    if (spec.kind === "current") {
      payload[spec.name] = value === true;
    } else if (spec.kind === "year" || spec.kind === "teamSize") {
      const text = typeof value === "string" ? value.trim() : "";
      payload[spec.name] = text === "" ? null : Number(text);
    } else {
      payload[spec.name] = typeof value === "string" ? value : null;
    }
  }
  // A current job has no end date: the form disables the field, the payload drops what it held.
  if (section === "experience" && payload.isCurrent === true) payload.toDate = null;
  return payload;
}

type FieldLabelKey = Parameters<ReturnType<typeof useTranslations<"cv.fields">>>[0];

/** Label of a field; "title" is named per section (only activity and achievement have one). */
export function useFieldLabel(): (section: CvSection, name: string) => string {
  const t = useTranslations("cv.fields");
  // The names come from CV_FIELD_SPECS; src/i18n/messages.test.ts checks every one has a label.
  return (section, name) => t((name === "title" ? `${section}Title` : name) as FieldLabelKey);
}

/**
 * Calls a Server Action and turns a rejected call (network drop, a deploy in between, an expired
 * session) into an inline FAILED result: the page stays and the typed values are kept, instead of
 * the error boundary replacing the whole editor. The cause is logged for diagnosis.
 */
export async function settle(call: () => Promise<CvActionResult>): Promise<CvActionResult> {
  try {
    return await call();
  } catch (error: unknown) {
    console.error("[cv] action call failed", error);
    return { ok: false, code: "FAILED", issues: [] };
  }
}

/** Translated error text with the limits it quotes. */
export function useCvErrorText(): (code: CvActionErrorCode) => string {
  const t = useTranslations("cv.errors");
  return (code) =>
    t(code, {
      min: code === "PHONE_INVALID" ? CV_PHONE_MIN_DIGITS : CV_YEAR_MIN,
      max: code === "TEAM_SIZE_INVALID" ? CV_TEAM_SIZE_MAX : code === "SECTION_FULL" ? CV_MAX_ENTRIES_PER_SECTION : CV_YEAR_MAX,
    });
}

/** A stored calendar day ("2020-01-31") in the language's one date format (NFR-06). */
export const formatDay = (iso: string, locale: Locale): string => formatDate(new Date(`${iso}T00:00:00.000Z`), locale);

const asText = (value: CvValue | undefined): string | null =>
  value === null || value === undefined || value === "" ? null : String(value);

/** "01.02.2020 – obecnie" / "– 30.06.2023" / null when the entry has no dates. */
export function formatPeriod(values: CvEntryValues, locale: Locale, presentLabel: string): string | null {
  const from = asText(values.fromDate);
  const to = asText(values.toDate);
  const isCurrent = values.isCurrent === true;
  if (!from && !to && !isCurrent) return null;
  const fromText = from ? formatDay(from, locale) : "";
  const toText = isCurrent ? presentLabel : to ? formatDay(to, locale) : "";
  return `${fromText} – ${toText}`.trim();
}
