import { z } from "zod";

// Ratings (card v2-19; plan v2 decisions D10-D12): N+1 rates the year's performance 1-5 and the
// potential 1-5, one rating per document, at any time of an open cycle; the employee sees it at once.
// Client-safe (zod only): the rating window and the server share the scales, the comment rules and
// the refusal codes, so the browser and the server refuse the same input.
//
// Scales and comment rules: Mati's scale sheet of 9.12.2026 (replaces the labels of the M6 / M7
// screenshots). "Punkty 1,2 - komentarz obowiązkowy": a rating of 1 or 2 needs a comment, on both
// scales. "Punkty 3,4 - pracownik sklasyfikowany jako HiPo wymaga dodatkowego komentarza": a high
// potential needs a comment too. [ZAŁ] The HiPo rule is read as "potential 3 and up" - the sheet
// names 3 and 4, and leaving out 5 ("Wybitny potencjał") reads as an omission - so every potential
// rating needs a comment. One constant per scale below; open question logged for Mati.

export const RATING_VALUES = [1, 2, 3, 4, 5] as const;
export type RatingValue = (typeof RATING_VALUES)[number];

export const RATING_SCALES = ["performance", "potential"] as const;
export type RatingScale = (typeof RATING_SCALES)[number];

/** Per comment; long enough for a paragraph of feedback, short enough for the printed page. */
export const RATING_COMMENT_MAX_LENGTH = 2000;

/** Ratings that need a comment, per scale (see the header). */
export const COMMENT_REQUIRED_RATINGS: Readonly<Record<RatingScale, readonly RatingValue[]>> = {
  performance: [1, 2],
  potential: [1, 2, 3, 4, 5],
};

export function isRatingCommentRequired(scale: RatingScale, value: RatingValue | null): boolean {
  return value !== null && COMMENT_REQUIRED_RATINGS[scale].includes(value);
}

export const isRatingValue = (value: unknown): value is RatingValue =>
  typeof value === "number" && (RATING_VALUES as readonly number[]).includes(value);

/**
 * Why a rating cannot be saved. Field codes are shown next to the field they name; the rest under
 * the form.
 * - EMPTY: neither rating and no "No rating" - there is nothing to save.
 * - COMMENT_REQUIRED: the rating needs a comment (COMMENT_REQUIRED_RATINGS).
 * - COMMENT_WITHOUT_RATING: a comment for a scale that has no rating.
 * - COMMENT_TOO_LONG: over RATING_COMMENT_MAX_LENGTH.
 */
export const RATING_INPUT_ERROR_CODES = [
  "INVALID_INPUT",
  "EMPTY",
  "COMMENT_REQUIRED",
  "COMMENT_WITHOUT_RATING",
  "COMMENT_TOO_LONG",
] as const;
export type RatingInputErrorCode = (typeof RATING_INPUT_ERROR_CODES)[number];

export type RatingField = "performanceRating" | "performanceComment" | "potentialRating" | "potentialComment";

export interface RatingFieldIssue {
  field: RatingField | null;
  code: RatingInputErrorCode;
}

/** What is stored: comments trimmed, empty ones null; "No rating" clears both ratings and comments. */
export interface RatingData {
  performanceRating: RatingValue | null;
  performanceComment: string | null;
  potentialRating: RatingValue | null;
  potentialComment: string | null;
  noRating: boolean;
}

const ratingValueSchema = z
  .number("INVALID_INPUT")
  .refine(isRatingValue, "INVALID_INPUT")
  .transform((value) => value as RatingValue)
  .nullable();

// Postgres text refuses NUL and jsonb (the audit snapshot) a lone UTF-16 surrogate: either would turn
// a pasted character into a failed save instead of a field error. The first max is only a cheap
// guard before trimming a huge payload.
const LONE_SURROGATE = /\p{Cs}/u;
const commentSchema = z
  .string("INVALID_INPUT")
  .max(RATING_COMMENT_MAX_LENGTH * 2, "COMMENT_TOO_LONG")
  .refine((value) => !value.includes("\u0000") && !LONE_SURROGATE.test(value), "INVALID_INPUT")
  .transform((value) => value.trim())
  .refine((value) => value.length <= RATING_COMMENT_MAX_LENGTH, "COMMENT_TOO_LONG")
  .transform((value) => (value === "" ? null : value))
  .nullable();

const COMMENT_FIELD = { performance: "performanceComment", potential: "potentialComment" } as const;
const RATING_FIELD = { performance: "performanceRating", potential: "potentialRating" } as const;

const NO_RATING: RatingData = {
  performanceRating: null,
  performanceComment: null,
  potentialRating: null,
  potentialComment: null,
  noRating: true,
};

/** The rating fields of the form and the server actions (the server envelope adds documentId / reason). */
export const ratingFieldsShape = {
  performanceRating: ratingValueSchema,
  performanceComment: commentSchema,
  potentialRating: ratingValueSchema,
  potentialComment: commentSchema,
  noRating: z.boolean("INVALID_INPUT"),
};

type RatingFields = z.output<z.ZodObject<typeof ratingFieldsShape>>;

/** Cross-field rules on parsed fields; adds the issues to `ctx` and returns what is stored. */
export function refineRating(input: RatingFields, ctx: z.RefinementCtx): RatingData {
  // The switch disables both fieldsets; values left behind in them are not saved.
  if (input.noRating) return NO_RATING;
  if (input.performanceRating === null && input.potentialRating === null) {
    ctx.addIssue({ code: "custom", message: "EMPTY", path: [] });
    return NO_RATING;
  }
  for (const scale of RATING_SCALES) {
    const rating = input[RATING_FIELD[scale]];
    const comment = input[COMMENT_FIELD[scale]];
    if (rating === null && comment !== null) {
      ctx.addIssue({ code: "custom", message: "COMMENT_WITHOUT_RATING", path: [COMMENT_FIELD[scale]] });
    } else if (comment === null && isRatingCommentRequired(scale, rating)) {
      ctx.addIssue({ code: "custom", message: "COMMENT_REQUIRED", path: [COMMENT_FIELD[scale]] });
    }
  }
  return {
    performanceRating: input.performanceRating,
    performanceComment: input.performanceComment,
    potentialRating: input.potentialRating,
    potentialComment: input.potentialComment,
    noRating: false,
  };
}

export const ratingSchema = z.object(ratingFieldsShape).strict().transform(refineRating);

const isInputCode = (code: string): code is RatingInputErrorCode =>
  (RATING_INPUT_ERROR_CODES as readonly string[]).includes(code);

const isRatingField = (key: unknown): key is RatingField =>
  key === "performanceRating" || key === "performanceComment" || key === "potentialRating" || key === "potentialComment";

/** One issue per field (the first), with codes the forms translate; unknown messages = INVALID_INPUT. */
export function ratingIssues(error: z.ZodError): RatingFieldIssue[] {
  const seen = new Set<string>();
  const issues: RatingFieldIssue[] = [];
  for (const issue of error.issues) {
    const key = issue.path[0];
    const field = isRatingField(key) ? key : null;
    const code = isInputCode(issue.message) ? issue.message : "INVALID_INPUT";
    const slot = field ?? "_form";
    if (seen.has(slot)) continue;
    seen.add(slot);
    issues.push({ field, code });
  }
  return issues;
}

export type RatingParseResult = { ok: true; data: RatingData } | { ok: false; issues: RatingFieldIssue[] };

/** The form's pre-check before it calls the server (which parses again). */
export function parseRating(input: unknown): RatingParseResult {
  const parsed = ratingSchema.safeParse(input);
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, issues: ratingIssues(parsed.error) };
}
