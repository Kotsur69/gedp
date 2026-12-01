import type { PeopleScope } from "@/domain/data-export";

// Bulk import of goals and documents (HR-11) with scope selection (HR-12): the vocabulary shared by
// the import screen and the server. Pure and client-safe; the server validates every request again
// (src/server/import/goals-options.ts).
//
// Q-14 is open: HR has not confirmed whether the HR-12 scope applies to imports at all. It is
// therefore behind ONE clearly named switch, `limitToScope`, that defaults ON. Off = every data type
// and every person in the file is imported.

/** WHAT can be imported; names match the HR-08 export data types (and its sheet names). */
export const GOALS_IMPORT_DATA_TYPES = ["groupGoals", "performanceGoals", "developmentGoals"] as const;
export type GoalsImportDataType = (typeof GOALS_IMPORT_DATA_TYPES)[number];

export interface GoalsImportOptions {
  /** HR-12 scope applies to this import (Q-14 open). Default ON. */
  limitToScope: boolean;
  /** Data types to import; rows of other sheets are listed as skipped. Ignored when limitToScope is off. */
  dataTypes: GoalsImportDataType[];
  /** People to import; rows of other people are listed as skipped. Ignored when limitToScope is off. */
  people: PeopleScope;
  /**
   * Explicit override: allow changes in documents that are no longer SZKIC (sent, returned, approved).
   * Off = rows for such documents are errors and nothing in them changes.
   */
  allowNonDraftDocuments: boolean;
}

export const DEFAULT_GOALS_IMPORT_OPTIONS: GoalsImportOptions = {
  limitToScope: true,
  dataTypes: [...GOALS_IMPORT_DATA_TYPES],
  people: { kind: "all" },
  allowNonDraftDocuments: false,
};

/** Why a row was left out (HR-12); translated by the screen. */
export const SKIP_REASONS = ["DATA_TYPE_NOT_SELECTED", "PERSON_NOT_SELECTED", "UNKNOWN_SHEET"] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];
