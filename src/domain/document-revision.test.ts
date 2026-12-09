import { describe, expect, it } from "vitest";
import {
  applyHrCorrections,
  diffChoice,
  diffPackage,
  HANDED_BACK_KINDS,
  OWNER_VERSION_KINDS,
  parsePackageSnapshot,
  REVISION_KIND_OF_ACTION,
  summarizeDiff,
  type PackageGoalSnapshot,
} from "./document-revision";
import { DOCUMENT_STATUSES, WORKFLOW_ACTIONS } from "./document-status";

function goal(id: number, extra: Partial<PackageGoalSnapshot> = {}): PackageGoalSnapshot {
  return {
    id,
    title: `Goal ${id}`,
    description: null,
    measures: "Monthly report",
    startDate: "2027-01-01",
    dueDate: "2027-12-31",
    progress: 0,
    targetTypeId: 2,
    targetTypeCode: "TEKST",
    target: "Done",
    weight: 50,
    state: "W_PLANIE",
    changedByManager: false,
    ...extra,
  };
}

describe("revision kind per workflow action (v2-12)", () => {
  it("every action writes one revision; a self-close counts as an approval", () => {
    expect(WORKFLOW_ACTIONS.map((action) => REVISION_KIND_OF_ACTION[action])).toEqual([
      "SENT",
      "APPROVED",
      "RETURNED",
      "SENT_TO_EMPLOYEE",
      "APPROVED",
    ]);
  });
});

describe("parsePackageSnapshot (JSONB read back from document_revision)", () => {
  it("accepts a snapshot whatever the key order the database hands back", () => {
    const reordered = Object.fromEntries(Object.entries(goal(7)).reverse());
    expect(parsePackageSnapshot({ performanceGoals: [reordered], version: 1 })).toEqual({
      version: 1,
      performanceGoals: [goal(7)],
    });
  });

  it.each([
    ["an unknown version", { version: 2, performanceGoals: [] }],
    ["a missing goal list", { version: 1 }],
    ["a malformed date", { version: 1, performanceGoals: [goal(1, { dueDate: "31.12.2027" })] }],
    ["an unknown goal state", { version: 1, performanceGoals: [goal(1, { state: "DONE" as never })] }],
    ["an extra goal field", { version: 1, performanceGoals: [{ ...goal(1), secret: "x" }] }],
    ["a fractional id", { version: 1, performanceGoals: [goal(1.5)] }],
    ["not an object", "[]"],
  ])("refuses %s", (_name, value) => {
    expect(() => parsePackageSnapshot(value)).toThrow(/document_revision snapshot/);
  });
});

describe("diffPackage (base revision vs current goals)", () => {
  it("compares field by field, never by serialized key order", () => {
    const base = [goal(1)];
    const current = [Object.fromEntries(Object.entries(goal(1)).reverse()) as unknown as PackageGoalSnapshot];
    expect(diffPackage(base, current)).toEqual([{ goalId: 1, kind: "UNCHANGED", changes: [] }]);
  });

  it("marks a goal missing from the base as ADDED", () => {
    expect(diffPackage([goal(1)], [goal(1), goal(2)])).toEqual([
      { goalId: 1, kind: "UNCHANGED", changes: [] },
      { goalId: 2, kind: "ADDED", changes: [] },
    ]);
  });

  it("lists every changed plan field with its old and new value, in field order", () => {
    const current = [goal(1, { weight: 30, title: "Goal 1 (narrower)", description: "Only line 2", dueDate: "2027-06-30" })];
    expect(diffPackage([goal(1)], current)).toEqual([
      {
        goalId: 1,
        kind: "CHANGED",
        changes: [
          { field: "title", before: "Goal 1", after: "Goal 1 (narrower)" },
          { field: "description", before: null, after: "Only line 2" },
          { field: "dueDate", before: "2027-12-31", after: "2027-06-30" },
          { field: "weight", before: 50, after: 30 },
        ],
      },
    ]);
  });

  it("ignores progress and the 'changed by N+1' flag: they are not part of the agreed plan", () => {
    expect(diffPackage([goal(1)], [goal(1, { progress: 50, changedByManager: true })])).toEqual([
      { goalId: 1, kind: "UNCHANGED", changes: [] },
    ]);
  });

  it("ignores the target type code next to its id (a rename of the code is not a change of the goal)", () => {
    expect(diffPackage([goal(1)], [goal(1, { targetTypeCode: "TEXT" })])[0]?.kind).toBe("UNCHANGED");
    expect(diffPackage([goal(1)], [goal(1, { targetTypeId: 3, targetTypeCode: "PROCENT" })])[0]).toEqual({
      goalId: 1,
      kind: "CHANGED",
      changes: [{ field: "targetTypeId", before: 2, after: 3 }],
    });
  });

  it("a goal cancelled since the base is CANCELLED, with the state change listed", () => {
    expect(diffPackage([goal(1)], [goal(1, { state: "ANULOWANY" })])).toEqual([
      { goalId: 1, kind: "CANCELLED", changes: [{ field: "state", before: "W_PLANIE", after: "ANULOWANY" }] },
    ]);
  });

  it("a goal already cancelled in the base stays UNCHANGED; one brought back is CHANGED", () => {
    const cancelled = goal(1, { state: "ANULOWANY" });
    expect(diffPackage([cancelled], [cancelled])[0]?.kind).toBe("UNCHANGED");
    expect(diffPackage([cancelled], [goal(1)])[0]).toEqual({
      goalId: 1,
      kind: "CHANGED",
      changes: [{ field: "state", before: "ANULOWANY", after: "W_PLANIE" }],
    });
  });

  it("reports a goal that disappeared as REMOVED, after the current goals", () => {
    expect(diffPackage([goal(1), goal(2)], [goal(2)])).toEqual([
      { goalId: 2, kind: "UNCHANGED", changes: [] },
      { goalId: 1, kind: "REMOVED", changes: [] },
    ]);
  });

  it("everything is ADDED against no base at all (e.g. a document sent before revisions existed)", () => {
    expect(diffPackage([], [goal(3), goal(1)]).map((entry) => [entry.goalId, entry.kind])).toEqual([
      [3, "ADDED"],
      [1, "ADDED"],
    ]);
  });

  it("does not mutate its input", () => {
    const base = [goal(1)];
    const current = [goal(1, { weight: 10 })];
    const copies = structuredClone([base, current]);
    diffPackage(base, current);
    expect([base, current]).toEqual(copies);
  });
});

describe("summarizeDiff (counts for a mail or a badge, never goal contents)", () => {
  it("counts each kind; unchanged goals are left out", () => {
    const diff = diffPackage(
      [goal(1), goal(2), goal(3), goal(4)],
      [goal(1, { weight: 20 }), goal(2, { state: "ANULOWANY" }), goal(3), goal(5)],
    );
    expect(summarizeDiff(diff)).toEqual({ added: 1, changed: 1, cancelled: 1, removed: 1 });
    expect(summarizeDiff([])).toEqual({ added: 0, changed: 0, cancelled: 0, removed: 0 });
  });
});

describe("diffChoice (which diff a viewer is shown, v2-13)", () => {
  const viewer = { isOwner: false, isValidator: false, hasPendingChanges: false };
  const statusesWhere = (state: Omit<Parameters<typeof diffChoice>[0], "status">) =>
    DOCUMENT_STATUSES.filter((status) => diffChoice({ ...state, status }) !== null);

  it("the owner gets N+1's changes against their own version only once N+1 has sent them", () => {
    const owner = { ...viewer, isOwner: true };
    expect(diffChoice({ ...owner, status: "ZMIENIONY_PRZEZ_N1" })).toEqual({
      perspective: "OWNER",
      baseKinds: OWNER_VERSION_KINDS,
    });
    // D5: the pending mark is never a reason to show the owner a diff.
    expect(statusesWhere({ ...owner, hasPendingChanges: true })).toEqual(["ZMIENIONY_PRZEZ_N1"]);
  });

  it("N+1 with unsent changes compares them with the owner's version, in validation and mid-year", () => {
    const pending = { ...viewer, isValidator: true, hasPendingChanges: true };
    for (const status of ["DO_WALIDACJI", "ZATWIERDZONY"] as const) {
      expect(diffChoice({ ...pending, status })).toEqual({ perspective: "VALIDATOR_PENDING", baseKinds: OWNER_VERSION_KINDS });
    }
  });

  it("N+1 without changes sees what the owner changed since the goals were handed back, in validation only", () => {
    const validator = { ...viewer, isValidator: true };
    expect(diffChoice({ ...validator, status: "DO_WALIDACJI" })).toEqual({
      perspective: "VALIDATOR_OWNER_CHANGES",
      baseKinds: HANDED_BACK_KINDS,
    });
    expect(statusesWhere(validator)).toEqual(["DO_WALIDACJI"]);
  });

  it("N+2 and HR (viewers who neither own nor validate) get no diff", () => {
    expect(statusesWhere(viewer)).toEqual([]);
    expect(statusesWhere({ ...viewer, hasPendingChanges: true })).toEqual([]);
  });
});

describe("applyHrCorrections (v2-17: HR's later corrections laid over a base)", () => {
  it("applies only the plan fields HR changed, so a change by someone else still shows in a diff", () => {
    // Base: approved. Since then N+1 changed the title (pending), and HR corrected the weight.
    const base = [goal(1), goal(2)];
    const current = [goal(1, { title: "N+1 title", weight: 40 }), goal(2)];
    const corrected = applyHrCorrections(base, [
      { goalId: 1, before: goal(1, { title: "N+1 title" }), after: goal(1, { title: "N+1 title", weight: 40 }) },
    ]);
    expect(corrected[0]).toMatchObject({ title: "Goal 1", weight: 40 });
    expect(diffPackage(corrected, current)).toEqual([
      { goalId: 1, kind: "CHANGED", changes: [{ field: "title", before: "Goal 1", after: "N+1 title" }] },
      { goalId: 2, kind: "UNCHANGED", changes: [] },
    ]);
  });

  it("leaves a field the base did not hold as HR found it: nobody agreed HR's value over a pending one", () => {
    // Approved weight 50; N+1 set 15 (unsent); HR corrected 15 -> 20.
    const corrected = applyHrCorrections([goal(1)], [{ goalId: 1, before: goal(1, { weight: 15 }), after: goal(1, { weight: 20 }) }]);
    expect(corrected[0]?.weight).toBe(50);
    expect(diffPackage(corrected, [goal(1, { weight: 20 })])[0]).toMatchObject({ kind: "CHANGED" });
  });

  it("adds a goal HR added, drops one HR deleted, and keeps a cancel as HR's", () => {
    const base = [goal(1), goal(2), goal(3)];
    const corrected = applyHrCorrections(base, [
      { goalId: 4, before: null, after: goal(4) },
      { goalId: 2, before: goal(2), after: null },
      { goalId: 3, before: goal(3), after: goal(3, { state: "ANULOWANY" }) },
    ]);
    const current = [goal(1), goal(3, { state: "ANULOWANY" }), goal(4)];
    expect(diffPackage(corrected, current).every((entry) => entry.kind === "UNCHANGED")).toBe(true);
    expect(base.map((g) => g.state)).toEqual(["W_PLANIE", "W_PLANIE", "W_PLANIE"]);
  });

  it("ignores a correction of a goal the base does not have, and the type code follows its id", () => {
    const corrected = applyHrCorrections(
      [goal(1)],
      [
        { goalId: 9, before: goal(9), after: goal(9, { title: "x" }) },
        { goalId: 1, before: goal(1), after: goal(1, { targetTypeId: 3, targetTypeCode: "PROCENT" }) },
      ],
    );
    expect(corrected).toEqual([goal(1, { targetTypeId: 3, targetTypeCode: "PROCENT" })]);
  });

  it("parses an HR_CORRECTION snapshot and refuses a correction without either side", () => {
    const snapshot = { version: 1, performanceGoals: [goal(1)], correction: { goalId: 1, before: null, after: goal(1) } };
    expect(parsePackageSnapshot(snapshot).correction?.goalId).toBe(1);
    expect(() => parsePackageSnapshot({ ...snapshot, correction: { goalId: 1, before: null, after: null } })).toThrow();
  });
});
