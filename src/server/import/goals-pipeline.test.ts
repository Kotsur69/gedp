import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { DEFAULT_GOALS_IMPORT_OPTIONS, type GoalsImportOptions } from "@/domain/goals-import";
import { ForbiddenError } from "@/server/permissions";
import type { GoalsSnapshot } from "./goals-model";
import { goalsImport, planGoals } from "./goals";
import { confirmImport, ImportStaleError, previewImport } from "./pipeline";
import { readWorkbook, type ImportFile } from "./table";

// The goals handler inside the generic pipeline, against an in-memory database built from the
// fixtures' world.json: preview runs the real snapshot loader and writes NOTHING; confirm re-plans,
// checks the fingerprint (which covers the HR-12 scope) and only then writes, batch row included.

const DIR = join(process.cwd(), "tests", "fixtures", "import", "goals");
const WORLD = JSON.parse(readFileSync(join(DIR, "world.json"), "utf8")) as GoalsSnapshot;
const fixture = (name: string): ImportFile => ({ fileName: name, bytes: readFileSync(join(DIR, name)) });

const HR = { id: 1, isHrAdmin: true };
const NOT_HR = { id: 2, isHrAdmin: false };
const SCOPED: GoalsImportOptions = {
  ...DEFAULT_GOALS_IMPORT_OPTIONS,
  dataTypes: ["performanceGoals"],
  people: { kind: "selected", ameis: ["AM0090001", "AM0090002"] },
};

const date = (iso: string | null) => (iso === null ? null : new Date(`${iso}T00:00:00.000Z`));

/** The world as Prisma would return it for the loader's queries (filters are applied by the planner). */
const READS: Record<string, Record<string, () => unknown>> = {
  employee: {
    findFirst: () => ({ id: HR.id }),
    findMany: () =>
      WORLD.employees.map(({ name, ...e }) => ({ ...e, firstName: name.split(" ")[0], lastName: name.split(" ")[1] })),
  },
  cycle: { findMany: () => WORLD.cycles },
  gedpDocument: {
    findMany: () =>
      WORLD.documents.map(({ acks, performanceGoals, developmentGoals, ...doc }) => ({
        ...doc,
        groupGoalAcks: acks,
        performanceGoals: performanceGoals.map(({ target, startDate, dueDate, ...g }) => ({
          ...g,
          targetValue: target,
          startDate: date(startDate),
          dueDate: date(dueDate),
        })),
        developmentGoals: developmentGoals.map(({ startDate, endDate, ...g }) => ({ ...g, startDate: date(startDate), endDate: date(endDate) })),
      })),
  },
};

/** A database that answers the reads and records every other call; writes throw unless allowed. */
function fakeDb(allowWrites: boolean) {
  const calls: string[] = [];
  /** Values bound into raw SQL ($executeRaw), flattened (Prisma.join nests them). */
  const rawValues: unknown[][] = [];
  let nextId = 500;
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_target, op: string) => async (args: { data?: unknown[] }) => {
          const read = READS[name]?.[op];
          if (read) return read();
          calls.push(`${name}.${op}`);
          if (!allowWrites) throw new Error(`write attempted: ${name}.${op}`);
          if (op === "updateMany") return { count: 1 };
          if (op === "createMany") return { count: args.data?.length ?? 0 };
          return { id: nextId++ };
        },
      },
    );
  const db: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_target, name: string) => {
        if (name === "$transaction") return async (fn: (tx: unknown) => unknown) => fn(db);
        if (name === "$executeRaw") {
          return async (_sql: TemplateStringsArray, ...values: unknown[]) => {
            rawValues.push(values.flatMap((v) => (v instanceof Prisma.Sql ? v.values : [v])));
            return 0;
          };
        }
        if (name === "then") return undefined;
        return model(name);
      },
    },
  );
  return { db: db as unknown as PrismaClient, calls, rawValues };
}

describe("goals import in the pipeline - nothing is saved before confirm", () => {
  it("preview loads the snapshot and plans exactly like the pure planner, writing nothing", async () => {
    const { db, calls } = fakeDb(false);
    const preview = await previewImport(db, goalsImport, HR, fixture("valid.xlsx"), SCOPED);
    const expected = planGoals(await readWorkbook(fixture("valid.xlsx")), WORLD, SCOPED);
    expect({ ...preview, fileName: undefined, fingerprint: undefined, errorRowCount: undefined }).toEqual({
      ...expected,
      fileName: undefined,
      fingerprint: undefined,
      errorRowCount: undefined,
    });
    expect(calls).toEqual([]);
  });

  it("a file with errors shows sheet, row and reason in the preview and writes nothing", async () => {
    const { db, calls } = fakeDb(false);
    const preview = await previewImport(db, goalsImport, HR, fixture("weight-invalid.xlsx"));
    expect(preview.errors.map((e) => [e.sheet, e.line, e.column, e.code])).toEqual(
      [2, 3, 4, 5].map((line) => ["Cele wydajnościowe", line, "waga_proc", "WEIGHT_INVALID"]),
    );
    expect(preview.errorRowCount).toBe(4);
    expect(calls).toEqual([]);
  });

  it("only HR may preview or confirm", async () => {
    const { db } = fakeDb(false);
    await expect(previewImport(db, goalsImport, NOT_HR, fixture("valid.xlsx"))).rejects.toBeInstanceOf(ForbiddenError);
    const request = { mode: "IMPORT_VALID_ROWS" as const, fingerprint: "0".repeat(64) };
    await expect(confirmImport(db, goalsImport, NOT_HR, fixture("valid.xlsx"), request)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("'Odrzuć całość' writes nothing", async () => {
    const { db, calls } = fakeDb(false);
    const result = await confirmImport(db, goalsImport, HR, fixture("valid.xlsx"), { mode: "REJECT_ALL", fingerprint: "0".repeat(64) });
    expect(result).toEqual({ status: "REJECTED" });
    expect(calls).toEqual([]);
  });

  it("confirm with another scope than the preview is stale and writes nothing", async () => {
    const preview = await previewImport(fakeDb(false).db, goalsImport, HR, fixture("valid.xlsx"), SCOPED);
    const { db, calls } = fakeDb(true);
    const request = { mode: "IMPORT_VALID_ROWS" as const, fingerprint: preview.fingerprint };
    const wider = { ...SCOPED, dataTypes: [...DEFAULT_GOALS_IMPORT_OPTIONS.dataTypes] };
    await expect(confirmImport(db, goalsImport, HR, fixture("valid.xlsx"), request, wider)).rejects.toBeInstanceOf(ImportStaleError);
    expect(calls).toEqual([]);
  });

  it("confirm with the previewed scope writes the batch (with its scope) and the in-scope records", async () => {
    const preview = await previewImport(fakeDb(false).db, goalsImport, HR, fixture("valid.xlsx"), SCOPED);
    const { db, calls, rawValues } = fakeDb(true);
    const request = { mode: "IMPORT_VALID_ROWS" as const, fingerprint: preview.fingerprint };
    const result = await confirmImport(db, goalsImport, HR, fixture("valid.xlsx"), request, SCOPED);
    // Advisory lock, then the documents of the people and years in the file only - not every document -
    // then (v2-05) the named cycles FOR SHARE, so their goal limits hold until the commit.
    expect(rawValues).toEqual([[2027_0002], ["AM0090001", "AM0090002", "AM0090004", 2027], [2027]]);
    expect(result).toMatchObject({ status: "IMPORTED", counts: { newCount: 1, changedCount: 2, deactivatedCount: 0, errorCount: 0 } });
    expect(calls).toEqual([
      "importBatch.create",
      "performanceGoal.create",
      "performanceGoal.updateMany",
      "performanceGoal.updateMany",
      "auditLog.createMany",
      "auditLog.create",
    ]);
  });
});
