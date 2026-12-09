import { z } from "zod";
import type { PerformanceGoalState } from "./performance-goal";

// Team goals (card v2-15; plan v2 decision D7): N+1 creates one performance goal and ticks which
// people they validate get it - direct reports and people they validate through the HR-set override
// (WF-09), never anyone further down - plus themselves with "Me too". Everyone gets the same goal and
// the same weight, as an independent copy. Client-safe (zod only): the team page's form and the
// server share the limits and the refusal codes.
//
// Weights - Łukasz (HR), relayed by Mati 8.12.2026, an exception to D3: a team goal goes into the
// recipient's plan even when it pushes the plan over the cycle's required sum. The employee then
// adjusts weights - of their other goals or of the team goal itself (Mati 8.12.2026: not locked) -
// and the send stays blocked until the plan totals exactly the required sum (closing condition WF-C4).

/** Upper bound for one assignment; an N+1 validates far fewer people (the team list stops at 1000). */
export const TEAM_GOAL_MAX_RECIPIENTS = 200;

const MAX_INT4 = 2_147_483_647;
const dbId = z.number().int().min(1).max(MAX_INT4);

/** The envelope; `goal` is checked by the performance goal schema (PLAN: a team goal enters the plan). */
export const teamGoalInputSchema = z
  .object({
    cycleId: dbId,
    /** Ticked people, never the viewer (that is `includeSelf`). */
    recipientIds: z
      .array(dbId)
      .min(1)
      .max(TEAM_GOAL_MAX_RECIPIENTS)
      .refine((ids) => new Set(ids).size === ids.length, { error: "DUPLICATE_RECIPIENT" }),
    /** "Me too": N+1's own document gets the goal as well. */
    includeSelf: z.boolean(),
    goal: z.unknown(),
  })
  .strict();

export type TeamGoalInput = z.output<typeof teamGoalInputSchema>;

/**
 * Why one person cannot get the goal (v2-05 limits and the person's state). The whole assignment is
 * refused and every refused person is listed with the reason, so N+1 unticks them and saves again:
 * nobody is ever skipped silently, and nobody gets a goal the others did not.
 * - INACTIVE: deactivated or not White Collar - they cannot sign in (ACC-04).
 * - NOT_EDITABLE: "Me too" while N+1's own plan is with their validator or approved.
 * - GOALS_MAX_REACHED: the plan already holds the cycle's maximum number of goals (v2-05).
 * - TOO_MANY_GOALS: the document holds the technical maximum of goals (cancelled ones included).
 */
export const TEAM_GOAL_REFUSAL_REASONS = ["INACTIVE", "NOT_EDITABLE", "GOALS_MAX_REACHED", "TOO_MANY_GOALS"] as const;
export type TeamGoalRefusalReason = (typeof TEAM_GOAL_REFUSAL_REASONS)[number];

export interface TeamGoalRefusal {
  employeeId: number;
  reason: TeamGoalRefusalReason;
}

/** How a recipient's package takes the goal, by the status it is in. */
export type TeamGoalDelivery =
  /** SZKIC / ZWROCONY / ZMIENIONY_PRZEZ_N1, or a new document: the goal goes straight into the plan. */
  | "ADDED_TO_PLAN"
  /**
   * DO_WALIDACJI / ZATWIERDZONY: an N+1 change that the same save sends to the employee
   * (SEND_TO_EMPLOYEE), so the employee sees the goal and can adjust the weights at once.
   */
  | "SENT_TO_EMPLOYEE";

interface WeightedPlanGoal {
  state: PerformanceGoalState;
  weight: number | null;
  isTeamGoal: boolean;
  changedByManager: boolean;
}

export interface TeamGoalWeightExcess {
  /** The plan's weight total now. */
  total: number;
  /** Points to take off to reach the required sum. */
  excess: number;
}

/**
 * The employee's notice (D7): a team goal from N+1 is in the plan and the plan totals more than the
 * cycle's required sum. Null when there is nothing to adjust, or no team goal from N+1 in the plan.
 */
export function teamGoalWeightExcess(
  goals: readonly WeightedPlanGoal[],
  requiredWeightSum: number,
): TeamGoalWeightExcess | null {
  const inPlan = goals.filter((goal) => goal.state === "W_PLANIE");
  if (!inPlan.some((goal) => goal.isTeamGoal && goal.changedByManager)) return null;
  const total = inPlan.reduce((sum, goal) => sum + (goal.weight ?? 0), 0);
  return total > requiredWeightSum ? { total, excess: total - requiredWeightSum } : null;
}
