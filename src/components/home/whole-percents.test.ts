import { describe, expect, it } from "vitest";
import { formatPercent, toWholePercents } from "./whole-percents";

describe("toWholePercents", () => {
  it("[RPT-10] always adds up to exactly 100", () => {
    // Plain rounding gives 33 + 33 + 33 = 99.
    expect(toWholePercents([1, 1, 1], 3)).toEqual([34, 33, 33]);
    // Plain rounding gives 38 + 38 + 25 = 101.
    expect(toWholePercents([3, 3, 2], 8)).toEqual([38, 37, 25]);
  });

  it("gives the leftover points to the largest remainders", () => {
    // 14.29 / 28.57 / 57.14: only the middle one has the largest remainder.
    expect(toWholePercents([1, 2, 4], 7)).toEqual([14, 29, 57]);
  });

  it("keeps exact splits untouched", () => {
    expect(toWholePercents([1, 1, 2], 4)).toEqual([25, 25, 50]);
  });

  it("returns zeros for an empty scope", () => {
    expect(toWholePercents([0, 0], 0)).toEqual([0, 0]);
  });
});

describe("formatPercent", () => {
  it("shows <1% for a non-empty bucket that rounds to zero", () => {
    // 1 of 300 people: the slice is drawn, so the label must not say 0%.
    expect(formatPercent(1, toWholePercents([1, 299], 300)[0])).toBe("<1%");
  });

  it("shows plain percentages otherwise, including a true 0%", () => {
    expect(formatPercent(0, 0)).toBe("0%");
    expect(formatPercent(5, 50)).toBe("50%");
  });
});
