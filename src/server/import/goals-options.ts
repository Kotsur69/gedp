import "server-only";
import { z } from "zod";
import {
  DEFAULT_GOALS_IMPORT_OPTIONS,
  GOALS_IMPORT_DATA_TYPES,
  type GoalsImportOptions,
} from "@/domain/goals-import";
import { peopleSchema } from "@/server/export/request";

// Validation of the options HR sends with a goals import (HR-11, HR-12). They come from the browser,
// so nothing is trusted: an unknown key, data type or malformed AMEI refuses the whole request.
// The people schema is the export's (HR-08), so both bulk operations accept exactly the same scopes.

const optionsSchema = z
  .object({
    limitToScope: z.boolean(),
    dataTypes: z
      .array(z.enum(GOALS_IMPORT_DATA_TYPES))
      .max(GOALS_IMPORT_DATA_TYPES.length)
      .refine((types) => new Set(types).size === types.length),
    people: peopleSchema,
    allowNonDraftDocuments: z.boolean(),
  })
  .strict()
  // With the scope on, an empty choice of data types would import nothing: refuse it as a mistake.
  .refine((options) => !options.limitToScope || options.dataTypes.length > 0);

export type ParsedGoalsImportOptions = { ok: true; options: GoalsImportOptions } | { ok: false };

/**
 * Validates and normalises the options: data types in fixed order, and with the scope switched off
 * the choice is replaced by "everything", so two requests that import the same rows plan the same.
 */
export function parseGoalsImportOptions(raw: unknown): ParsedGoalsImportOptions {
  const parsed = optionsSchema.safeParse(raw);
  if (!parsed.success) return { ok: false };
  const { limitToScope, dataTypes, people, allowNonDraftDocuments } = parsed.data;
  if (!limitToScope) return { ok: true, options: { ...DEFAULT_GOALS_IMPORT_OPTIONS, limitToScope, allowNonDraftDocuments } };
  const ordered = GOALS_IMPORT_DATA_TYPES.filter((type) => dataTypes.includes(type));
  return { ok: true, options: { limitToScope, dataTypes: ordered, people, allowNonDraftDocuments } };
}
