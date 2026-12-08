import type { GoalsImportDataType } from "@/domain/goals-import";

// Column map of the goals and documents import file (HR-11). PROPOSED format, not confirmed by HR
// (Q-14, "Historia wersji oraz md/Wymagania/07_Panel_HR_raporty_statystyki.md"):
//
//   one .xlsx workbook, one worksheet per data type; every row is keyed by employee AMEI + cycle year.
//
// Sheet names and headers are the ones the HR-08 export writes (src/server/export/sheets.ts), so an
// export of the same data types is a ready-made template: export, edit in Excel, import. Columns the
// export adds for reading only (imie, nazwisko, dzial, utworzono...) are ignored. `id_celu` is the
// only import-only column: the database id of a goal, to change a goal whose title also changes.
//
// When HR delivers the real format, change the sheet names, headers and literals HERE - the importer
// only uses the field names.

export interface GoalsColumn {
  /** Header in the file; matched trimmed and case-insensitively. */
  header: string;
  /** The column must exist in the sheet. An absent optional column keeps the stored value (new: default). */
  columnRequired: boolean;
  /** Former headers still accepted, so files written before a rename keep importing. */
  aliases?: readonly string[];
}

const required = (header: string): GoalsColumn => ({ header, columnRequired: true });
const optional = (header: string): GoalsColumn => ({ header, columnRequired: false });

export const PERFORMANCE_GOAL_COLUMNS = {
  year: required("rok"),
  amei: required("amei"),
  goalId: optional("id_celu"),
  title: required("tytul"),
  description: optional("opis"),
  // Shown as "Dokument kontrolny" since D9 (plan v2); "mierniki" is the pre-D9 header.
  measures: { ...optional("dokument_kontrolny"), aliases: ["mierniki"] },
  // target_type.code of the cycle (e.g. TEKST); empty = the default type, as in the goal form.
  targetType: optional("typ_wartosci"),
  target: optional("wartosc_docelowa"),
  // v2-06 (D6): the goal runs from data_rozpoczecia to termin; same header as the Part 3 sheet.
  startDate: optional("data_rozpoczecia"),
  dueDate: optional("termin"),
  // Whole percent 0-100, as the export writes it.
  progress: optional("postep_proc"),
  weight: optional("waga_proc"),
  // SZKIC or W_PLANIE; empty = keep (new goal: SZKIC).
  state: optional("stan"),
} as const satisfies Record<string, GoalsColumn>;

export const DEVELOPMENT_GOAL_COLUMNS = {
  year: required("rok"),
  amei: required("amei"),
  goalId: optional("id_celu"),
  // Catalogue entries by their Polish or English name, as HR set them up for the cycle (G3-20).
  competency: required("kompetencja"),
  // v2-07: a competency typed by hand, used instead of "kompetencja" (fill one of the two). A file
  // without this column keeps the stored text, unless "kompetencja" names a catalogue entry.
  competencyCustom: optional("kompetencja_wlasna"),
  developmentArea: optional("obszar_rozwoju"),
  actionTitle: required("dzialanie"),
  actionDescription: optional("opis"),
  startDate: optional("data_rozpoczecia"),
  endDate: optional("data_zakonczenia"),
  progress: optional("postep_proc"),
  state: optional("stan"),
} as const satisfies Record<string, GoalsColumn>;

export const GROUP_GOAL_COLUMNS = {
  year: required("rok"),
  amei: required("amei"),
  // PRZYWODZTWO, WARTOSCI or BHP: the cycle's Group goal of that type.
  goalType: required("typ_celu"),
  acknowledged: required("potwierdzono"),
  // BHP only: the owner's "Believe in Zero" commitment.
  hsCommitment: optional("zobowiazanie_bhp"),
} as const satisfies Record<string, GoalsColumn>;

export type PerformanceGoalField = keyof typeof PERFORMANCE_GOAL_COLUMNS;
export type DevelopmentGoalField = keyof typeof DEVELOPMENT_GOAL_COLUMNS;
export type GroupGoalField = keyof typeof GROUP_GOAL_COLUMNS;

export interface GoalsColumnsByType {
  performanceGoals: Readonly<Record<PerformanceGoalField, GoalsColumn>>;
  developmentGoals: Readonly<Record<DevelopmentGoalField, GoalsColumn>>;
  groupGoals: Readonly<Record<GroupGoalField, GoalsColumn>>;
}

export const GOALS_COLUMNS: GoalsColumnsByType = {
  performanceGoals: PERFORMANCE_GOAL_COLUMNS,
  developmentGoals: DEVELOPMENT_GOAL_COLUMNS,
  groupGoals: GROUP_GOAL_COLUMNS,
};

/** Worksheet name per data type (matched trimmed and case-insensitively). Same as the HR-08 export. */
export const GOALS_SHEET_NAMES: Readonly<Record<GoalsImportDataType, string>> = {
  groupGoals: "Cele Grupy",
  performanceGoals: "Cele wydajnościowe",
  developmentGoals: "Cele rozwojowe",
};

/** Goal states a file may set. ANULOWANY is not importable: cancelling stays a deliberate action. */
export const IMPORTABLE_GOAL_STATES = ["SZKIC", "W_PLANIE"] as const;

/** Group goal types (GroupGoalType in prisma/schema.prisma). */
export const GROUP_GOAL_TYPES = ["PRZYWODZTWO", "WARTOSCI", "BHP"] as const;

/** Progress is a whole percent. */
export const PROGRESS_MIN = 0;
export const PROGRESS_MAX = 100;
