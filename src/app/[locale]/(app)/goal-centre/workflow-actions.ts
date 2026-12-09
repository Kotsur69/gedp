"use server";

import { refresh } from "next/cache";
import { after } from "next/server";
import type { MissingCondition } from "@/domain/closing-conditions";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import { updateGoalProgress } from "@/server/goal-progress";
import { isAccessError } from "@/server/permissions";
import { transitionDocument, WorkflowError, type WorkflowErrorCode } from "@/server/workflow";

// Server Actions of the document workflow (WF-01..06, WF-09): send / close / approve / return and the progress
// update on an approved document. The payload is untrusted: workflow.ts and goal-progress.ts parse
// it with zod and decide everything inside the write transaction. The viewer always comes from the
// session, never from the payload.

export type WorkflowActionErrorCode = WorkflowErrorCode | "FORBIDDEN" | "FAILED";
export type WorkflowActionResult =
  | { ok: true }
  | { ok: false; code: WorkflowActionErrorCode; missing: readonly MissingCondition[] };

/** The page shows a status that is no longer true: re-render it with the saved state. */
const STALE_PAGE_CODES: ReadonlySet<WorkflowErrorCode> = new Set([
  "ILLEGAL_TRANSITION",
  "CYCLE_NOT_OPEN",
  "CONDITIONS_NOT_MET",
  "NOT_EDITABLE",
  "GOAL_NOT_IN_PLAN",
  // WF-09: the structure changed since the page was drawn (a manager or substitute came or went),
  // so the other of "Wyślij do walidacji" / "Zamknij dokument" now applies.
  "NO_VALIDATOR",
  "VALIDATION_REQUIRED",
  // v2-12: N+1's pending changes appeared or went (another tab, or HR): the buttons change.
  "PENDING_MANAGER_CHANGES",
  "NO_PENDING_CHANGES",
]);

function failure(error: unknown, step: string): WorkflowActionResult {
  if (error instanceof WorkflowError) {
    if (STALE_PAGE_CODES.has(error.code)) refresh();
    return { ok: false, code: error.code, missing: error.missing };
  }
  // Not found and forbidden look the same to the browser: never reveal that a document exists.
  if (isAccessError(error)) {
    refresh();
    return { ok: false, code: "FORBIDDEN", missing: [] };
  }
  // Name and Prisma code only: the raw error may echo query arguments (the return comment).
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "-";
  console.error(`[workflow] ${step} failed: ${name} (${code})`);
  return { ok: false, code: "FAILED", missing: [] };
}

async function run(step: string, operation: () => Promise<unknown>): Promise<WorkflowActionResult> {
  try {
    await operation();
  } catch (error: unknown) {
    return failure(error, step);
  }
  refresh();
  return { ok: true };
}

/**
 * "Wyślij do walidacji" / "Zamknij dokument" / "Zatwierdź" / "Zwróć do poprawy":
 * `{ documentId, action, comment? }`.
 * The WF-07 mails committed with the status are sent by `after`, once the response is out
 * (on Vercel too, where a detached promise could be frozen with the function).
 */
export async function transitionDocumentAction(input: unknown): Promise<WorkflowActionResult> {
  const viewer = await requireEmployee();
  return run("transition", () => transitionDocument(db(), viewer, input, { schedule: after }));
}

/** Progress of a goal on an approved document: `{ part, goalId, progress }`. */
export async function updateGoalProgressAction(input: unknown): Promise<WorkflowActionResult> {
  const viewer = await requireEmployee();
  return run("update progress", () => updateGoalProgress(db(), viewer, input));
}
