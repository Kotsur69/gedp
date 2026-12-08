import { readFileSync } from "node:fs";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { DEFAULT_GOALS_IMPORT_OPTIONS, type GoalsImportOptions } from "@/domain/goals-import";
import { SHEET_NAMES, exportHeaders } from "@/server/export/sheets";
import { GOALS_COLUMNS, GOALS_SHEET_NAMES } from "./goals-columns";
import type { GoalsPlan, GoalsSnapshot } from "./goals-model";
import { parseGoalsImportOptions } from "./goals-options";
import { applyGoals } from "./goals-write";
import { mapWorkbook, planGoals } from "./goals";
import { ImportStaleError } from "./pipeline";
import { ImportFileError, readWorkbook, type RawWorkbook } from "./table";

// Goals and documents import (HR-11, HR-12): pure planning against the synthetic fixtures in
// tests/fixtures/import/goals/ (world.json = the database they are planned against), plus the write
// step against a recording transaction, so "nothing outside the scope is written" is checked on the
// actual write calls. Fixtures: npm run fixtures:import-goals.

const DIR = join(process.cwd(), "tests", "fixtures", "import", "goals");
const WORLD = JSON.parse(readFileSync(join(DIR, "world.json"), "utf8")) as GoalsSnapshot;

interface ExpectedIssue {
  sheet: string | null;
  line: number | null;
  column: string | null;
  code: string;
}
const expectations = JSON.parse(readFileSync(join(DIR, "expectations.json"), "utf8")) as {
  fixtures: { file: string; errors: ExpectedIssue[]; fileErrors: ExpectedIssue[] }[];
};

const PERF = GOALS_SHEET_NAMES.performanceGoals;
const DEV = GOALS_SHEET_NAMES.developmentGoals;
const GROUP = GOALS_SHEET_NAMES.groupGoals;
const ANNA = "AM0090001";
const PIOTR = "AM0090002";
const TOMASZ = "AM0090004";

const workbook = (file: string): Promise<RawWorkbook> => readWorkbook({ fileName: file, bytes: readFileSync(join(DIR, file)) });

async function plan(file: string, options: Partial<GoalsImportOptions> = {}): Promise<GoalsPlan> {
  return planGoals(await workbook(file), WORLD, { ...DEFAULT_GOALS_IMPORT_OPTIONS, ...options });
}

const comparable = (issues: GoalsPlan["errors"]): ExpectedIssue[] =>
  issues.map(({ sheet, line, column, code }) => ({ sheet: sheet ?? null, line, column, code }));

const changesOf = (p: GoalsPlan) => [...p.created, ...p.changed];

/** A transaction client that records every call; creates return fresh ids, updates hit one row. */
function recordingTx() {
  const calls: { model: string; op: string; args: Record<string, unknown> }[] = [];
  let nextId = 9000;
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_target, op: string) => async (args: Record<string, unknown>) => {
          calls.push({ model: name, op, args });
          if (op === "create") return { id: nextId++ };
          if (op === "updateMany") return { count: 1 };
          if (op === "createMany") return { count: (args.data as unknown[]).length };
          if (op === "findUniqueOrThrow") return { id: nextId++ };
          throw new Error(`unexpected ${name}.${op}`);
        },
      },
    );
  const tx = new Proxy({}, { get: (_target, name: string) => model(name) }) as Prisma.TransactionClient;
  const audit = () =>
    calls
      .filter((c) => c.model === "auditLog")
      .flatMap((c) => c.args.data as { entity: string; action: string; before: unknown; after: Record<string, unknown> }[]);
  return { tx, calls, audit };
}

const CTX = { actorId: 1, batchId: 77 };

// ---------------------------------------------------------------------------

describe("goals import - format", () => {
  it("uses the HR-08 export's sheet names and headers, so an export is a template", () => {
    for (const [type, name] of Object.entries(GOALS_SHEET_NAMES)) {
      expect(SHEET_NAMES[type as keyof typeof SHEET_NAMES]).toBe(name);
      const exported = exportHeaders(type as keyof typeof SHEET_NAMES);
      const imported = Object.values(GOALS_COLUMNS[type as keyof typeof GOALS_COLUMNS]).map((c) => c.header);
      // id_celu is the one import-only column.
      expect(imported.filter((h) => h !== "id_celu").every((h) => exported.includes(h))).toBe(true);
    }
  });

  it("refuses CSV: the import needs one sheet per data type", async () => {
    await expect(readWorkbook({ fileName: "goals.csv", bytes: Buffer.from("rok;amei\n") })).rejects.toMatchObject({
      code: "UNSUPPORTED_FORMAT",
    });
    await expect(readWorkbook({ fileName: "goals.csv", bytes: Buffer.from("x") })).rejects.toBeInstanceOf(ImportFileError);
  });
});

describe("goals import - control document column (D9)", () => {
  const perfSheet = (measuresHeaders: string[]): RawWorkbook => ({
    sheets: [{ name: PERF, table: { headers: ["rok", "amei", "tytul", ...measuresHeaders], rows: [] } }],
  });

  it("exports and reads the column as dokument_kontrolny", () => {
    expect(GOALS_COLUMNS.performanceGoals.measures.header).toBe("dokument_kontrolny");
    expect(exportHeaders("performanceGoals")).toContain("dokument_kontrolny");
    expect(exportHeaders("performanceGoals")).not.toContain("mierniki");
    const mapped = mapWorkbook(perfSheet(["dokument_kontrolny"]));
    expect(mapped.fileErrors).toEqual([]);
    expect(mapped.sheets[0]?.index.measures).toBe(3);
  });

  it("still accepts the former header mierniki, so files exported before the rename import", () => {
    const mapped = mapWorkbook(perfSheet(["mierniki"]));
    expect(mapped.fileErrors).toEqual([]);
    expect(mapped.sheets[0]?.index.measures).toBe(3);
  });

  it("reports both headers in one sheet as a duplicate column", () => {
    const mapped = mapWorkbook(perfSheet(["mierniki", "dokument_kontrolny"]));
    expect(mapped.fileErrors.map((e) => [e.column, e.code])).toEqual([["dokument_kontrolny", "DUPLICATE_COLUMN"]]);
  });
});

describe("goals import - typed competency (v2-07)", () => {
  // Goal 201 of ANNA (document 1001, SZKIC) has catalogue competency 11 "Komunikacja".
  const HEADERS = ["rok", "amei", "id_celu", "kompetencja", "kompetencja_wlasna", "dzialanie"];
  const devBook = (headers: string[], ...rows: string[][]): RawWorkbook => ({
    sheets: [{ name: DEV, table: { headers, rows: rows.map((cells, i) => ({ line: i + 2, cells })) } }],
  });
  const typedWorld: GoalsSnapshot = {
    ...WORLD,
    documents: WORLD.documents.map((doc) => ({
      ...doc,
      developmentGoals: doc.developmentGoals.map((g) => ({ ...g, competencyId: null, competencyCustom: "Negocjacje" })),
    })),
  };
  const fieldsOf = (result: GoalsPlan) => result.changed.map((c) => c.fields.map((f) => f.field));

  it("swaps a catalogue competency for a typed one, and writes and audits both columns", async () => {
    const result = planGoals(devBook(HEADERS, ["2027", ANNA, "201", "", " Negocjacje ", "Kurs Excel"]), WORLD);
    expect(result.errors).toEqual([]);
    expect(fieldsOf(result)).toEqual([["competency", "competencyCustom"]]);
    expect(result.changed[0]?.after).toMatchObject({ competency: null, competencyId: null, competencyCustom: "Negocjacje" });

    const { tx, calls, audit } = recordingTx();
    await applyGoals(tx, result, CTX);
    const update = calls.find((c) => c.model === "developmentGoal" && c.op === "updateMany");
    expect(update?.args.data).toEqual({ competencyId: null, competencyCustom: "Negocjacje" });
    expect(audit()[0]?.after).toMatchObject({ competencyCustom: "Negocjacje" });
  });

  it("refuses a row naming both, on the typed column", () => {
    const result = planGoals(devBook(HEADERS, ["2027", ANNA, "201", "Komunikacja", "Negocjacje", "Kurs Excel"]), WORLD);
    expect(result.errors.map((e) => [e.line, e.column, e.code])).toEqual([[2, "kompetencja_wlasna", "COMPETENCY_BOTH"]]);
  });

  it("a file without the column keeps a stored typed competency, unless it names a catalogue one", () => {
    const headers = HEADERS.filter((h) => h !== "kompetencja_wlasna");
    const kept = planGoals(devBook(headers, ["2027", ANNA, "201", "", "Kurs Excel"]), typedWorld);
    expect(kept.errors).toEqual([]);
    expect(kept.unchangedCount).toBe(1);

    const swapped = planGoals(devBook(headers, ["2027", ANNA, "201", "Komunikacja", "Kurs Excel"]), typedWorld);
    expect(swapped.errors).toEqual([]);
    expect(fieldsOf(swapped)).toEqual([["competency", "competencyCustom"]]);
    expect(swapped.changed[0]?.after).toMatchObject({ competencyId: 11, competencyCustom: null });
  });
});

describe("goals import - workbook reading", () => {
  it("a data sheet whose line 1 is empty is reported, not silently dropped", async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet(DEV);
    sheet.getCell("A2").value = "rok";
    const bytes = new Uint8Array(await book.xlsx.writeBuffer());
    const result = planGoals(await readWorkbook({ fileName: "x.xlsx", bytes }), WORLD);
    expect(result.fileErrors.map((e) => [e.sheet, e.code])).toContainEqual([DEV, "MISSING_COLUMN"]);
  });
});

describe("goals import - every error case has a fixture with sheet, row and reason (HR-11)", () => {
  it.each(expectations.fixtures)("$file", async ({ file, errors, fileErrors }) => {
    const result = await plan(file);
    expect(comparable(result.errors)).toEqual(errors);
    expect(comparable(result.fileErrors)).toEqual(fileErrors);
    for (const issue of result.errors) {
      expect(issue.sheet).toBeTruthy();
      expect(issue.line).toBeGreaterThanOrEqual(2);
      expect(issue.message.length).toBeGreaterThan(0);
    }
    // A row with an error is never planned for writing.
    const errorRows = new Set(errors.map((e) => `${e.sheet}:${e.line}`));
    expect(changesOf(result).filter((c) => errorRows.has(`${c.sheet}:${c.line}`))).toEqual([]);
    if (fileErrors.length > 0) expect(changesOf(result)).toEqual([]);
  });
});

describe("goals import - valid file: diff preview", () => {
  it("plans new, changed (field-level) and unchanged records; lists unknown sheets as skipped", async () => {
    const result = await plan("valid.xlsx");
    expect(result.errors).toEqual([]);
    expect(result.totalRows).toBe(9);
    expect(result.created.map((c) => [c.sheet, c.line])).toEqual([
      [PERF, 4],
      [PERF, 5],
      [DEV, 3],
      [GROUP, 3],
    ]);
    expect(result.changed.map((c) => [c.sheet, c.line, c.fields.map((f) => f.field)])).toEqual([
      [PERF, 2, ["title", "progress"]],
      [PERF, 3, ["title", "weight"]],
      [DEV, 2, ["actionDescription"]],
    ]);
    expect(result.unchangedCount).toBe(2);
    expect(result.skipped).toEqual([{ sheet: "Pracownicy", line: 1, key: "", reason: "UNKNOWN_SHEET" }]);
  });

  it("matches goals by id_celu or by title, and keeps the stored values of other fields", async () => {
    const [byId, byTitle] = (await plan("valid.xlsx")).changed;
    expect(byId.after).toMatchObject({ goalId: 101, title: "Obniżyć koszty energii o 5%", progress: 50, weight: 40, state: "W_PLANIE" });
    expect(byId.fields.find((f) => f.field === "title")).toEqual({
      field: "title",
      before: "Obniżyć koszty energii",
      after: "Obniżyć koszty energii o 5%",
    });
    expect(byTitle.after).toMatchObject({ goalId: 102, weight: 20, documentId: 1001 });
  });

  it("stores numeric targets with a dot and creates the document of a person who has none", async () => {
    const { created } = await plan("valid.xlsx");
    expect(created[0].after).toMatchObject({ amei: PIOTR, targetType: "LICZBA", targetTypeId: 2, target: "12.5", documentId: 1002 });
    expect(created[1].after).toMatchObject({ amei: TOMASZ, documentId: null, documentStatus: "SZKIC", state: "SZKIC" });
    expect(created[2].after).toMatchObject({ dataType: "developmentGoals", competencyId: 11, developmentAreaId: 21, state: "W_PLANIE" });
    expect(created[3].after).toMatchObject({ dataType: "groupGoals", templateId: 33, acknowledged: true });
  });

  it("is deterministic (the confirm fingerprint depends on it)", async () => {
    expect(JSON.stringify(await plan("valid.xlsx"))).toBe(JSON.stringify(await plan("valid.xlsx")));
  });
});

describe("goals import - v2-05 cycle limits, like the forms", () => {
  type Limits = Partial<Pick<GoalsSnapshot["cycles"][number], "maxPerformanceGoals" | "maxDevelopmentGoals" | "minGoalWeight">>;
  const withLimits = (limits: Limits): GoalsSnapshot => ({
    ...WORLD,
    cycles: WORLD.cycles.map((cycle) => (cycle.status === "OTWARTY" ? { ...cycle, ...limits } : cycle)),
  });
  const planWith = async (limits: Limits) =>
    planGoals(await workbook("valid.xlsx"), withLimits(limits), DEFAULT_GOALS_IMPORT_OPTIONS);
  const codesAt = (result: GoalsPlan) => result.errors.map((e) => [e.sheet, e.line, e.code]);

  it("no limits: the valid file stays valid", async () => {
    expect((await planWith({})).errors).toEqual([]);
  });

  it("refuses a goal entering a plan that already holds the cycle's maximum (GOALS_MAX_REACHED)", async () => {
    // Anna's plan holds goal 101; her new development goal enters a plan limited to 0.
    expect(codesAt(await planWith({ maxDevelopmentGoals: 0 }))).toEqual([[DEV, 3, "GOALS_MAX_REACHED"]]);
  });

  it("a goal already in the plan keeps its place under the maximum", async () => {
    // Goal 101 is in the plan and stays there (line 2): a maximum of 1 is not exceeded by it.
    const result = await planWith({ maxPerformanceGoals: 1 });
    expect(codesAt(result).filter(([sheet, line]) => sheet === PERF && line === 2)).toEqual([]);
  });

  it("a goal already in the plan keeps its weight under a minimum raised later (like the forms)", async () => {
    // Goal 101 is in the plan with weight 40, and the file keeps 40.
    const result = await planWith({ minGoalWeight: 50 });
    expect(codesAt(result).filter(([sheet, line]) => sheet === PERF && line === 2)).toEqual([]);
  });

  it("refuses a changed weight in the plan below the cycle's minimum (WEIGHT_BELOW_MIN)", async () => {
    // Stored weight 30, the file sets 40: a change, so the minimum of 50 applies.
    const world = withLimits({ minGoalWeight: 50 });
    const changedWorld: GoalsSnapshot = {
      ...world,
      documents: world.documents.map((doc) => ({
        ...doc,
        performanceGoals: doc.performanceGoals.map((goal) => (goal.id === 101 ? { ...goal, weight: 30 } : goal)),
      })),
    };
    const result = planGoals(await workbook("valid.xlsx"), changedWorld, DEFAULT_GOALS_IMPORT_OPTIONS);
    expect(result.errors).toContainEqual(expect.objectContaining({ sheet: PERF, line: 2, code: "WEIGHT_BELOW_MIN" }));
  });
});

describe("goals import - HR-12 scope", () => {
  const twoPeopleOneType: Partial<GoalsImportOptions> = {
    limitToScope: true,
    dataTypes: ["performanceGoals"],
    people: { kind: "selected", ameis: [ANNA, PIOTR] },
  };

  it("plans only the chosen people and data type; everything else is listed as skipped", async () => {
    const result = await plan("valid.xlsx", twoPeopleOneType);
    const planned = changesOf(result);
    expect(planned.length).toBe(3);
    expect(planned.every((c) => c.after.dataType === "performanceGoals" && [ANNA, PIOTR].includes(c.after.amei))).toBe(true);
    expect(result.skipped?.map((s) => [s.sheet, s.line, s.reason])).toEqual([
      ["Pracownicy", 1, "UNKNOWN_SHEET"],
      [PERF, 5, "PERSON_NOT_SELECTED"],
      [DEV, 2, "DATA_TYPE_NOT_SELECTED"],
      [DEV, 3, "DATA_TYPE_NOT_SELECTED"],
      [GROUP, 2, "DATA_TYPE_NOT_SELECTED"],
      [GROUP, 3, "DATA_TYPE_NOT_SELECTED"],
      [GROUP, 4, "DATA_TYPE_NOT_SELECTED"],
    ]);
    expect(result.appliedScope).toMatchObject(twoPeopleOneType);
  });

  it("writes nothing outside the scope: 2 people + 1 data type touch only their own records", async () => {
    const result = await plan("valid.xlsx", twoPeopleOneType);
    const { tx, calls, audit } = recordingTx();
    await applyGoals(tx, result, CTX);

    const writes = calls.filter((c) => c.model !== "auditLog");
    expect(new Set(writes.map((c) => c.model))).toEqual(new Set(["performanceGoal"]));
    const documentIds = writes.map((c) =>
      c.op === "create" ? (c.args.data as { documentId: number }).documentId : (c.args.where as { documentId: number }).documentId,
    );
    // 1001 = ANNA, 1002 = PIOTR; TOMASZ's document is not created, nobody else's is touched.
    expect(new Set(documentIds)).toEqual(new Set([1001, 1002]));
    expect(writes.filter((c) => c.op === "updateMany").map((c) => (c.args.where as { id: number }).id)).toEqual([101, 102]);
    expect(audit()).toHaveLength(3);
  });

  it("counts in the people and records of the chosen department only", async () => {
    const result = await plan("valid.xlsx", { people: { kind: "department", department: "Finanse" } });
    expect(changesOf(result).map((c) => c.after.amei)).toEqual([TOMASZ]);
  });

  it("one person: only that person's rows", async () => {
    const result = await plan("valid.xlsx", { people: { kind: "one", amei: PIOTR } });
    expect(new Set(changesOf(result).map((c) => c.after.amei))).toEqual(new Set([PIOTR]));
  });

  it("with the scope switched off, every data type and person in the file is imported", async () => {
    const off = parseGoalsImportOptions({ ...twoPeopleOneType, allowNonDraftDocuments: false, limitToScope: false });
    if (!off.ok) throw new Error("options expected to parse");
    const result = await plan("valid.xlsx", off.options);
    expect(changesOf(result)).toHaveLength(7);
    expect(result.skipped).toEqual([{ sheet: "Pracownicy", line: 1, key: "", reason: "UNKNOWN_SHEET" }]);
  });

  it("blocks the file when the scope names a person who does not exist", async () => {
    const result = await plan("valid.xlsx", { people: { kind: "selected", ameis: [ANNA, "AM0099999"] } });
    expect(result.fileErrors).toEqual([expect.objectContaining({ code: "SCOPE_UNKNOWN_PEOPLE", people: ["AM0099999"] })]);
    expect(changesOf(result)).toEqual([]);
  });
});

describe("goals import - documents not in SZKIC", () => {
  it("are changed only with the explicit override, and every change is audited with before / after", async () => {
    const blocked = await plan("document-not-draft.xlsx");
    expect(changesOf(blocked)).toEqual([]);

    const result = await plan("document-not-draft.xlsx", { allowNonDraftDocuments: true });
    expect(result.errors).toEqual([]);
    expect(result.changed.map((c) => [c.after.amei, c.after.documentStatus, c.fields.map((f) => f.field)])).toEqual([
      ["AM0090003", "DO_WALIDACJI", ["title"]],
      ["AM0090005", "ZATWIERDZONY", ["hsCommitment"]],
    ]);

    const { tx, audit } = recordingTx();
    await applyGoals(tx, result, CTX);
    expect(audit()).toEqual([
      expect.objectContaining({
        entity: "performance_goal",
        action: "IMPORT_UPDATE",
        before: { documentId: 1003, title: "Wdrożyć system" },
        after: expect.objectContaining({
          title: "Wdrożyć system w całej firmie",
          documentStatus: "DO_WALIDACJI",
          nonDraftOverride: true,
          importBatchId: 77,
        }),
      }),
      expect.objectContaining({
        entity: "group_goal_ack",
        action: "IMPORT_UPDATE",
        before: { documentId: 1005, hsCommitment: "Zgłaszam każde zagrożenie" },
        after: expect.objectContaining({ hsCommitment: "Nowe zobowiązanie", nonDraftOverride: true }),
      }),
    ]);
  });
});

describe("goals import - write step", () => {
  it("creates the missing document with its first history row, and audits every written record", async () => {
    const result = await plan("valid.xlsx");
    const { tx, calls, audit } = recordingTx();
    await applyGoals(tx, result, CTX);

    const documents = calls.filter((c) => c.model === "gedpDocument");
    expect(documents).toEqual([
      expect.objectContaining({ op: "create", args: expect.objectContaining({ data: { employeeId: 4, cycleId: 1, status: "SZKIC" } }) }),
    ]);
    expect(calls.filter((c) => c.model === "documentStatusHistory")).toHaveLength(1);

    const entries = audit();
    // 1 document + 4 created + 3 changed records.
    expect(entries).toHaveLength(8);
    expect(entries.filter((e) => e.action === "IMPORT_CREATE").map((e) => e.entity)).toEqual([
      "gedp_document",
      "performance_goal",
      "performance_goal",
      "development_goal",
      "group_goal_ack",
    ]);
    for (const entry of entries) expect(entry.after.importBatchId).toBe(77);
    expect(entries.filter((e) => e.action === "IMPORT_UPDATE").every((e) => e.before !== null)).toBe(true);
  });

  it("updates only the changed columns, pinned to the planned document", async () => {
    const result = await plan("valid.xlsx");
    const { tx, calls } = recordingTx();
    await applyGoals(tx, result, CTX);
    const updates = calls.filter((c) => c.op === "updateMany");
    expect(updates[0].args).toEqual({ where: { id: 101, documentId: 1001 }, data: { title: "Obniżyć koszty energii o 5%", progress: 50 } });
    expect(updates[2].args).toEqual({ where: { id: 201, documentId: 1001 }, data: { actionDescription: "Poziom zaawansowany" } });
  });

  it("names the Group goal in the audit of an acknowledgement", async () => {
    const result = await plan("valid.xlsx");
    const { tx, audit } = recordingTx();
    await applyGoals(tx, result, CTX);
    expect(audit().find((e) => e.entity === "group_goal_ack")?.after).toMatchObject({
      acknowledged: true,
      hsCommitment: "Zawsze używam środków ochrony",
      templateId: 33,
      goalType: "BHP",
    });
  });

  it("a document created since the re-plan makes the import stale (HR previews again)", async () => {
    const result = await plan("valid.xlsx");
    const { tx } = recordingTx();
    const duplicate = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" });
    const racing = new Proxy(tx, {
      get: (target, name: string) =>
        name === "gedpDocument" ? { create: async () => Promise.reject(duplicate) } : target[name as keyof typeof target],
    });
    await expect(applyGoals(racing, result, CTX)).rejects.toBeInstanceOf(ImportStaleError);
  });

  it("aborts when a planned record no longer exists", async () => {
    const result = await plan("valid.xlsx");
    const { tx } = recordingTx();
    const failing = new Proxy(tx, {
      get: (target, name: string) =>
        name === "performanceGoal" ? { ...target.performanceGoal, updateMany: async () => ({ count: 0 }), create: async () => ({ id: 1 }) } : target[name as keyof typeof target],
    });
    await expect(applyGoals(failing, result, CTX)).rejects.toThrow(/out of date/);
  });
});

describe("goals import - options (HR-12, Q-14)", () => {
  const valid = { limitToScope: true, dataTypes: ["developmentGoals", "groupGoals"], people: { kind: "all" }, allowNonDraftDocuments: false };

  it("accepts a valid choice and orders the data types", () => {
    expect(parseGoalsImportOptions(valid)).toEqual({ ok: true, options: { ...valid, dataTypes: ["groupGoals", "developmentGoals"] } });
  });

  it("defaults the scope ON", () => {
    expect(DEFAULT_GOALS_IMPORT_OPTIONS.limitToScope).toBe(true);
    expect(DEFAULT_GOALS_IMPORT_OPTIONS.allowNonDraftDocuments).toBe(false);
  });

  it.each([
    ["unknown key", { ...valid, extra: 1 }],
    ["unknown data type", { ...valid, dataTypes: ["employees"] }],
    ["no data type with the scope on", { ...valid, dataTypes: [] }],
    ["malformed AMEI", { ...valid, people: { kind: "one", amei: "x y" } }],
    ["not an object", "all"],
  ])("refuses %s", (_name, raw) => {
    expect(parseGoalsImportOptions(raw)).toEqual({ ok: false });
  });
});
