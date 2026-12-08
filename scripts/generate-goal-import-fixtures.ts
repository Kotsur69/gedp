// Generates the SYNTHETIC goals and documents import fixtures (HR-11) in tests/fixtures/import/goals/:
//   world.json        - the database state the fixtures are planned against (a GoalsSnapshot)
//   *.xlsx            - one workbook per case, in the proposed format (src/server/import/goals-columns.ts)
//   expectations.json - the exact errors (sheet, line, column, code) every workbook must produce
// All people and texts are fictional. Run: npm run fixtures:import-goals - the output is committed;
// re-run after changing this file.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ExcelJS from "exceljs";

const OUT_DIR = join(process.cwd(), "tests", "fixtures", "import", "goals");
const YEAR = 2027;

const SHEET = { perf: "Cele wydajnościowe", dev: "Cele rozwojowe", group: "Cele Grupy" } as const;
// Headers in export order (src/server/export/sheets.ts) plus `id_celu`; imie / nazwisko / dzial are ignored.
// `mierniki` is the pre-D9 header of `dokument_kontrolny`: kept here so the fixtures prove old files still import.
const HEADERS = {
  perf: ["rok", "amei", "imie", "nazwisko", "dzial", "id_celu", "tytul", "opis", "mierniki", "typ_wartosci",
    "wartosc_docelowa", "data_rozpoczecia", "termin", "postep_proc", "waga_proc", "stan"],
  dev: ["rok", "amei", "imie", "nazwisko", "dzial", "id_celu", "obszar_rozwoju", "kompetencja", "dzialanie", "opis",
    "data_rozpoczecia", "data_zakonczenia", "postep_proc", "stan"],
  group: ["rok", "amei", "imie", "nazwisko", "dzial", "typ_celu", "tresc", "potwierdzono", "data_potwierdzenia",
    "zobowiazanie_bhp"],
} as const;

type Cell = string | number | Date;
type Row = Record<string, Cell>;
type SheetKind = keyof typeof SHEET;

const amei = (n: number) => `AM${String(90000 + n).padStart(7, "0")}`;

// ---------------------------------------------------------------------------
// World (the database the fixtures are planned against)
// ---------------------------------------------------------------------------

const PEOPLE = [
  { id: 1, amei: amei(1), name: "Anna Nowak", department: "Produkcja" },
  { id: 2, amei: amei(2), name: "Piotr Kowalczyk", department: "Produkcja" },
  { id: 3, amei: amei(3), name: "Ewa Zielińska", department: "HR" },
  { id: 4, amei: amei(4), name: "Tomasz Wójcik", department: "Finanse" },
  { id: 5, amei: amei(5), name: "Monika Krawczyk", department: "Finanse" },
];
const person = (n: number) => PEOPLE[n - 1];

const perfGoal = (id: number, title: string, extra: Record<string, unknown> = {}) => ({
  id, title, description: null, measures: null, startDate: null, dueDate: null, targetTypeId: 1, target: null, weight: null,
  progress: 0, state: "SZKIC", ...extra,
});

const WORLD = {
  employees: PEOPLE,
  cycles: [
    {
      id: 1,
      year: YEAR,
      status: "OTWARTY",
      // v2-05: no limits here; goals.test.ts sets them on a copy of this world.
      maxPerformanceGoals: null,
      maxDevelopmentGoals: null,
      minGoalWeight: 0,
      targetTypes: [
        { id: 1, code: "TEKST", namePl: "Tekst", nameEn: "Text", isNumeric: false, isActive: true },
        { id: 2, code: "LICZBA", namePl: "Liczba", nameEn: "Number", isNumeric: true, isActive: true },
        { id: 3, code: "PROCENT", namePl: "Procent", nameEn: "Percent", isNumeric: true, isActive: false },
      ],
      competencies: [
        { id: 11, namePl: "Komunikacja", nameEn: "Communication", isActive: true },
        { id: 12, namePl: "Przywództwo zespołu", nameEn: "Team leadership", isActive: false },
      ],
      developmentAreas: [
        { id: 21, namePl: "Obecna rola", nameEn: "Current role", isActive: true },
        { id: 22, namePl: "Przyszła rola", nameEn: "Future role", isActive: true },
      ],
      groupGoalTemplates: [
        { id: 31, type: "PRZYWODZTWO" },
        { id: 32, type: "WARTOSCI" },
        { id: 33, type: "BHP" },
      ],
    },
    // Last year's cycle is closed: the forms do not change it, and neither does the import.
    {
      id: 2,
      year: YEAR - 1,
      status: "ZAMKNIETY",
      maxPerformanceGoals: null,
      maxDevelopmentGoals: null,
      minGoalWeight: 0,
      targetTypes: [],
      competencies: [],
      developmentAreas: [],
      groupGoalTemplates: [],
    },
  ],
  documents: [
    {
      id: 1001, employeeId: 1, cycleId: 1, status: "SZKIC",
      performanceGoals: [
        perfGoal(101, "Obniżyć koszty energii", {
          description: "Mniej energii na tonę", measures: "kWh/t", startDate: `${YEAR}-02-01`, dueDate: `${YEAR}-12-31`,
          target: "Raport",
          weight: 40, state: "W_PLANIE",
        }),
        perfGoal(102, "Szkolenie zespołu", { weight: 10 }),
        perfGoal(104, "Stary cel", { state: "ANULOWANY" }),
      ],
      developmentGoals: [
        {
          id: 201, competencyId: 11, competencyCustom: null, developmentAreaId: 21, actionTitle: "Kurs Excel", actionDescription: null,
          startDate: `${YEAR}-02-01`, endDate: `${YEAR}-06-30`, progress: 0, state: "SZKIC",
        },
      ],
      acks: [{ templateId: 31, hsCommitment: null }],
    },
    {
      id: 1002, employeeId: 2, cycleId: 1, status: "SZKIC",
      performanceGoals: [perfGoal(105, "Raport miesięczny"), perfGoal(106, "Raport miesięczny")],
      developmentGoals: [], acks: [],
    },
    {
      id: 1003, employeeId: 3, cycleId: 1, status: "DO_WALIDACJI",
      performanceGoals: [perfGoal(103, "Wdrożyć system")], developmentGoals: [], acks: [],
    },
    // AM0090004 has no document in 2027: the import creates one.
    {
      id: 1005, employeeId: 5, cycleId: 1, status: "ZATWIERDZONY",
      performanceGoals: [], developmentGoals: [], acks: [{ templateId: 33, hsCommitment: "Zgłaszam każde zagrożenie" }],
    },
  ],
};

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function who(n: number): Row {
  const p = person(n);
  const [imie, nazwisko] = p.name.split(" ");
  return { rok: YEAR, amei: p.amei, imie, nazwisko, dzial: p.department };
}

const perfRow = (n: number, fields: Row): Row => ({ ...who(n), typ_wartosci: "TEKST", stan: "SZKIC", ...fields });
const devRow = (n: number, fields: Row): Row => ({ ...who(n), obszar_rozwoju: "Obecna rola", kompetencja: "Komunikacja", stan: "SZKIC", ...fields });
const groupRow = (n: number, fields: Row): Row => ({ ...who(n), ...fields });

/** A complete goal "in the plan": every field the PLAN mode requires. */
const planned = (title: string, extra: Row = {}): Row => ({
  tytul: title, opis: "Opis celu", mierniki: "Miernik", typ_wartosci: "TEKST", wartosc_docelowa: "Raport",
  data_rozpoczecia: `${YEAR}-02-01`, termin: `${YEAR}-11-30`, postep_proc: 0, waga_proc: 20, stan: "W_PLANIE",
  ...extra,
});

const VALID: Partial<Record<SheetKind, Row[]>> = {
  perf: [
    // line 2: goal 101 by id: title and progress change
    perfRow(1, { id_celu: 101, ...planned("Obniżyć koszty energii o 5%", {
      opis: "Mniej energii na tonę", mierniki: "kWh/t", termin: new Date(Date.UTC(YEAR, 11, 31)), postep_proc: 50, waga_proc: 40,
    }) }),
    // line 3: goal 102 matched by title (other case): weight changes
    perfRow(1, { tytul: "szkolenie ZESPOŁU", waga_proc: 20 }),
    // line 4: new numeric goal; decimal comma is stored with a dot
    perfRow(2, planned("Skrócić czas przezbrojenia", { typ_wartosci: "LICZBA", wartosc_docelowa: "12,5", termin: `${YEAR}-09-30`, waga_proc: 30 })),
    // line 5: new draft for a person without a document (the document is created)
    perfRow(4, { tytul: "Przygotować budżet działu" }),
  ],
  dev: [
    // line 2: goal 201 matched by title: description changes
    devRow(1, { dzialanie: "Kurs Excel", opis: "Poziom zaawansowany", data_rozpoczecia: `${YEAR}-02-01`, data_zakonczenia: `${YEAR}-06-30` }),
    // line 3: new goal in the plan, catalogue names in English
    devRow(2, {
      obszar_rozwoju: "Current role", kompetencja: "Communication", dzialanie: "Mentoring", opis: "Sesje co miesiąc",
      data_rozpoczecia: `${YEAR}-03-01`, data_zakonczenia: `${YEAR}-12-15`, stan: "W_PLANIE",
    }),
  ],
  group: [
    groupRow(1, { typ_celu: "PRZYWODZTWO", potwierdzono: "TAK" }), // line 2: already acknowledged -> unchanged
    groupRow(1, { typ_celu: "BHP", potwierdzono: "TAK", zobowiazanie_bhp: "Zawsze używam środków ochrony" }), // line 3: new
    groupRow(2, { typ_celu: "WARTOSCI", potwierdzono: "NIE" }), // line 4: not acknowledged -> unchanged
  ],
};

interface ExpectedIssue {
  sheet: string | null;
  line: number | null;
  column: string | null;
  code: string;
}
interface Fixture {
  file: string;
  sheets: Partial<Record<SheetKind, Row[]>>;
  /** Extra sheets that are not part of the format (e.g. from an export). */
  extraSheets?: Record<string, Row[]>;
  /** Sheets written with these headers instead of the full list. */
  headers?: Partial<Record<SheetKind, string[]>>;
  errors: ExpectedIssue[];
  fileErrors?: ExpectedIssue[];
}

const perfError = (line: number, column: string | null, code: string): ExpectedIssue => ({ sheet: SHEET.perf, line, column, code });
const devError = (line: number, column: string | null, code: string): ExpectedIssue => ({ sheet: SHEET.dev, line, column, code });
const groupError = (line: number, column: string | null, code: string): ExpectedIssue => ({ sheet: SHEET.group, line, column, code });

const tooMany = Array.from({ length: 51 }, (_, i) => perfRow(4, { tytul: `Cel numer ${i + 1}` }));

const FIXTURES: Fixture[] = [
  { file: "valid", sheets: VALID, extraSheets: { Pracownicy: [{ amei: amei(1) }] }, errors: [] },
  {
    file: "weight-invalid",
    sheets: { perf: [
      perfRow(2, planned("Cel A", { waga_proc: 0 })),
      perfRow(2, planned("Cel B", { waga_proc: "12,5" })),
      perfRow(2, planned("Cel C", { waga_proc: 101 })),
      perfRow(2, planned("Cel D", { waga_proc: "dużo" })),
    ] },
    errors: [2, 3, 4, 5].map((line) => perfError(line, "waga_proc", "WEIGHT_INVALID")),
  },
  {
    file: "due-date",
    sheets: { perf: [
      perfRow(2, planned("Cel A", { termin: `${YEAR - 1}-12-31` })),
      perfRow(2, planned("Cel B", { termin: `31.12.${YEAR}` })),
      // v2-06: the range runs backwards / starts before the cycle year
      perfRow(2, planned("Cel C", { data_rozpoczecia: `${YEAR}-10-01`, termin: `${YEAR}-09-30` })),
      perfRow(2, planned("Cel D", { data_rozpoczecia: `${YEAR - 1}-12-01` })),
    ] },
    errors: [
      perfError(2, "termin", "DATE_OUTSIDE_CYCLE"),
      perfError(3, "termin", "DATE_INVALID"),
      perfError(4, "termin", "DATE_RANGE_INVALID"),
      perfError(5, "data_rozpoczecia", "DATE_OUTSIDE_CYCLE"),
    ],
  },
  {
    file: "target-type",
    sheets: { perf: [
      perfRow(2, planned("Cel A", { typ_wartosci: "KWOTA" })),
      perfRow(2, planned("Cel B", { typ_wartosci: "PROCENT", wartosc_docelowa: "15" })),
      perfRow(2, planned("Cel C", { typ_wartosci: "LICZBA", wartosc_docelowa: "kilka" })),
    ] },
    errors: [
      perfError(2, "typ_wartosci", "TARGET_TYPE_INVALID"),
      perfError(3, "typ_wartosci", "TARGET_TYPE_INVALID"),
      perfError(4, "wartosc_docelowa", "TARGET_NOT_NUMBER"),
    ],
  },
  {
    file: "competency",
    sheets: { dev: [
      devRow(2, { kompetencja: "Nieznana kompetencja", dzialanie: "Akcja A" }),
      devRow(2, { kompetencja: "Przywództwo zespołu", dzialanie: "Akcja B" }),
      devRow(2, { dzialanie: "Akcja C", data_rozpoczecia: `${YEAR}-05-01`, data_zakonczenia: `${YEAR}-04-01` }),
      devRow(2, { dzialanie: "Akcja D", data_rozpoczecia: `${YEAR - 1}-12-01`, data_zakonczenia: `${YEAR}-01-31` }),
      devRow(2, { obszar_rozwoju: "Nieznany obszar", dzialanie: "Akcja E" }),
    ] },
    errors: [
      devError(2, "kompetencja", "COMPETENCY_INVALID"),
      devError(3, "kompetencja", "COMPETENCY_INACTIVE"),
      devError(4, "data_zakonczenia", "END_BEFORE_START"),
      devError(5, "data_rozpoczecia", "DATE_OUTSIDE_CYCLE"),
      devError(6, "obszar_rozwoju", "AREA_INVALID"),
    ],
  },
  {
    file: "unknown-employee",
    sheets: { perf: [
      perfRow(1, { amei: "AM0099999", tytul: "Cel A" }),
      perfRow(1, { amei: "AM-1", tytul: "Cel B" }),
      perfRow(1, { amei: "", tytul: "Cel C" }),
    ] },
    errors: [perfError(2, "amei", "UNKNOWN_EMPLOYEE"), perfError(3, "amei", "INVALID_AMEI"), perfError(4, "amei", "REQUIRED")],
  },
  {
    file: "unknown-cycle",
    sheets: { perf: [
      perfRow(1, { rok: 2019, tytul: "Cel A" }),
      perfRow(1, { rok: "27", tytul: "Cel B" }),
      perfRow(4, { rok: YEAR - 1, tytul: "Cel C" }),
    ] },
    errors: [perfError(2, "rok", "UNKNOWN_CYCLE"), perfError(3, "rok", "INVALID_YEAR"), perfError(4, "rok", "CYCLE_NOT_OPEN")],
  },
  {
    file: "required-fields",
    sheets: { perf: [perfRow(2, { tytul: "" }), perfRow(2, planned("Cel B", { waga_proc: "" }))] },
    errors: [perfError(2, "tytul", "TITLE_REQUIRED"), perfError(3, "waga_proc", "WEIGHT_REQUIRED")],
  },
  {
    file: "document-not-draft",
    sheets: { perf: [perfRow(3, { id_celu: 103, tytul: "Wdrożyć system w całej firmie" })], group: [groupRow(5, { typ_celu: "BHP", potwierdzono: "TAK", zobowiazanie_bhp: "Nowe zobowiązanie" })] },
    errors: [perfError(2, null, "DOCUMENT_NOT_DRAFT"), groupError(2, null, "DOCUMENT_NOT_DRAFT")],
  },
  {
    file: "duplicate-row",
    sheets: { perf: [
      perfRow(2, { tytul: "Nowy cel" }),
      perfRow(2, { tytul: "nowy cel" }),
      perfRow(1, { id_celu: 102, tytul: "Szkolenie zespołu" }),
      perfRow(1, { tytul: "Szkolenie zespołu", waga_proc: 15 }),
    ] },
    errors: [perfError(3, null, "DUPLICATE_ROW"), perfError(5, null, "DUPLICATE_ROW")],
  },
  {
    file: "goal-id",
    sheets: { perf: [
      perfRow(1, { id_celu: 103, tytul: "Cel innej osoby" }),
      perfRow(1, { id_celu: "abc", tytul: "Cel B" }),
      perfRow(1, { id_celu: 104, tytul: "Stary cel" }),
      perfRow(2, { tytul: "Raport miesięczny" }),
    ] },
    errors: [
      perfError(2, "id_celu", "GOAL_NOT_FOUND"),
      perfError(3, "id_celu", "GOAL_ID_INVALID"),
      perfError(4, "id_celu", "GOAL_CANCELLED"),
      perfError(5, "tytul", "AMBIGUOUS_GOAL"),
    ],
  },
  {
    file: "state-progress",
    sheets: { perf: [
      perfRow(2, { tytul: "Cel A", stan: "ANULOWANY" }),
      perfRow(2, { tytul: "Cel B", postep_proc: 150 }),
      // goal 101 is in the plan; the forms never take a goal out of the plan
      perfRow(1, { id_celu: 101, tytul: "Obniżyć koszty energii", stan: "SZKIC" }),
    ] },
    errors: [perfError(2, "stan", "STATE_INVALID"), perfError(3, "postep_proc", "PROGRESS_INVALID"), perfError(4, "stan", "STATE_DOWNGRADE")],
  },
  {
    file: "group-goals",
    sheets: { group: [
      groupRow(2, { typ_celu: "BHP", potwierdzono: "TAK" }),
      groupRow(1, { typ_celu: "PRZYWODZTWO", potwierdzono: "NIE" }),
      groupRow(2, { typ_celu: "WARTOSCI", potwierdzono: "TAK", zobowiazanie_bhp: "Tekst" }),
      groupRow(2, { typ_celu: "INNY", potwierdzono: "TAK" }),
      groupRow(2, { typ_celu: "PRZYWODZTWO", potwierdzono: "może" }),
    ] },
    errors: [
      groupError(2, "zobowiazanie_bhp", "COMMITMENT_REQUIRED"),
      groupError(3, "potwierdzono", "ACK_IRREVERSIBLE"),
      groupError(4, "zobowiazanie_bhp", "COMMITMENT_NOT_ALLOWED"),
      groupError(5, "typ_celu", "GOAL_TYPE_INVALID"),
      groupError(6, "potwierdzono", "INVALID_BOOLEAN"),
    ],
  },
  {
    file: "too-many-goals",
    sheets: { perf: tooMany },
    errors: [perfError(tooMany.length + 1, null, "TOO_MANY_GOALS")],
  },
  {
    file: "missing-column",
    sheets: { perf: [perfRow(1, { tytul: "Cel A" })] },
    headers: { perf: HEADERS.perf.filter((h) => h !== "tytul") },
    errors: [],
    fileErrors: [{ sheet: SHEET.perf, line: 1, column: "tytul", code: "MISSING_COLUMN" }],
  },
  {
    file: "no-data-sheets",
    sheets: {},
    extraSheets: { Arkusz1: [{ amei: amei(1), tytul: "Cel A" }] },
    errors: [],
    fileErrors: [{ sheet: null, line: null, column: null, code: "NO_DATA_SHEETS" }],
  },
];

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function addSheet(workbook: ExcelJS.Workbook, name: string, headers: readonly string[], rows: readonly Row[]): void {
  const sheet = workbook.addWorksheet(name);
  sheet.addRow([...headers]);
  for (const row of rows) sheet.addRow(headers.map((header) => row[header] ?? ""));
}

async function writeFixture(fixture: Fixture): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  for (const kind of Object.keys(SHEET) as SheetKind[]) {
    const rows = fixture.sheets[kind];
    if (rows) addSheet(workbook, SHEET[kind], fixture.headers?.[kind] ?? HEADERS[kind], rows);
  }
  for (const [name, rows] of Object.entries(fixture.extraSheets ?? {})) {
    addSheet(workbook, name, Object.keys(rows[0] ?? { amei: "" }), rows);
  }
  await workbook.xlsx.writeFile(join(OUT_DIR, `${fixture.file}.xlsx`));
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const fixture of FIXTURES) await writeFixture(fixture);
  writeFileSync(join(OUT_DIR, "world.json"), `${JSON.stringify(WORLD, null, 2)}\n`);
  const expectations = FIXTURES.map(({ file, errors, fileErrors }) => ({ file: `${file}.xlsx`, errors, fileErrors: fileErrors ?? [] }));
  writeFileSync(join(OUT_DIR, "expectations.json"), `${JSON.stringify({ year: YEAR, fixtures: expectations }, null, 2)}\n`);
  console.info(`Wrote ${FIXTURES.length} workbooks to ${OUT_DIR}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
