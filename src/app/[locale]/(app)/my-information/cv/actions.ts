"use server";

import { refresh } from "next/cache";
import type { CvFieldIssue } from "@/domain/cv";
import { requireEmployee } from "@/server/current-employee";
import {
  completeCv,
  CvError,
  deleteCvEntry,
  moveCvEntry,
  saveCvEntry,
  saveCvHeader,
  type CvErrorCode,
} from "@/server/cv";
import { db } from "@/server/db";
import { isAccessError } from "@/server/permissions";

// Server Actions of the CV editor (card v2-21). The payload is untrusted: src/server/cv.ts parses it
// with zod and scopes every write to the signed-in person, who always comes from the session and
// never from the payload. Each success re-renders the page (refresh), so the lists, order and
// "last updated" shown are the stored ones.

export type CvActionErrorCode = CvErrorCode | "NOT_FOUND" | "FAILED";

/** changed: false = the stored data was already exactly this (nothing written). */
export type CvActionResult = { ok: true; changed: boolean } | { ok: false; code: CvActionErrorCode; issues: readonly CvFieldIssue[] };

function failure(error: unknown): CvActionResult {
  if (error instanceof CvError) return { ok: false, code: error.code, issues: error.issues };
  // Someone else's (or a deleted) entry: the page is stale, show the stored state.
  if (isAccessError(error)) {
    refresh();
    return { ok: false, code: "NOT_FOUND", issues: [] };
  }
  // Name and Prisma code only: the raw error may echo query arguments (address, phone).
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "-";
  console.error(`[cv] write failed: ${name} (${code})`);
  return { ok: false, code: "FAILED", issues: [] };
}

async function run(write: () => Promise<{ changed: boolean }>): Promise<CvActionResult> {
  let changed: boolean;
  try {
    ({ changed } = await write());
  } catch (error: unknown) {
    return failure(error);
  }
  if (changed) refresh();
  return { ok: true, changed };
}

/** "Zapisz" of an entry: `{ section, id?, entry }` (no id = add). */
export async function saveCvEntryAction(input: unknown): Promise<CvActionResult> {
  const viewer = await requireEmployee();
  return run(() => saveCvEntry(db(), viewer, input));
}

/** "Usuń" after the inline confirmation: `{ section, id }`. */
export async function deleteCvEntryAction(input: unknown): Promise<CvActionResult> {
  const viewer = await requireEmployee();
  return run(() => deleteCvEntry(db(), viewer, input));
}

/** "W górę" / "W dół": `{ section, id, direction }`. */
export async function moveCvEntryAction(input: unknown): Promise<CvActionResult> {
  const viewer = await requireEmployee();
  return run(() => moveCvEntry(db(), viewer, input));
}

/** Header card "Zapisz": `{ address, phone, summary }`. */
export async function saveCvHeaderAction(input: unknown): Promise<CvActionResult> {
  const viewer = await requireEmployee();
  return run(() => saveCvHeader(db(), viewer, input));
}

/** "Oznacz CV jako kompletne": refused while the native-language rule (M2) is broken. */
export async function completeCvAction(): Promise<CvActionResult> {
  const viewer = await requireEmployee();
  return run(() => completeCv(db(), viewer));
}
