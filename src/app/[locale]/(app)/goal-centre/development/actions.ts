"use server";

import { refresh } from "next/cache";
import { after } from "next/server";
import type { DevelopmentGoalField, DevelopmentGoalInputErrorCode } from "@/domain/development-goal";
import type { GoalDraftReason } from "@/domain/performance-goal";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import {
  cancelDevelopmentGoal,
  createDevelopmentGoal,
  createDevelopmentGoalAsValidator,
  deleteDevelopmentGoal,
  DevelopmentGoalError,
  updateDevelopmentGoal,
  updateDevelopmentGoalAsValidator,
  type DevelopmentGoalErrorCode,
  type SavedDevelopmentGoal,
} from "@/server/development-goals";
import {
  cancelDevelopmentGoalAsHr,
  correctDevelopmentGoalAsHr,
  createDevelopmentGoalAsHr,
  deleteDevelopmentGoalAsHr,
} from "@/server/development-goal-hr";
import { isAccessError } from "@/server/permissions";

// Server Actions of Goal Centre Part 3. The payload is untrusted: development-goals.ts validates it
// with the shared zod schema and checks permission, document status and cycle inside the write
// transaction. The viewer always comes from the session, never from the payload.

export type DevelopmentGoalActionErrorCode = DevelopmentGoalErrorCode | "FORBIDDEN" | "FAILED";
export type DevelopmentGoalFieldErrors = Partial<Record<DevelopmentGoalField, DevelopmentGoalInputErrorCode>>;
export type DevelopmentGoalActionResult =
  /** draftReason (create / update): why "Zapisz i zamknij" kept a draft, as the server decided it (v2-08). */
  | { ok: true; draftReason?: GoalDraftReason<DevelopmentGoalField> | null }
  | { ok: false; code: DevelopmentGoalActionErrorCode; fieldErrors: DevelopmentGoalFieldErrors };

/** Rule conflicts that mean the page shows stale data: re-render it with the saved state. */
const STALE_PAGE_CODES: ReadonlySet<DevelopmentGoalErrorCode> = new Set([
  "NOT_EDITABLE",
  "GOAL_CANCELLED",
  "DOCUMENT_ALREADY_SENT",
  "DOCUMENT_NOT_SENT",
  // v2-05: the plan filled up elsewhere (another tab, HR lowered the maximum): show the hint.
  "GOALS_MAX_REACHED",
]);

function failure(error: unknown, step: string): DevelopmentGoalActionResult {
  if (error instanceof DevelopmentGoalError) {
    if (STALE_PAGE_CODES.has(error.code)) refresh();
    const fieldErrors: DevelopmentGoalFieldErrors = {};
    for (const issue of error.issues) {
      if (issue.field !== null && fieldErrors[issue.field] === undefined) fieldErrors[issue.field] = issue.code;
    }
    return { ok: false, code: error.code, fieldErrors };
  }
  // Not found and forbidden look the same to the browser: never reveal that a goal exists.
  if (isAccessError(error)) return { ok: false, code: "FORBIDDEN", fieldErrors: {} };
  // Name and Prisma code only: the raw error may echo query arguments (the person's goal text).
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "-";
  console.error(`[development-goals] ${step} failed: ${name} (${code})`);
  return { ok: false, code: "FAILED", fieldErrors: {} };
}

async function run(step: string, operation: () => Promise<unknown>): Promise<DevelopmentGoalActionResult> {
  try {
    await operation();
  } catch (error: unknown) {
    return failure(error, step);
  }
  refresh();
  return { ok: true };
}

/** create / update: also reports why the save kept a draft (null: it did not). */
async function runSave(step: string, operation: () => Promise<SavedDevelopmentGoal>): Promise<DevelopmentGoalActionResult> {
  const saved: { draftReason: GoalDraftReason<DevelopmentGoalField> | null } = { draftReason: null };
  const result = await run(step, async () => {
    saved.draftReason = (await operation()).draftReason;
  });
  return result.ok ? { ok: true, draftReason: saved.draftReason } : result;
}

/** "Zapisz i zamknij" on a new goal (AUTO: the server picks plan or draft). */
export async function createDevelopmentGoalAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return runSave("create", () => createDevelopmentGoal(db(), viewer, input));
}

/** "Zapisz i zamknij" on an existing goal (AUTO: the server picks plan or draft). */
export async function updateDevelopmentGoalAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return runSave("update", () => updateDevelopmentGoal(db(), viewer, input));
}

/** WF-04: the validator saves a changed goal (any status of an open cycle, O1). */
export async function updateDevelopmentGoalAsValidatorAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return run("validator update", () => updateDevelopmentGoalAsValidator(db(), viewer, input));
}

/**
 * v2-16: "Dodaj cel rozwojowy" on a report's review page (AUTO, applied at once). The mail to the
 * employee, committed with the goal, is sent by `after` once the response is out.
 */
export async function createDevelopmentGoalAsValidatorAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return runSave("validator create", () => createDevelopmentGoalAsValidator(db(), viewer, input, { schedule: after }));
}

/** HR-07: HR corrects a goal of any document, with a required reason (HR panel). */
export async function correctDevelopmentGoalAsHrAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return run("hr correction", () => correctDevelopmentGoalAsHr(db(), viewer, input, { schedule: after }));
}

/** v2-17: HR adds a goal to any document (AUTO like the owner), with a required reason. */
export async function createDevelopmentGoalAsHrAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return runSave("hr create", () => createDevelopmentGoalAsHr(db(), viewer, input, { schedule: after }));
}

/** v2-17: HR cancels a goal of any document, with a required reason. */
export async function cancelDevelopmentGoalAsHrAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return run("hr cancel", () => cancelDevelopmentGoalAsHr(db(), viewer, input, { schedule: after }));
}

/** v2-17: HR deletes a goal of a never-sent document (otherwise it is cancelled), with a required reason. */
export async function deleteDevelopmentGoalAsHrAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return run("hr delete", () => deleteDevelopmentGoalAsHr(db(), viewer, input, { schedule: after }));
}

/** Card trash icon - before the document is sent. */
export async function deleteDevelopmentGoalAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return run("delete", () => deleteDevelopmentGoal(db(), viewer, input));
}

/** "Anuluj cel" (G3-21) - after the document has been sent. */
export async function cancelDevelopmentGoalAction(input: unknown): Promise<DevelopmentGoalActionResult> {
  const viewer = await requireEmployee();
  return run("cancel", () => cancelDevelopmentGoal(db(), viewer, input));
}
