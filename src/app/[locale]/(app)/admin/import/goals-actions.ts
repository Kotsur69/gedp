"use server";

import { z } from "zod";
import { requireEmployee } from "@/server/current-employee";
import { db } from "@/server/db";
import { isDemoGlobalWriteBlocked } from "@/server/demo-guard";
import { goalsImport } from "@/server/import/goals";
import { parseGoalsImportOptions } from "@/server/import/goals-options";
import { confirmImport, previewImport, type ImportCounts } from "@/server/import/pipeline";
import {
  failureCode,
  fileSchema,
  fingerprintSchema,
  readFile,
  validationCode,
  type ImportActionErrorCode,
} from "./action-helpers";
import { toGoalsPreviewView, type GoalsPreviewView } from "./goals-preview-view";

// Server Actions of the "Cele i dokumenty" import tab (HR-11, HR-12). Same contract as the structure
// import (actions.ts): HR is checked here and again in the pipeline against the live row; preview
// writes NOTHING; confirm re-plans the same file WITH THE SAME OPTIONS and writes only if the
// fingerprint (which covers the scope and the override) matches the preview HR saw.
// The options travel as one JSON field and are validated by parseGoalsImportOptions; anything
// malformed is INVALID_REQUEST before the file is even read.

const MAX_OPTIONS_LENGTH = 50_000;

const optionsField = z
  .string()
  .max(MAX_OPTIONS_LENGTH)
  .transform((text, ctx) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "INVALID_REQUEST" });
      return z.NEVER;
    }
  });

const previewSchema = z.object({ file: fileSchema, options: optionsField });
const confirmSchema = z.object({ file: fileSchema, options: optionsField, fingerprint: fingerprintSchema });

export type GoalsPreviewResult = { ok: true; preview: GoalsPreviewView } | { ok: false; code: ImportActionErrorCode };
export type GoalsConfirmResult = { ok: true; counts: ImportCounts } | { ok: false; code: ImportActionErrorCode };

/** Step 1: parse, validate and diff the workbook within HR's scope. Writes nothing. */
export async function previewGoalsImport(formData: FormData): Promise<GoalsPreviewResult> {
  const viewer = await requireEmployee();
  if (!viewer.isHrAdmin) return { ok: false, code: "FORBIDDEN" };
  const parsed = previewSchema.safeParse({ file: formData.get("file"), options: formData.get("options") });
  if (!parsed.success) return { ok: false, code: validationCode(parsed.error) };
  const options = parseGoalsImportOptions(parsed.data.options);
  if (!options.ok) return { ok: false, code: "INVALID_REQUEST" };
  try {
    const preview = await previewImport(db(), goalsImport, viewer, await readFile(parsed.data.file), options.options);
    return { ok: true, preview: toGoalsPreviewView(preview) };
  } catch (error: unknown) {
    return { ok: false, code: failureCode(error, "goals preview") };
  }
}

/** Step 2, "Zatwierdź import": writes the valid in-scope rows of the file and options HR previewed. */
export async function confirmGoalsImport(formData: FormData): Promise<GoalsConfirmResult> {
  const viewer = await requireEmployee();
  if (!viewer.isHrAdmin || isDemoGlobalWriteBlocked()) return { ok: false, code: "FORBIDDEN" };
  const parsed = confirmSchema.safeParse({
    file: formData.get("file"),
    options: formData.get("options"),
    fingerprint: formData.get("fingerprint"),
  });
  if (!parsed.success) return { ok: false, code: validationCode(parsed.error) };
  const options = parseGoalsImportOptions(parsed.data.options);
  if (!options.ok) return { ok: false, code: "INVALID_REQUEST" };
  try {
    const request = { mode: "IMPORT_VALID_ROWS" as const, fingerprint: parsed.data.fingerprint };
    const result = await confirmImport(db(), goalsImport, viewer, await readFile(parsed.data.file), request, options.options);
    // IMPORT_VALID_ROWS never yields REJECTED; guard so a pipeline change cannot report a fake success.
    if (result.status !== "IMPORTED") return { ok: false, code: "FAILED" };
    return { ok: true, counts: result.counts };
  } catch (error: unknown) {
    return { ok: false, code: failureCode(error, "goals confirm") };
  }
}
