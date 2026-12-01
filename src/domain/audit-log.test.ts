import { describe, expect, it } from "vitest";
import {
  changeTypeValue,
  diffSnapshots,
  endOfZonedDay,
  MAX_PREVIEW_CHARS,
  MAX_PREVIEW_ITEMS,
  parseChangeType,
  previewValue,
  startOfZonedDay,
} from "./audit-log";

const WARSAW = "Europe/Warsaw";

describe("[HR-09] change type filter", () => {
  it.each([
    ["performance_goal", { entity: "performance_goal", action: null }],
    ["performance_goal:UPDATE_BY_HR", { entity: "performance_goal", action: "UPDATE_BY_HR" }],
    ["gedp_document:STATUS_SEND", { entity: "gedp_document", action: "STATUS_SEND" }],
  ])("parses %s", (value, expected) => {
    expect(parseChangeType(value)).toEqual(expected);
    expect(changeTypeValue(expected.entity, expected.action)).toBe(value);
  });

  it.each(["", "Employee", "employee:", "employee:update", "employee:UPDATE:X", "a b", "employee;DROP", `x${"a".repeat(100)}`])(
    "rejects %j",
    (value) => {
      expect(parseChangeType(value)).toBeNull();
    },
  );
});

describe("[HR-09] before / after diff", () => {
  it("lists every field once, marks the changed ones, keeps first-seen order", () => {
    const rows = diffSnapshots(
      { documentId: 5, title: "A", weight: 20, tags: ["x"] },
      { documentId: 5, title: "B", weight: 20, tags: ["x", "y"], reason: "korekta" },
    );
    expect(rows).toEqual([
      { key: "documentId", before: 5, after: 5, changed: false },
      { key: "title", before: "A", after: "B", changed: true },
      { key: "weight", before: 20, after: 20, changed: false },
      { key: "tags", before: ["x"], after: ["x", "y"], changed: true },
      // Only in `after`: context (e.g. the reason of an HR correction), not a change.
      { key: "reason", before: undefined, after: "korekta", changed: false },
    ]);
  });

  it("counts only the edited field when `before` is a partial snapshot (BHP commitment)", () => {
    const rows = diffSnapshots({ hsCommitment: "stare" }, { documentId: 5, templateId: 2, hsCommitment: "nowe" });
    expect(rows.filter((row) => row.changed).map((row) => row.key)).toEqual(["hsCommitment"]);
  });

  it("handles a create (no before) and a delete (no after)", () => {
    expect(diffSnapshots(null, { title: "A" })).toEqual([{ key: "title", before: undefined, after: "A", changed: true }]);
    expect(diffSnapshots({ title: "A" }, undefined)).toEqual([{ key: "title", before: "A", after: undefined, changed: true }]);
  });

  it("returns nothing when neither snapshot exists", () => {
    expect(diffSnapshots(null, null)).toEqual([]);
  });

  it("shows a non-object snapshot as one whole-value row", () => {
    expect(diffSnapshots(["a"], ["a", "b"])).toEqual([{ key: "", before: ["a"], after: ["a", "b"], changed: true }]);
    expect(diffSnapshots(null, "text")).toEqual([{ key: "", before: undefined, after: "text", changed: true }]);
  });
});

describe("[HR-09] value preview", () => {
  it("prints scalars and objects as text, absent values as null", () => {
    expect(previewValue("Cel")).toEqual({ text: "Cel", hiddenItems: 0, truncated: false });
    expect(previewValue(12).text).toBe("12");
    expect(previewValue(false).text).toBe("false");
    expect(previewValue({ a: 1 }).text).toBe('{"a":1}');
    expect(previewValue(undefined).text).toBeNull();
    expect(previewValue(null).text).toBeNull();
  });

  it("slices a long array before serialising and counts the rest", () => {
    const ameis = Array.from({ length: MAX_PREVIEW_ITEMS + 5 }, (_, i) => `AM${i}`);
    const preview = previewValue(ameis);
    expect(preview.hiddenItems).toBe(5);
    expect(preview.text).toContain(`"AM${MAX_PREVIEW_ITEMS - 1}"`);
    expect(preview.text).not.toContain(`"AM${MAX_PREVIEW_ITEMS}"`);
  });

  it("cuts long text", () => {
    const preview = previewValue("x".repeat(MAX_PREVIEW_CHARS + 10));
    expect(preview.truncated).toBe(true);
    expect(preview.text).toHaveLength(MAX_PREVIEW_CHARS + 1);
  });
});

describe("[HR-09] date range in company time (Europe/Warsaw)", () => {
  it("starts a winter day at 23:00 UTC the day before", () => {
    expect(startOfZonedDay({ year: 2027, month: 1, day: 15 }, WARSAW).toISOString()).toBe("2027-01-14T23:00:00.000Z");
  });

  it("starts a summer day at 22:00 UTC the day before", () => {
    expect(startOfZonedDay({ year: 2027, month: 7, day: 1 }, WARSAW).toISOString()).toBe("2027-06-30T22:00:00.000Z");
  });

  it("is DST-safe on the change days (the day is 23 h / 25 h long)", () => {
    // 2027-03-28: clocks go forward at 02:00, so the day starts in winter time and the next in summer time.
    expect(startOfZonedDay({ year: 2027, month: 3, day: 28 }, WARSAW).toISOString()).toBe("2027-03-27T23:00:00.000Z");
    expect(endOfZonedDay({ year: 2027, month: 3, day: 28 }, WARSAW).toISOString()).toBe("2027-03-28T22:00:00.000Z");
    // 2027-10-31: clocks go back.
    expect(endOfZonedDay({ year: 2027, month: 10, day: 31 }, WARSAW).toISOString()).toBe("2027-10-31T23:00:00.000Z");
  });

  it("ends a range at the start of the next day, across month and year ends", () => {
    expect(endOfZonedDay({ year: 2026, month: 12, day: 31 }, WARSAW).toISOString()).toBe("2026-12-31T23:00:00.000Z");
    expect(endOfZonedDay({ year: 2028, month: 2, day: 28 }, WARSAW).toISOString()).toBe("2028-02-28T23:00:00.000Z");
  });
});
