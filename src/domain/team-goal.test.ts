import { describe, expect, it } from "vitest";
import { TEAM_GOAL_MAX_RECIPIENTS, teamGoalInputSchema, teamGoalWeightExcess } from "./team-goal";

const planGoal = (weight: number, extra: { isTeamGoal?: boolean; changedByManager?: boolean; state?: "W_PLANIE" | "SZKIC" } = {}) => ({
  state: extra.state ?? ("W_PLANIE" as const),
  weight,
  isTeamGoal: extra.isTeamGoal ?? false,
  changedByManager: extra.changedByManager ?? false,
});

describe("[v2-15, D7] the employee's over-the-sum notice", () => {
  const teamCopy = planGoal(30, { isTeamGoal: true, changedByManager: true });

  it("says how far over the required sum the plan is when N+1's team goal is in it", () => {
    expect(teamGoalWeightExcess([planGoal(100), teamCopy], 100)).toEqual({ total: 130, excess: 30 });
    expect(teamGoalWeightExcess([planGoal(80), teamCopy], 90)).toEqual({ total: 110, excess: 20 });
  });

  it("is silent at or under the sum, without a team goal from N+1, and ignores drafts", () => {
    expect(teamGoalWeightExcess([planGoal(70), teamCopy], 100)).toBeNull();
    expect(teamGoalWeightExcess([planGoal(60), planGoal(60)], 100)).toBeNull();
    // N+1's own "Me too" goal is a team goal they did not receive: no notice for them.
    expect(teamGoalWeightExcess([planGoal(100), planGoal(30, { isTeamGoal: true })], 100)).toBeNull();
    expect(teamGoalWeightExcess([planGoal(100, { state: "SZKIC" }), teamCopy], 100)).toBeNull();
  });
});

describe("[v2-15] team goal envelope", () => {
  const valid = { cycleId: 1, recipientIds: [2, 3], includeSelf: false, goal: {} };

  it("accepts ticked people and the Me too flag", () => {
    expect(teamGoalInputSchema.safeParse(valid).success).toBe(true);
  });

  it.each([
    ["nobody ticked", { ...valid, recipientIds: [] }],
    ["someone twice", { ...valid, recipientIds: [2, 2] }],
    ["too many people", { ...valid, recipientIds: Array.from({ length: TEAM_GOAL_MAX_RECIPIENTS + 1 }, (_, i) => i + 1) }],
    ["a non-integer id", { ...valid, recipientIds: [2.5] }],
    ["an unknown key", { ...valid, documentId: 5 }],
    ["a string flag", { ...valid, includeSelf: "yes" }],
  ])("refuses %s", (_, input) => {
    expect(teamGoalInputSchema.safeParse(input).success).toBe(false);
  });
});
