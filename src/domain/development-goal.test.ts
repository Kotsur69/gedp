import { describe, expect, it } from "vitest";
import {
  COMPETENCY_CUSTOM_MAX_LENGTH,
  developmentGoalFieldErrors,
  developmentGoalSchema,
  type DevelopmentGoalContext,
  type GoalSaveMode,
} from "./development-goal";

// v2-07 (Mati 7.12.2026): the competency is picked from the cycle catalogue OR typed by hand -
// exactly one of the two, in both save modes. The rest of the schema is covered in
// src/server/development-goals.test.ts.

const CONTEXT: DevelopmentGoalContext = {
  cycleYear: 2027,
  competencies: [
    { id: 1, namePl: "Innowacyjność", nameEn: "Innovation", isActive: true },
    { id: 3, namePl: "Stara", nameEn: "Retired", isActive: false },
  ],
  developmentAreas: [{ id: 11, namePl: "Przyszła rola", nameEn: "Future role", isActive: true }],
  maxGoalsInPlan: null,
};

const PLAN_GOAL = {
  developmentAreaId: 11,
  actionTitle: "Lead the shift handover redesign",
  actionDescription: "Run three workshops with the shift leaders.",
  startDate: "2027-02-01",
  endDate: "2027-06-30",
  progress: "DO_ROZPOCZECIA",
};

const MODES: readonly GoalSaveMode[] = ["DRAFT", "PLAN"];

function errorsOf(mode: GoalSaveMode, goal: unknown, context: DevelopmentGoalContext | undefined = CONTEXT) {
  const parsed = developmentGoalSchema(mode, context).safeParse(goal);
  return parsed.success ? {} : developmentGoalFieldErrors(parsed.error);
}

describe("development goal schema - competency picked or typed (v2-07)", () => {
  it("accepts a catalogue competency alone; the typed one is stored as null", () => {
    expect(developmentGoalSchema("PLAN", CONTEXT).parse({ ...PLAN_GOAL, competencyId: 1 })).toMatchObject({
      competencyId: 1,
      competencyCustom: null,
    });
  });

  it("accepts a typed competency alone, trimmed, in both save modes", () => {
    for (const mode of MODES) {
      const goal = { ...PLAN_GOAL, competencyCustom: "  Negocjacje z dostawcami  " };
      expect(developmentGoalSchema(mode, CONTEXT).parse(goal)).toMatchObject({
        competencyId: null,
        competencyCustom: "Negocjacje z dostawcami",
      });
    }
  });

  it("refuses both at once with COMPETENCY_BOTH on the typed field", () => {
    for (const mode of MODES) {
      expect(errorsOf(mode, { ...PLAN_GOAL, competencyId: 1, competencyCustom: "Negocjacje" })).toEqual({
        competencyCustom: "COMPETENCY_BOTH",
      });
    }
    // Without a context too: the server's pre-transaction check already refuses it.
    expect(errorsOf("PLAN", { ...PLAN_GOAL, competencyId: 1, competencyCustom: "Negocjacje" }, undefined)).toEqual({
      competencyCustom: "COMPETENCY_BOTH",
    });
  });

  it("refuses neither with COMPETENCY_REQUIRED; a blank typed competency counts as none", () => {
    for (const mode of MODES) {
      for (const competencyCustom of [undefined, null, "", "   "]) {
        expect(errorsOf(mode, { ...PLAN_GOAL, competencyId: null, competencyCustom })).toEqual({
          competencyId: "COMPETENCY_REQUIRED",
        });
      }
    }
  });

  it("caps the typed competency at the domain limit and refuses NUL", () => {
    const atLimit = "k".repeat(COMPETENCY_CUSTOM_MAX_LENGTH);
    expect(errorsOf("PLAN", { ...PLAN_GOAL, competencyCustom: atLimit })).toEqual({});
    expect(errorsOf("PLAN", { ...PLAN_GOAL, competencyCustom: `${atLimit}k` })).toEqual({
      competencyCustom: "TEXT_TOO_LONG",
    });
    expect(errorsOf("PLAN", { ...PLAN_GOAL, competencyCustom: "Nego\u0000cjacje" })).toEqual({
      competencyCustom: "INVALID_INPUT",
    });
    expect(errorsOf("PLAN", { ...PLAN_GOAL, competencyCustom: 42 })).toEqual({ competencyCustom: "INVALID_INPUT" });
  });

  it("judges the catalogue only for a picked competency, never for a typed one", () => {
    expect(errorsOf("PLAN", { ...PLAN_GOAL, competencyId: 3 })).toEqual({ competencyId: "COMPETENCY_INACTIVE" });
    expect(errorsOf("PLAN", { ...PLAN_GOAL, competencyCustom: "Retired" })).toEqual({});
  });
});
