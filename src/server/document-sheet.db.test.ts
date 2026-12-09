import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import { findOwnDocumentId, loadDocumentSheet } from "./document-sheet";
import { ensureOwnDocument } from "./group-goals";
import { HIERARCHY_TX_OPTIONS, rebuildHierarchy } from "./hierarchy";
import { createPerformanceGoal, updatePerformanceGoalAsValidator } from "./performance-goals";
import { NotFoundError, type Viewer } from "./permissions";
import { transitionDocument, type TransitionOptions } from "./workflow";

// v2-18 against Postgres: who may open /document/[id] (the permission module's `view`, live
// structure) and what the page gets - the owner's header, the parts split into active and cancelled
// goals, and the status history.

describe.skipIf(!hasTestDb)("[v2-18] document page - database", () => {
  // skipIf still runs this body to collect tests, so only connect when a test DB exists.
  const db = hasTestDb ? createTestDb() : null!;
  let ids: Map<string, number>;
  let cycleId: number;
  let documentId: number;

  const id = (amei: string): number => {
    const value = ids.get(amei);
    if (value === undefined) throw new Error(`unknown test person ${amei}`);
    return value;
  };
  const as = (amei: string): Viewer => ({ id: id(amei), isHrAdmin: amei === "HR" });

  // N2 -> M1 -> A and P (A's peer); N2 -> M2 (M1's peer, a team lead); SUB is A's substitute
  // validator (WF-09) without being anyone's manager; HR is admin and nobody's manager.
  beforeEach(async () => {
    await resetTestDb(db);
    ids = await insertPeople(db, [
      { amei: "N2", managerAmei: null },
      { amei: "M1", managerAmei: "N2" },
      { amei: "M2", managerAmei: "N2" },
      { amei: "A", managerAmei: "M1" },
      { amei: "P", managerAmei: "M1" },
      { amei: "SUB", managerAmei: null },
      { amei: "HR", managerAmei: null },
    ]);
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: true } });
    await db.employee.update({ where: { id: id("A") }, data: { validatorOverrideId: id("SUB"), position: "Engineer" } });
    await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);
    cycleId = (await db.cycle.create({ data: { year: 2027, status: "OTWARTY" } })).id;
    const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected in an open cycle");
    documentId = doc.id;
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it.each(["A", "M1", "SUB", "N2", "HR"])("%s may open the document", async (amei) => {
    const sheet = await loadDocumentSheet(db, as(amei), documentId);
    expect(sheet.documentId).toBe(documentId);
    expect(sheet.owner.amei).toBe("A");
  });

  it.each(["P", "M2"])("%s (a peer) gets NotFoundError, the same as for a missing id", async (amei) => {
    await expect(loadDocumentSheet(db, as(amei), documentId)).rejects.toBeInstanceOf(NotFoundError);
    await expect(loadDocumentSheet(db, as(amei), documentId + 1000)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("a manager change flips access at once (live structure, not the document's snapshot)", async () => {
    await db.employee.update({ where: { id: id("A") }, data: { managerId: id("M2") } });
    await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);
    await expect(loadDocumentSheet(db, as("M2"), documentId)).resolves.toMatchObject({ documentId });
    await expect(loadDocumentSheet(db, as("M1"), documentId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("gives the header, splits cancelled goals off and carries the status history", async () => {
    await db.performanceGoal.createMany({
      data: [
        { documentId, title: "Active", weight: 100, state: "W_PLANIE" },
        { documentId, title: "Dropped", weight: 20, state: "ANULOWANY" },
      ],
    });
    await db.developmentGoal.create({ data: { documentId, actionTitle: "Course", state: "ANULOWANY" } });
    const manager = await db.employee.findUniqueOrThrow({ where: { id: id("M1") } });

    const sheet = await loadDocumentSheet(db, as("N2"), documentId);

    expect(sheet.owner).toMatchObject({ position: "Engineer", managerName: `${manager.firstName} ${manager.lastName}` });
    expect(sheet.cycle).toMatchObject({ year: 2027, status: "OTWARTY" });
    expect(sheet.performanceGoals.map((goal) => goal.title)).toEqual(["Active"]);
    expect(sheet.cancelledPerformanceGoals.map((goal) => goal.title)).toEqual(["Dropped"]);
    expect(sheet.developmentGoals).toEqual([]);
    expect(sheet.cancelledDevelopmentGoals.map((goal) => goal.actionTitle)).toEqual(["Course"]);
    expect(sheet.history.length).toBeGreaterThanOrEqual(1);
  });

  it("D5: while N+1's change is unsent, the owner reads their own version; N+1 and HR the live one", async () => {
    const options: TransitionOptions = { mail: { env: { GEDP_APP_URL: "https://gedp.example.com" } }, schedule: () => undefined };
    const typeId = (await db.targetType.create({ data: { cycleId, code: "TEKST", namePl: "Tekst", nameEn: "Text" } })).id;
    const goal = (title: string) => ({
      title,
      description: `${title} - description`,
      measures: "Monthly report",
      startDate: "2027-02-01",
      dueDate: "2027-11-30",
      progress: "DO_ROZPOCZECIA",
      targetTypeId: typeId,
      target: "Done",
      weight: 100,
    });
    const { id: goalId } = await createPerformanceGoal(db, as("A"), { documentId, mode: "PLAN", goal: goal("Alpha") });
    await transitionDocument(db, as("A"), { documentId, action: "SEND" }, options);
    await transitionDocument(db, as("M1"), { documentId, action: "APPROVE" }, options);
    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId, goal: goal("Alpha (N+1)") });

    const titles = async (amei: string) => (await loadDocumentSheet(db, as(amei), documentId)).performanceGoals.map((g) => g.title);
    expect(await titles("A")).toEqual(["Alpha"]);
    expect(await titles("M1")).toEqual(["Alpha (N+1)"]);
    expect(await titles("HR")).toEqual(["Alpha (N+1)"]);
  });

  it("/document finds the person's own document for the selected year only", async () => {
    expect(await findOwnDocumentId(db, id("A"), 2027)).toBe(documentId);
    expect(await findOwnDocumentId(db, id("A"), 2026)).toBeNull();
    expect(await findOwnDocumentId(db, id("P"), 2027)).toBeNull();
  });
});
