import { describe, expect, it } from "vitest";
import {
  COMMENT_REQUIRED_RATINGS,
  isRatingCommentRequired,
  parseRating,
  RATING_COMMENT_MAX_LENGTH,
  type RatingData,
} from "./rating";

// v2-19: the rating schema the window and the server share (D10-D12, Mati's scale sheet 9.12.2026).

const base = {
  performanceRating: 3,
  performanceComment: null,
  potentialRating: 4,
  potentialComment: "Gotowa na większy zespół.",
  noRating: false,
};

const parsed = (input: unknown): RatingData => {
  const result = parseRating(input);
  if (!result.ok) throw new Error(`expected a valid rating, got ${JSON.stringify(result.issues)}`);
  return result.data;
};

const issues = (input: unknown) => {
  const result = parseRating(input);
  if (result.ok) throw new Error("expected issues");
  return result.issues;
};

describe("[v2-19] rating schema", () => {
  it("accepts both ratings with the comments the rules need, trimming them", () => {
    expect(parsed({ ...base, potentialComment: "  Gotowa na większy zespół.  " })).toEqual({
      performanceRating: 3,
      performanceComment: null,
      potentialRating: 4,
      potentialComment: "Gotowa na większy zespół.",
      noRating: false,
    });
  });

  it("accepts one scale only (the other stays unrated)", () => {
    expect(parsed({ ...base, potentialRating: null, potentialComment: null }).potentialRating).toBeNull();
  });

  it("refuses nothing to save: no rating on either scale without 'No rating'", () => {
    expect(issues({ ...base, performanceRating: null, potentialRating: null, potentialComment: null })).toEqual([
      { field: null, code: "EMPTY" },
    ]);
  });

  it("'No rating' clears both ratings and comments, whatever the fieldsets still hold", () => {
    expect(parsed({ ...base, performanceComment: "x", noRating: true })).toEqual({
      performanceRating: null,
      performanceComment: null,
      potentialRating: null,
      potentialComment: null,
      noRating: true,
    });
  });

  it.each([1, 2])("performance %i needs a comment (points 1, 2)", (value) => {
    expect(issues({ ...base, performanceRating: value })).toEqual([{ field: "performanceComment", code: "COMMENT_REQUIRED" }]);
    expect(parsed({ ...base, performanceRating: value, performanceComment: "Plan naprawczy na Q1." }).performanceRating).toBe(value);
  });

  it.each([3, 4, 5])("performance %i does not need a comment", (value) => {
    expect(parsed({ ...base, performanceRating: value }).performanceRating).toBe(value);
  });

  it.each([1, 2, 3, 4, 5])("potential %i needs a comment ([ZAŁ] 1, 2 and HiPo read as 3 and up)", (value) => {
    expect(issues({ ...base, potentialRating: value, potentialComment: "   " })).toEqual([
      { field: "potentialComment", code: "COMMENT_REQUIRED" },
    ]);
  });

  it("keeps the rules in one place per scale", () => {
    expect(COMMENT_REQUIRED_RATINGS).toEqual({ performance: [1, 2], potential: [1, 2, 3, 4, 5] });
    expect(isRatingCommentRequired("performance", null)).toBe(false);
  });

  it("refuses a comment for a scale without a rating", () => {
    expect(issues({ ...base, performanceRating: null, performanceComment: "Bez oceny?" })).toEqual([
      { field: "performanceComment", code: "COMMENT_WITHOUT_RATING" },
    ]);
  });

  it.each([0, 6, 2.5, "3", -1])("refuses %j as a rating", (value) => {
    expect(issues({ ...base, performanceRating: value })).toEqual([{ field: "performanceRating", code: "INVALID_INPUT" }]);
  });

  it("refuses a comment over the limit after trimming, and accepts one at it", () => {
    const atLimit = "a".repeat(RATING_COMMENT_MAX_LENGTH);
    expect(parsed({ ...base, potentialComment: `  ${atLimit}  ` }).potentialComment).toBe(atLimit);
    expect(issues({ ...base, potentialComment: `${atLimit}b` })).toEqual([{ field: "potentialComment", code: "COMMENT_TOO_LONG" }]);
  });

  it("refuses a NUL character (Postgres text) and a lone surrogate (jsonb audit snapshot)", () => {
    expect(issues({ ...base, potentialComment: "a\u0000b" })).toEqual([{ field: "potentialComment", code: "INVALID_INPUT" }]);
    expect(issues({ ...base, potentialComment: "a\ud800b" })).toEqual([{ field: "potentialComment", code: "INVALID_INPUT" }]);
    // A well-formed pair (emoji) is fine.
    expect(parsed({ ...base, potentialComment: "Super \u{1F680}" }).potentialComment).toBe("Super \u{1F680}");
  });

  it("refuses unknown keys and missing fields", () => {
    expect(issues({ ...base, ratedById: 1 })[0]?.code).toBe("INVALID_INPUT");
    expect(issues({ ...base, noRating: undefined })[0]?.code).toBe("INVALID_INPUT");
  });
});
