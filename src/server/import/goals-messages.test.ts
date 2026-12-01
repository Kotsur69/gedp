import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEVELOPMENT_GOAL_ERROR_CODES } from "@/domain/development-goal";
import { GOALS_IMPORT_DATA_TYPES, SKIP_REASONS } from "@/domain/goals-import";
import { PERFORMANCE_GOAL_ERROR_CODES } from "@/domain/performance-goal";
import { DIFF_FIELDS, GOALS_IMPORT_ISSUE_CODES } from "./goals-model";
import { GOALS_COLUMNS } from "./goals-columns";

// The goals import screen builds glossary keys from code (column fields, issue codes, skip reasons,
// diff fields), which the typed translator cannot check. This keeps PL and EN complete.

type Messages = { admin: { import: { goals: Record<string, Record<string, unknown>> } } };
const load = (lang: string) =>
  (JSON.parse(readFileSync(join(process.cwd(), "messages", `${lang}.json`), "utf8")) as Messages).admin.import.goals;

describe.each(["pl", "en"])("goals import glossary (%s)", (lang) => {
  const goals = load(lang);

  it("describes every column of every sheet", () => {
    const columns = (goals.guide as { columns: Record<string, Record<string, string>> }).columns;
    for (const type of GOALS_IMPORT_DATA_TYPES) {
      expect(Object.keys(columns[type]).sort()).toEqual(Object.keys(GOALS_COLUMNS[type]).sort());
    }
  });

  it("translates every issue code the import can report", () => {
    const codes = [...GOALS_IMPORT_ISSUE_CODES, ...PERFORMANCE_GOAL_ERROR_CODES, ...DEVELOPMENT_GOAL_ERROR_CODES, "COMMITMENT_REQUIRED", "COMMITMENT_TOO_LONG", "UNKNOWN"];
    expect(codes.filter((code) => !(code in goals.issue))).toEqual([]);
  });

  it("labels every diff field and skip reason", () => {
    const fields = new Set(Object.values(DIFF_FIELDS).flat());
    expect([...fields].filter((field) => !(field in goals.fields))).toEqual([]);
    expect(SKIP_REASONS.filter((reason) => !(reason in goals.skipReason))).toEqual([]);
  });
});
