"use server";

import { refresh } from "next/cache";
import { after } from "next/server";
import type { RatingFieldIssue } from "@/domain/rating";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import { isAccessError } from "@/server/permissions";
import { correctRatingAsHr, RatingError, saveRatingAsValidator, type RatingErrorCode } from "@/server/ratings";

// Server Actions of the rating window (card v2-19): N+1 saves the rating from the team list or the
// review page; HR corrects it from the HR panel with a reason. The payload is untrusted: ratings.ts
// parses it with zod and checks the validator (or active HR) and the cycle inside the write
// transaction. The viewer always comes from the session, never from the payload. The N8 / N7 mail
// is flushed after the response (Next's `after`).

export type RatingActionErrorCode = RatingErrorCode | "FORBIDDEN" | "FAILED";

export type RatingActionResult =
  | { ok: true }
  | { ok: false; code: RatingActionErrorCode; issues: readonly RatingFieldIssue[] };

function failure(error: unknown): RatingActionResult {
  if (error instanceof RatingError) {
    // A closed cycle means the page is stale: re-render it without the window's button.
    if (error.code === "CYCLE_NOT_OPEN") refresh();
    return { ok: false, code: error.code, issues: error.issues };
  }
  // Not found and forbidden look the same to the browser: never reveal that a document exists.
  if (isAccessError(error)) {
    refresh();
    return { ok: false, code: "FORBIDDEN", issues: [] };
  }
  // Name and Prisma code only: the raw error may echo query arguments (the comments, the reason).
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "-";
  console.error(`[ratings] save failed: ${name} (${code})`);
  return { ok: false, code: "FAILED", issues: [] };
}

/** "Zapisz" of N+1: `{ documentId, performanceRating, performanceComment, potentialRating, potentialComment, noRating }`. */
export async function saveRatingAction(input: unknown): Promise<RatingActionResult> {
  const viewer = await requireEmployee();
  try {
    await saveRatingAsValidator(db(), viewer, input, { schedule: after });
  } catch (error: unknown) {
    return failure(error);
  }
  refresh();
  return { ok: true };
}

/** HR-07 "Zapisz korektę": the same fields plus `reason`. */
export async function correctRatingAction(input: unknown): Promise<RatingActionResult> {
  const viewer = await requireEmployee();
  if (!viewer.isHrAdmin) return { ok: false, code: "FORBIDDEN", issues: [] };
  try {
    await correctRatingAsHr(db(), viewer, input, { schedule: after });
  } catch (error: unknown) {
    return failure(error);
  }
  refresh();
  return { ok: true };
}
