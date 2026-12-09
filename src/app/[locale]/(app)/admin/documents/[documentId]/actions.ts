"use server";

import { refresh } from "next/cache";
import { after } from "next/server";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import {
  correctBhpCommitmentAsHr,
  GroupGoalError,
  setGroupGoalAcknowledgementAsHr,
  type GroupGoalErrorCode,
} from "@/server/group-goals";
import { isAccessError } from "@/server/permissions";

// Server Actions of the HR-07 / v2-17 Part 1 corrections: the BHP commitment text and the
// Leadership / Company values acknowledgements. The payload is untrusted: group-goals.ts parses it
// with zod, checks the reason and re-checks HR against the live row inside the write transaction.
// The viewer always comes from the session, never from the payload. The N7 mail is flushed after
// the response (Next's `after`). The Part 2 and Part 3 corrections reuse the goal actions
// (*GoalAsHrAction in goal-centre).

export type BhpCorrectionErrorCode = GroupGoalErrorCode | "FORBIDDEN" | "FAILED";
export type BhpCorrectionResult = { ok: true } | { ok: false; code: BhpCorrectionErrorCode };

function failure(error: unknown): BhpCorrectionResult {
  // No refresh on NOT_ACKNOWLEDGED: the re-rendered row would drop the window before HR reads why.
  if (error instanceof GroupGoalError) return { ok: false, code: error.code };
  if (isAccessError(error)) return { ok: false, code: "FORBIDDEN" };
  // Name and Prisma code only: the raw error may echo query arguments (the commitment, the reason).
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "-";
  console.error(`[admin/documents] Group goal correction failed: ${name} (${code})`);
  return { ok: false, code: "FAILED" };
}

/** "Zapisz korektę" of the BHP commitment: `{ documentId, templateId, commitment, reason }`. */
export async function correctBhpCommitmentAction(input: unknown): Promise<BhpCorrectionResult> {
  const viewer = await requireEmployee();
  if (!viewer.isHrAdmin) return { ok: false, code: "FORBIDDEN" };
  try {
    await correctBhpCommitmentAsHr(db(), viewer, input, { schedule: after });
  } catch (error: unknown) {
    return failure(error);
  }
  refresh();
  return { ok: true };
}

/** v2-17 "Oznacz jako potwierdzone" / "Cofnij potwierdzenie": `{ documentId, templateId, acknowledged, reason }`. */
export async function setGroupGoalAcknowledgementAction(input: unknown): Promise<BhpCorrectionResult> {
  const viewer = await requireEmployee();
  if (!viewer.isHrAdmin) return { ok: false, code: "FORBIDDEN" };
  try {
    await setGroupGoalAcknowledgementAsHr(db(), viewer, input, { schedule: after });
  } catch (error: unknown) {
    return failure(error);
  }
  refresh();
  return { ok: true };
}
