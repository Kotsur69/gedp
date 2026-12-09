"use server";

import { refresh } from "next/cache";
import { after } from "next/server";
import type { GoalField, GoalInputErrorCode } from "@/domain/performance-goal";
import type { TeamGoalRefusal } from "@/domain/team-goal";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import { HTTP_BAD_REQUEST, PerformanceGoalError } from "@/server/performance-goals";
import { isAccessError } from "@/server/permissions";
import { assignTeamGoal, TeamGoalError, type TeamGoalErrorCode } from "@/server/team-goals";

// Server Action of "Nowy cel zespołowy" (v2-15). The payload is untrusted: team-goals.ts parses it
// with zod and checks scope, cycle and limits inside the write transaction. The viewer always comes
// from the session, never from the payload.

export type TeamGoalActionErrorCode = TeamGoalErrorCode | "FORBIDDEN" | "FAILED";
export type TeamGoalFieldErrors = Partial<Record<GoalField, GoalInputErrorCode>>;

export type TeamGoalActionResult =
  | { ok: true; count: number }
  | { ok: false; code: TeamGoalActionErrorCode; fieldErrors: TeamGoalFieldErrors; refusals: readonly TeamGoalRefusal[] };

function failed(
  code: TeamGoalActionErrorCode,
  extra: { fieldErrors?: TeamGoalFieldErrors; refusals?: readonly TeamGoalRefusal[] } = {},
): TeamGoalActionResult {
  return { ok: false, code, fieldErrors: extra.fieldErrors ?? {}, refusals: extra.refusals ?? [] };
}

function failure(error: unknown): TeamGoalActionResult {
  // A payload error (400) points at fields; a 409 here (the "Tekst" type missing from the cycle) is
  // a configuration fault the form cannot fix, so it is logged and reported as a failure.
  if (error instanceof PerformanceGoalError && error.status === HTTP_BAD_REQUEST) {
    const fieldErrors: TeamGoalFieldErrors = {};
    for (const issue of error.issues) {
      if (issue.field !== null && fieldErrors[issue.field] === undefined) fieldErrors[issue.field] = issue.code;
    }
    return failed("INVALID_INPUT", { fieldErrors });
  }
  if (error instanceof TeamGoalError) {
    // A refused person or a closed cycle means the page is stale (statuses, limits): re-render it.
    if (error.code !== "INVALID_INPUT") refresh();
    return failed(error.code, { refusals: error.refusals });
  }
  // Not found and forbidden look the same to the browser: never reveal that a person exists.
  if (isAccessError(error)) {
    refresh();
    return failed("FORBIDDEN");
  }
  // Name and Prisma code only: the raw error may echo query arguments (the goal's text).
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "-";
  console.error(`[team-goals] assign failed: ${name} (${code})`);
  return failed("FAILED");
}

/**
 * "Przypisz cel": `{ cycleId, recipientIds, includeSelf, goal }`. The N5 mails committed with the
 * goals are sent by `after`, once the response is out.
 */
export async function assignTeamGoalAction(input: unknown): Promise<TeamGoalActionResult> {
  const viewer = await requireEmployee();
  try {
    const assignment = await assignTeamGoal(db(), viewer, input, { schedule: after });
    refresh();
    return { ok: true, count: assignment.copies.length + (assignment.ownGoalId === null ? 0 : 1) };
  } catch (error: unknown) {
    return failure(error);
  }
}
