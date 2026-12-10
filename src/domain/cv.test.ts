import { describe, expect, it } from "vitest";
import {
  CV_ENTRY_SCHEMAS,
  CV_FIELD_SPECS,
  CV_LONG_TEXT_MAX_LENGTH,
  CV_SECTIONS,
  CV_SHORT_TEXT_MAX_LENGTH,
  CV_TEAM_SIZE_MAX,
  CV_TITLE_FIELD,
  CV_YEAR_MAX,
  CV_YEAR_MIN,
  nativeLanguageIssue,
  parseCvEntry,
  parseCvHeader,
  type CvFieldIssue,
  type CvParseResult,
} from "./cv";

// v2-21: the CV schemas shared by the editor and the server.

const experience = (extra: Record<string, unknown> = {}) => ({
  company: "Acme",
  position: "Kupiec",
  location: "Kraków",
  fromDate: "2020-01-01",
  toDate: "2023-06-30",
  isCurrent: false,
  description: "Zakupy stali.",
  ...extra,
});

const issues = (result: CvParseResult<unknown>): CvFieldIssue[] => (result.ok ? [] : result.issues);

describe("[v2-21] CV schemas", () => {
  it("every section's field list names exactly the keys its schema accepts, title field included", () => {
    for (const section of CV_SECTIONS) {
      const names = CV_FIELD_SPECS[section].map((spec) => spec.name);
      expect([...names].sort()).toEqual(Object.keys(CV_ENTRY_SCHEMAS[section].shape).sort());
      expect(names).toContain(CV_TITLE_FIELD[section]);
    }
  });

  it("accepts a full experience entry, trimming text and turning blanks into null", () => {
    const result = parseCvEntry("experience", experience({ company: "  Acme  ", location: "  " }));
    expect(result).toEqual({ ok: true, data: { ...experience(), company: "Acme", location: null } });
  });

  it("requires the required fields and says which", () => {
    expect(issues(parseCvEntry("experience", { isCurrent: true }))).toEqual(
      expect.arrayContaining([
        { field: "company", code: "REQUIRED" },
        { field: "position", code: "REQUIRED" },
        { field: "fromDate", code: "REQUIRED" },
      ]),
    );
    expect(issues(parseCvEntry("language", { language: "Polski" }))).toEqual([{ field: "level", code: "REQUIRED" }]);
    expect(issues(parseCvEntry("language", { language: "Polski", level: "D1" }))).toEqual([
      { field: "level", code: "LEVEL_INVALID" },
    ]);
  });

  it("dates: ISO only, real days, from <= to", () => {
    expect(issues(parseCvEntry("experience", experience({ fromDate: "01.02.2020" })))).toEqual([
      { field: "fromDate", code: "DATE_INVALID" },
    ]);
    expect(issues(parseCvEntry("experience", experience({ toDate: "2023-02-30" })))).toEqual([
      { field: "toDate", code: "DATE_INVALID" },
    ]);
    expect(issues(parseCvEntry("experience", experience({ toDate: "2019-12-31" })))).toEqual([
      { field: "toDate", code: "END_BEFORE_START" },
    ]);
    expect(parseCvEntry("experience", experience({ toDate: "2020-01-01" })).ok).toBe(true);
    expect(issues(parseCvEntry("activity", { title: "Wolontariat", fromDate: "2021-05-01", toDate: "2021-04-30" }))).toEqual([
      { field: "toDate", code: "END_BEFORE_START" },
    ]);
    expect(parseCvEntry("activity", { title: "Wolontariat", fromDate: null, toDate: "2021-04-30" }).ok).toBe(true);
  });

  it("experience: a current job has no end date, a past job needs one", () => {
    expect(parseCvEntry("experience", experience({ isCurrent: true, toDate: null })).ok).toBe(true);
    expect(issues(parseCvEntry("experience", experience({ isCurrent: true })))).toEqual([
      { field: "toDate", code: "CURRENT_WITH_END" },
    ]);
    expect(issues(parseCvEntry("experience", experience({ toDate: "" })))).toEqual([{ field: "toDate", code: "END_REQUIRED" }]);
  });

  it("caps text lengths with the named constants and refuses NUL", () => {
    expect(parseCvEntry("achievement", { title: "x".repeat(CV_SHORT_TEXT_MAX_LENGTH) }).ok).toBe(true);
    expect(issues(parseCvEntry("achievement", { title: "x".repeat(CV_SHORT_TEXT_MAX_LENGTH + 1) }))).toEqual([
      { field: "title", code: "TEXT_TOO_LONG" },
    ]);
    expect(issues(parseCvEntry("achievement", { title: "A", description: "y".repeat(CV_LONG_TEXT_MAX_LENGTH + 1) }))).toEqual([
      { field: "description", code: "TEXT_TOO_LONG" },
    ]);
    expect(issues(parseCvEntry("achievement", { title: "A\u0000B" }))).toEqual([{ field: "title", code: "INVALID_INPUT" }]);
  });

  it("years and team sizes are whole numbers in range", () => {
    expect(parseCvEntry("executiveEducation", { programme: "MBA", year: CV_YEAR_MIN }).ok).toBe(true);
    expect(issues(parseCvEntry("executiveEducation", { programme: "MBA", year: CV_YEAR_MAX + 1 }))).toEqual([
      { field: "year", code: "YEAR_INVALID" },
    ]);
    expect(issues(parseCvEntry("achievement", { title: "A", year: "2020" }))).toEqual([{ field: "year", code: "YEAR_INVALID" }]);
    expect(issues(parseCvEntry("managementExperience", { role: "Kierownik", teamSize: 0 }))).toEqual([
      { field: "teamSize", code: "TEAM_SIZE_INVALID" },
    ]);
    expect(issues(parseCvEntry("managementExperience", { role: "Kierownik", teamSize: CV_TEAM_SIZE_MAX + 1 }))).toEqual([
      { field: "teamSize", code: "TEAM_SIZE_INVALID" },
    ]);
    expect(parseCvEntry("managementExperience", { role: "Kierownik", teamSize: 12 }).ok).toBe(true);
  });

  it("refuses unknown keys (a hand-crafted employeeId or sortOrder)", () => {
    expect(parseCvEntry("language", { language: "Polski", level: "NATIVE", employeeId: 7 }).ok).toBe(false);
    expect(parseCvEntry("education", { school: "AGH", sortOrder: 0 }).ok).toBe(false);
  });
});

describe("[v2-21] CV header", () => {
  it("accepts address, phone and summary, all optional", () => {
    expect(parseCvHeader({})).toEqual({ ok: true, data: { address: null, phone: null, summary: null } });
    expect(parseCvHeader({ address: " ul. Długa 1, Kraków ", phone: "+48 600 100 200", summary: "" })).toEqual({
      ok: true,
      data: { address: "ul. Długa 1, Kraków", phone: "+48 600 100 200", summary: null },
    });
  });

  it("refuses a phone with letters or too few digits, and full name / e-mail (import data)", () => {
    expect(parseCvHeader({ phone: "call me" })).toEqual({ ok: false, issues: [{ field: "phone", code: "PHONE_INVALID" }] });
    expect(parseCvHeader({ phone: "12-34" })).toEqual({ ok: false, issues: [{ field: "phone", code: "PHONE_INVALID" }] });
    expect(parseCvHeader({ email: "x@example.com" }).ok).toBe(false);
    expect(parseCvHeader({ firstName: "X" }).ok).toBe(false);
  });
});

describe("[v2-21] native language rule (M2)", () => {
  it("needs exactly one NATIVE language", () => {
    expect(nativeLanguageIssue([])).toBe("NATIVE_MISSING");
    expect(nativeLanguageIssue([{ level: "C1" }])).toBe("NATIVE_MISSING");
    expect(nativeLanguageIssue([{ level: "NATIVE" }, { level: "B2" }])).toBeNull();
    expect(nativeLanguageIssue([{ level: "NATIVE" }, { level: "NATIVE" }])).toBe("NATIVE_MULTIPLE");
  });
});
