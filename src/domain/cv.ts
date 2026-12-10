import { z } from "zod";
import { parseIsoDate } from "@/domain/calendar-date";
import { textField } from "@/domain/performance-goal";

// CV (card v2-21, NEXT-04; plan v2 D14/D15): the rules shared by the editor and the server.
// Client-safe (zod only). ONE schema per section for the form's pre-check and the server's parse;
// issue messages are error codes the form translates.
//
// - Header: address, phone, summary - all optional. Full name, e-mail, position, department and
//   manager come from the import (employee row) and are never written here.
// - Seven ordered lists (M2): professional experience, non-professional activities, languages,
//   academic background, executive education, key achievements, management experience.
// - Dates are ISO calendar days ("YYYY-MM-DD"); where a range has both ends, from <= to.
// - Text is trimmed, length-capped (named constants below), NUL and lone surrogates refused
//   (textField in performance-goal.ts).
// - Native language (M2 "Please specify your native language"): EXACTLY one language with level
//   NATIVE. Saving never enforces it (people fill the list in any order); the page shows it as a
//   warning and "Mark CV as complete" refuses while it is broken (nativeLanguageIssue).

export const CV_SECTIONS = [
  "experience",
  "activity",
  "language",
  "education",
  "executiveEducation",
  "achievement",
  "managementExperience",
] as const;
export type CvSection = (typeof CV_SECTIONS)[number];

export const isCvSection = (value: unknown): value is CvSection =>
  typeof value === "string" && (CV_SECTIONS as readonly string[]).includes(value);

/** Names, titles, companies, schools, places. */
export const CV_SHORT_TEXT_MAX_LENGTH = 200;
/** Descriptions. */
export const CV_LONG_TEXT_MAX_LENGTH = 2000;
export const CV_ADDRESS_MAX_LENGTH = 300;
export const CV_PHONE_MAX_LENGTH = 40;
/** A phone number needs at least this many digits (shortest internal numbers). */
export const CV_PHONE_MIN_DIGITS = 6;
export const CV_SUMMARY_MAX_LENGTH = 2000;
/** Year fields (executive education, achievements); mirrors the database CHECKs. */
export const CV_YEAR_MIN = 1900;
export const CV_YEAR_MAX = 2100;
/** Management experience team size; mirrors cv_management_experience_team_size_check. */
export const CV_TEAM_SIZE_MAX = 100_000;
/** Entries per section: a CV is a summary, and a cap bounds every list query and page. */
export const CV_MAX_ENTRIES_PER_SECTION = 30;

/** CEFR levels plus NATIVE; mirrors cv_language_level_check. */
export const CV_LANGUAGE_LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2", "NATIVE"] as const;
export type CvLanguageLevel = (typeof CV_LANGUAGE_LEVELS)[number];
export const NATIVE_LEVEL: CvLanguageLevel = "NATIVE";

export const CV_ERROR_CODES = [
  "INVALID_INPUT",
  "REQUIRED",
  "TEXT_TOO_LONG",
  "DATE_INVALID",
  "END_BEFORE_START",
  "END_REQUIRED",
  "CURRENT_WITH_END",
  "YEAR_INVALID",
  "LEVEL_INVALID",
  "TEAM_SIZE_INVALID",
  "PHONE_INVALID",
] as const;
export type CvInputErrorCode = (typeof CV_ERROR_CODES)[number];

const isInputCode = (value: string): value is CvInputErrorCode => (CV_ERROR_CODES as readonly string[]).includes(value);

/** One issue per field; field null = the payload as a whole. */
export interface CvFieldIssue {
  field: string | null;
  code: CvInputErrorCode;
}

// ---------------------------------------------------------------------------
// Field kinds and the per-section field list (drives the generic entry form)
// ---------------------------------------------------------------------------

export type CvFieldKind = "text" | "longText" | "date" | "year" | "teamSize" | "level" | "current";

export interface CvFieldSpec {
  name: string;
  kind: CvFieldKind;
  required: boolean;
}

const f = (name: string, kind: CvFieldKind, required = false): CvFieldSpec => ({ name, kind, required });

/** The fields of each section, in form order. The schemas below accept exactly these keys. */
export const CV_FIELD_SPECS: Readonly<Record<CvSection, readonly CvFieldSpec[]>> = {
  experience: [
    f("company", "text", true),
    f("position", "text", true),
    f("location", "text"),
    f("fromDate", "date", true),
    f("toDate", "date"),
    f("isCurrent", "current"),
    f("description", "longText"),
  ],
  activity: [f("title", "text", true), f("fromDate", "date"), f("toDate", "date"), f("description", "longText")],
  language: [f("language", "text", true), f("level", "level", true)],
  education: [f("school", "text", true), f("degree", "text"), f("field", "text"), f("fromDate", "date"), f("toDate", "date")],
  executiveEducation: [f("programme", "text", true), f("institution", "text"), f("year", "year")],
  achievement: [f("title", "text", true), f("year", "year"), f("description", "longText")],
  managementExperience: [
    f("role", "text", true),
    f("teamSize", "teamSize"),
    f("fromDate", "date"),
    f("toDate", "date"),
    f("description", "longText"),
  ],
};

/** The field that names an entry in lists and in the row buttons' accessible names. */
export const CV_TITLE_FIELD: Readonly<Record<CvSection, string>> = {
  experience: "company",
  activity: "title",
  language: "language",
  education: "school",
  executiveEducation: "programme",
  achievement: "title",
  managementExperience: "role",
};

// ---------------------------------------------------------------------------
// Field schemas
// ---------------------------------------------------------------------------

const optionalText = (maxLength: number) => textField(maxLength);
const requiredText = (maxLength: number) => textField(maxLength).pipe(z.string({ error: "REQUIRED" }));

const optionalDate = z
  .string({ error: "DATE_INVALID" })
  .trim()
  .refine((value) => value === "" || parseIsoDate(value) !== null, { error: "DATE_INVALID" })
  .nullish()
  .transform((value) => (value ? value : null));
const requiredDate = optionalDate.pipe(z.string({ error: "REQUIRED" }));

const wholeNumber = (min: number, max: number, code: CvInputErrorCode) =>
  z
    .number({ error: code })
    .int({ error: code })
    .min(min, { error: code })
    .max(max, { error: code })
    .nullish()
    .transform((value) => value ?? null);

const yearField = wholeNumber(CV_YEAR_MIN, CV_YEAR_MAX, "YEAR_INVALID");
const teamSizeField = wholeNumber(1, CV_TEAM_SIZE_MAX, "TEAM_SIZE_INVALID");

const isBlank = (value: unknown): boolean => value === undefined || value === null || value === "";
const levelField = z.enum(CV_LANGUAGE_LEVELS, { error: (issue) => (isBlank(issue.input) ? "REQUIRED" : "LEVEL_INVALID") });

const countDigits = (value: string): number => value.replace(/\D/g, "").length;
const PHONE_PATTERN = /^\+?[0-9 ()./-]+$/;

const phoneField = textField(CV_PHONE_MAX_LENGTH).refine(
  (value) => value === null || (PHONE_PATTERN.test(value) && countDigits(value) >= CV_PHONE_MIN_DIGITS),
  { error: "PHONE_INVALID" },
);

/** ISO dates compare correctly as strings. */
function checkRange(ctx: z.RefinementCtx, fromDate: string | null, toDate: string | null): void {
  if (fromDate !== null && toDate !== null && toDate < fromDate) {
    ctx.addIssue({ code: "custom", path: ["toDate"], message: "END_BEFORE_START" });
  }
}

// ---------------------------------------------------------------------------
// Section schemas (strict: unknown keys such as employeeId or sortOrder are refused)
// ---------------------------------------------------------------------------

const SHORT = CV_SHORT_TEXT_MAX_LENGTH;
const LONG = CV_LONG_TEXT_MAX_LENGTH;

const experienceSchema = z
  .object({
    company: requiredText(SHORT),
    position: requiredText(SHORT),
    location: optionalText(SHORT),
    fromDate: requiredDate,
    toDate: optionalDate,
    isCurrent: z.boolean({ error: "INVALID_INPUT" }).default(false),
    description: optionalText(LONG),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.isCurrent && entry.toDate !== null) {
      ctx.addIssue({ code: "custom", path: ["toDate"], message: "CURRENT_WITH_END" });
    } else if (!entry.isCurrent && entry.toDate === null) {
      ctx.addIssue({ code: "custom", path: ["toDate"], message: "END_REQUIRED" });
    }
    checkRange(ctx, entry.fromDate, entry.toDate);
  });

const activitySchema = z
  .object({ title: requiredText(SHORT), description: optionalText(LONG), fromDate: optionalDate, toDate: optionalDate })
  .strict()
  .superRefine((entry, ctx) => checkRange(ctx, entry.fromDate, entry.toDate));

const languageSchema = z.object({ language: requiredText(SHORT), level: levelField }).strict();

const educationSchema = z
  .object({
    school: requiredText(SHORT),
    degree: optionalText(SHORT),
    field: optionalText(SHORT),
    fromDate: optionalDate,
    toDate: optionalDate,
  })
  .strict()
  .superRefine((entry, ctx) => checkRange(ctx, entry.fromDate, entry.toDate));

const executiveEducationSchema = z
  .object({ programme: requiredText(SHORT), institution: optionalText(SHORT), year: yearField })
  .strict();

const achievementSchema = z
  .object({ title: requiredText(SHORT), description: optionalText(LONG), year: yearField })
  .strict();

const managementExperienceSchema = z
  .object({
    role: requiredText(SHORT),
    teamSize: teamSizeField,
    fromDate: optionalDate,
    toDate: optionalDate,
    description: optionalText(LONG),
  })
  .strict()
  .superRefine((entry, ctx) => checkRange(ctx, entry.fromDate, entry.toDate));

export const CV_ENTRY_SCHEMAS = {
  experience: experienceSchema,
  activity: activitySchema,
  language: languageSchema,
  education: educationSchema,
  executiveEducation: executiveEducationSchema,
  achievement: achievementSchema,
  managementExperience: managementExperienceSchema,
} as const satisfies Record<CvSection, z.ZodType>;

export type CvEntryData<S extends CvSection = CvSection> = z.output<(typeof CV_ENTRY_SCHEMAS)[S]>;

/** A stored or typed value of one field: what the form edits and the page shows. */
export type CvValue = string | number | boolean | null;
export type CvEntryValues = Readonly<Record<string, CvValue>>;

export const cvHeaderSchema = z
  .object({
    address: optionalText(CV_ADDRESS_MAX_LENGTH),
    phone: phoneField,
    summary: optionalText(CV_SUMMARY_MAX_LENGTH),
  })
  .strict();
export type CvHeaderData = z.output<typeof cvHeaderSchema>;
export const CV_HEADER_FIELDS = ["address", "phone", "summary"] as const satisfies readonly (keyof CvHeaderData)[];

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** One issue per field (the first), with codes the form translates; unknown messages = INVALID_INPUT. */
export function cvIssues(error: z.ZodError): CvFieldIssue[] {
  const seen = new Set<string>();
  const issues: CvFieldIssue[] = [];
  for (const issue of error.issues) {
    const key = issue.path[0];
    const field = typeof key === "string" ? key : null;
    const code = isInputCode(issue.message) ? issue.message : "INVALID_INPUT";
    const slot = field ?? "_form";
    if (seen.has(slot)) continue;
    seen.add(slot);
    issues.push({ field, code });
  }
  return issues;
}

export type CvParseResult<T> = { ok: true; data: T } | { ok: false; issues: CvFieldIssue[] };

export function parseCvEntry<S extends CvSection>(section: S, input: unknown): CvParseResult<CvEntryData<S>> {
  const parsed = CV_ENTRY_SCHEMAS[section].safeParse(input);
  return parsed.success
    ? { ok: true, data: parsed.data as CvEntryData<S> }
    : { ok: false, issues: cvIssues(parsed.error) };
}

export function parseCvHeader(input: unknown): CvParseResult<CvHeaderData> {
  const parsed = cvHeaderSchema.safeParse(input);
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, issues: cvIssues(parsed.error) };
}

// ---------------------------------------------------------------------------
// Completion rule (M2)
// ---------------------------------------------------------------------------

export type NativeLanguageIssue = "NATIVE_MISSING" | "NATIVE_MULTIPLE";

/** Null when exactly one language is NATIVE; otherwise what is wrong. */
export function nativeLanguageIssue(languages: readonly { level: CvValue }[]): NativeLanguageIssue | null {
  const natives = languages.filter((language) => language.level === NATIVE_LEVEL).length;
  if (natives === 0) return "NATIVE_MISSING";
  return natives > 1 ? "NATIVE_MULTIPLE" : null;
}
