import "server-only";
import { CV_FIELD_SPECS, CV_SECTIONS, type CvValue } from "@/domain/cv";
import type { CvView } from "@/server/cv";
import { BOOLEAN_FALSE, BOOLEAN_TRUE } from "@/server/import/structure-columns";
import { formatTimestamp, type Cell, type SheetTable } from "./sheets";

// v2-21: the CV in the personal data export (SEC-04, export/employee-data.ts) - and ONLY there: the
// header holds address and phone (personal data), so no HR-08 export type or report includes it.
// Two sheets: the header as one row, and every section entry as one row per field ("long" layout:
// sekcja, pozycja, pole, wartosc), so seven differently shaped lists fit one stable table.

export const CV_SHEET_NAMES = { header: "CV - dane osobowe", entries: "CV - sekcje" } as const;

const HEADER_COLUMNS = ["adres", "telefon", "podsumowanie", "cv_zaktualizowane", "cv_oznaczone_jako_kompletne"] as const;
const ENTRY_COLUMNS = ["sekcja", "pozycja", "pole", "wartosc"] as const;

function cell(value: CvValue): Cell {
  if (typeof value === "boolean") return value ? BOOLEAN_TRUE : BOOLEAN_FALSE;
  return value;
}

export function cvSheets(cv: CvView): SheetTable[] {
  const { profile } = cv;
  const header: SheetTable = {
    name: CV_SHEET_NAMES.header,
    headers: HEADER_COLUMNS,
    rows: [
      [
        profile.address,
        profile.phone,
        profile.summary,
        profile.updatedAt ? formatTimestamp(profile.updatedAt) : null,
        profile.completedAt ? formatTimestamp(profile.completedAt) : null,
      ],
    ],
  };
  const rows: Cell[][] = CV_SECTIONS.flatMap((section) =>
    cv.sections[section].flatMap((entry, index) =>
      CV_FIELD_SPECS[section].map((spec): Cell[] => [section, index + 1, spec.name, cell(entry.values[spec.name] ?? null)]),
    ),
  );
  return [header, { name: CV_SHEET_NAMES.entries, headers: ENTRY_COLUMNS, rows }];
}

/** How many CV entries the export holds (for its audit row). */
export const countCvEntries = (cv: CvView): number =>
  CV_SECTIONS.reduce((sum, section) => sum + cv.sections[section].length, 0);
