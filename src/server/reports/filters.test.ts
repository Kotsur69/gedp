import { describe, expect, it } from "vitest";
import {
  DEFAULT_OVERDUE_DAYS,
  hasPeopleFilters,
  MAX_FILTER_TEXT_LENGTH,
  parseReportFilters,
  reportQuery,
  type ReportFilters,
} from "./filters";

const DEFAULTS: ReportFilters = {
  report: "status",
  department: null,
  location: null,
  managerId: null,
  status: null,
  issue: null,
  days: DEFAULT_OVERDUE_DAYS,
};

describe("parseReportFilters", () => {
  it("defaults to the status report with no filter", () => {
    expect(parseReportFilters({})).toEqual(DEFAULTS);
    expect(parseReportFilters(undefined)).toEqual(DEFAULTS);
    expect(parseReportFilters("report=overdue")).toEqual(DEFAULTS);
  });

  it("reads every filter", () => {
    expect(
      parseReportFilters({
        report: "overdue",
        department: "  Sprzedaż ",
        location: "Oddział A",
        managerId: "42",
        status: "DO_WALIDACJI",
        issue: "noSafetyCommitment",
        days: "14",
      }),
    ).toEqual({
      report: "overdue",
      department: "Sprzedaż",
      location: "Oddział A",
      managerId: 42,
      status: "DO_WALIDACJI",
      issue: "noSafetyCommitment",
      days: 14,
    });
  });

  it("takes the first value of a repeated param", () => {
    expect(parseReportFilters({ report: ["progress", "status"], managerId: ["7", "8"] })).toMatchObject({
      report: "progress",
      managerId: 7,
    });
  });

  it.each([
    ["report", "admin"],
    ["status", "DELETED"],
    ["issue", "everything"],
    ["managerId", "0"],
    ["managerId", "-1"],
    ["managerId", "1.5"],
    ["managerId", "2147483648"],
    ["managerId", "abc"],
    ["department", "x".repeat(MAX_FILTER_TEXT_LENGTH + 1)],
    ["department", "a\u0000b"],
    ["department", "   "],
    ["days", "0"],
    ["days", "366"],
    ["days", "7.5"],
    ["days", "07"],
  ])("ignores an invalid %s (%j)", (key, value) => {
    expect(parseReportFilters({ [key]: value })).toEqual(DEFAULTS);
  });

  it("accepts the overdue-days bounds", () => {
    expect(parseReportFilters({ days: "1" }).days).toBe(1);
    expect(parseReportFilters({ days: "365" }).days).toBe(365);
  });
});

describe("reportQuery", () => {
  const filters: ReportFilters = {
    ...DEFAULTS,
    report: "status",
    department: "R&D",
    location: "Oddział A",
    managerId: 5,
    status: "SZKIC",
  };

  it("keeps people filters and the own report's filter, encoded", () => {
    expect(reportQuery(filters)).toBe("report=status&department=R%26D&location=Oddzia%C5%82+A&managerId=5&status=SZKIC");
  });

  it("drops the report-specific filters when switching reports", () => {
    const query = new URLSearchParams(reportQuery({ ...filters, issue: "noDevelopmentGoal", days: 30 }, { report: "completeness" }));
    expect(query.get("report")).toBe("completeness");
    expect(query.get("department")).toBe("R&D");
    expect(query.has("status")).toBe(false);
    expect(query.has("issue")).toBe(false);
    expect(query.has("days")).toBe(false);
  });

  it("sets or clears the status of a count card link", () => {
    expect(new URLSearchParams(reportQuery(filters, { status: "ZATWIERDZONY" })).get("status")).toBe("ZATWIERDZONY");
    expect(new URLSearchParams(reportQuery(filters, { status: null })).has("status")).toBe(false);
  });

  it("keeps a non-default number of days on the overdue report only", () => {
    const overdue: ReportFilters = { ...DEFAULTS, report: "overdue", days: 30 };
    expect(reportQuery(overdue)).toBe("report=overdue&days=30");
    expect(reportQuery({ ...overdue, days: DEFAULT_OVERDUE_DAYS })).toBe("report=overdue");
  });

  it("round-trips through the parser", () => {
    const query = Object.fromEntries(new URLSearchParams(reportQuery(filters)));
    expect(parseReportFilters(query)).toEqual(filters);
  });
});

describe("hasPeopleFilters", () => {
  it("is true only for department, location or manager", () => {
    expect(hasPeopleFilters(DEFAULTS)).toBe(false);
    expect(hasPeopleFilters({ ...DEFAULTS, status: "SZKIC", days: 30 })).toBe(false);
    expect(hasPeopleFilters({ ...DEFAULTS, department: "IT" })).toBe(true);
    expect(hasPeopleFilters({ ...DEFAULTS, location: "A" })).toBe(true);
    expect(hasPeopleFilters({ ...DEFAULTS, managerId: 1 })).toBe(true);
  });
});
