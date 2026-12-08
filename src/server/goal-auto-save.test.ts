import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import { createDevelopmentGoal, DevelopmentGoalError, updateDevelopmentGoal } from "./development-goals";
import { ensureOwnDocument } from "./group-goals";
import { HIERARCHY_TX_OPTIONS, rebuildHierarchy } from "./hierarchy";
import { createPerformanceGoal, PerformanceGoalError, updatePerformanceGoal } from "./performance-goals";
import type { Viewer } from "./permissions";

// v2-08 (Mati 8.12.2026): the owner's form has one button, "Zapisz i zamknij", which sends AUTO. The
// server puts the goal into the plan when every plan rule passes and the plan has room, and keeps it
// as a draft otherwise; a goal already in the plan stays there. Both goal parts, on the test DB.

const PERFORMANCE_GOAL = {
  title: "Reduce unplanned downtime",
  description: "Cut unplanned downtime on line 2.",
  measures: "Hours of downtime per quarter",
  startDate: "2027-02-01",
  dueDate: "2027-11-30",
  progress: "W_TRAKCIE",
  target: 120,
  weight: 40,
};

const DEVELOPMENT_GOAL = {
  actionTitle: "Lead the shift handover redesign",
  actionDescription: "Run three workshops with the shift leaders.",
  startDate: "2027-02-01",
  endDate: "2027-06-30",
  progress: "DO_ROZPOCZECIA",
};

describe.skipIf(!hasTestDb)("goals - one 'Zapisz i zamknij' (AUTO, v2-08)", () => {
  // skipIf still runs this body to collect tests, so only connect when a test DB exists.
  const db = hasTestDb ? createTestDb() : null!;
  let viewer: Viewer;
  let cycleId: number;
  let documentId: number;
  let numericTypeId: number;
  let competencyId: number;
  let areaId: number;

  const performanceGoal = (fields: object = {}) => ({ ...PERFORMANCE_GOAL, targetTypeId: numericTypeId, ...fields });
  const developmentGoal = (fields: object = {}) => ({ ...DEVELOPMENT_GOAL, competencyId, developmentAreaId: areaId, ...fields });
  const setLimits = (data: { maxPerformanceGoals?: number; maxDevelopmentGoals?: number; minGoalWeight?: number }) =>
    db.cycle.update({ where: { id: cycleId }, data });

  beforeEach(async () => {
    await resetTestDb(db);
    const ids = await insertPeople(db, [
      { amei: "M1", managerAmei: null },
      { amei: "A", managerAmei: "M1" },
    ]);
    await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);
    viewer = { id: ids.get("A") ?? 0, isHrAdmin: false };
    cycleId = (await db.cycle.create({ data: { year: 2027, status: "OTWARTY" } })).id;
    numericTypeId = (
      await db.targetType.create({ data: { cycleId, code: "LICZBA", namePl: "Liczba", nameEn: "Number", isNumeric: true } })
    ).id;
    await db.targetType.create({ data: { cycleId, code: "TEKST", namePl: "Tekst", nameEn: "Text", isNumeric: false } });
    competencyId = (await db.competency.create({ data: { cycleId, namePl: "Innowacyjność", nameEn: "Innovation" } })).id;
    areaId = (await db.developmentArea.create({ data: { cycleId, namePl: "Przyszła rola", nameEn: "Future role" } })).id;
    const document = await ensureOwnDocument(db, viewer, { id: cycleId, status: "OTWARTY" });
    if (!document) throw new Error("document expected in an open cycle");
    documentId = document.id;
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  describe("performance goals", () => {
    const create = (goal: object) => createPerformanceGoal(db, viewer, { documentId, mode: "AUTO", goal });

    it("a complete goal goes into the plan; an unfinished one stays a draft and says what is missing", async () => {
      expect(await create(performanceGoal())).toMatchObject({ state: "W_PLANIE", draftReason: null });
      const unfinished = await create({ title: "Only a title so far" });
      expect(unfinished).toMatchObject({ state: "SZKIC", weight: null, draftReason: { isPlanFull: false } });
      expect(unfinished.draftReason?.fields).toEqual(expect.arrayContaining(["description", "startDate", "weight"]));
    });

    it("a full plan or a weight below the cycle minimum keeps a draft instead of refusing the save", async () => {
      await setLimits({ maxPerformanceGoals: 1, minGoalWeight: 30 });
      expect(await create(performanceGoal({ weight: 20 }))).toMatchObject({
        state: "SZKIC",
        draftReason: { fields: ["weight"], isPlanFull: false },
      });
      const planned = await create(performanceGoal());
      expect(planned).toMatchObject({ state: "W_PLANIE" });
      expect(await create(performanceGoal({ title: "Second complete goal" }))).toMatchObject({
        state: "SZKIC",
        draftReason: { fields: [], isPlanFull: true },
      });
      expect(await db.performanceGoal.count({ where: { documentId, state: "W_PLANIE" } })).toBe(1);
    });

    it("two saves racing for the last place in the plan: exactly one gets it", async () => {
      await setLimits({ maxPerformanceGoals: 1 });
      const saves = await Promise.all([
        create(performanceGoal({ title: "First of two" })),
        create(performanceGoal({ title: "Second of two" })),
      ]);
      expect(saves.map((goal) => goal.state).sort()).toEqual(["SZKIC", "W_PLANIE"]);
    });

    it("an edited draft enters the plan once complete; a goal in the plan never drops out", async () => {
      const draft = await create({ title: "Finish later" });
      const update = (goalId: number, goal: object) => updatePerformanceGoal(db, viewer, { goalId, mode: "AUTO", goal });
      expect(await update(draft.id, performanceGoal({ title: "Finish later" }))).toMatchObject({ state: "W_PLANIE" });

      const emptied = update(draft.id, performanceGoal({ title: "Finish later", description: "" }));
      await expect(emptied).rejects.toBeInstanceOf(PerformanceGoalError);
      await expect(emptied).rejects.toMatchObject({ status: 400 });
      expect((await db.performanceGoal.findUniqueOrThrow({ where: { id: draft.id } })).state).toBe("W_PLANIE");
    });

    it("an unchanged draft is not written again; a goal in the plan keeps its weight under a raised minimum", async () => {
      const draft = await create({ title: "Unchanged draft" });
      const again = await updatePerformanceGoal(db, viewer, { goalId: draft.id, mode: "AUTO", goal: { title: "Unchanged draft" } });
      expect(again).toMatchObject({ state: "SZKIC", draftReason: { isPlanFull: false } });
      expect(await db.auditLog.count({ where: { entity: "performance_goal", action: "UPDATE" } })).toBe(0);

      const planned = await create(performanceGoal({ weight: 20 }));
      await setLimits({ minGoalWeight: 30 });
      const goal = performanceGoal({ weight: 20, description: "Edited after the minimum went up." });
      expect(await updatePerformanceGoal(db, viewer, { goalId: planned.id, mode: "AUTO", goal })).toMatchObject({
        state: "W_PLANIE",
        weight: 20,
        draftReason: null,
      });
    });

    it("an invalid draft is still refused: AUTO never saves less than a draft needs", async () => {
      await expect(create({ description: "No title" })).rejects.toMatchObject({ code: "TITLE_REQUIRED", status: 400 });
      expect(await db.performanceGoal.count()).toBe(0);
    });
  });

  describe("development goals", () => {
    const create = (goal: object) => createDevelopmentGoal(db, viewer, { documentId, mode: "AUTO", goal });

    it("a complete goal goes into the plan; an unfinished one stays a draft", async () => {
      expect(await create(developmentGoal())).toMatchObject({ state: "W_PLANIE" });
      const unfinished = await create({ competencyCustom: "Negocjacje z dostawcami", actionTitle: "Kurs negocjacji" });
      expect(unfinished).toMatchObject({ state: "SZKIC", competencyCustom: "Negocjacje z dostawcami" });
      expect(unfinished.draftReason?.fields).toEqual(
        expect.arrayContaining(["developmentAreaId", "actionDescription", "startDate", "endDate"]),
      );
    });

    it("a full plan keeps a draft; the draft enters the plan once there is room", async () => {
      await setLimits({ maxDevelopmentGoals: 1 });
      const planned = await create(developmentGoal());
      const waiting = await create(developmentGoal({ actionTitle: "Second complete goal" }));
      expect([planned.state, waiting.state]).toEqual(["W_PLANIE", "SZKIC"]);
      expect(waiting.draftReason).toEqual({ fields: [], isPlanFull: true });

      await setLimits({ maxDevelopmentGoals: 2 });
      const goal = developmentGoal({ actionTitle: "Second complete goal" });
      expect(await updateDevelopmentGoal(db, viewer, { goalId: waiting.id, mode: "AUTO", goal })).toMatchObject({
        state: "W_PLANIE",
      });
    });

    it("an invalid draft is still refused: AUTO never saves less than a draft needs", async () => {
      const refused = create({ actionTitle: "No competency" });
      await expect(refused).rejects.toBeInstanceOf(DevelopmentGoalError);
      await expect(refused).rejects.toMatchObject({ code: "COMPETENCY_REQUIRED", status: 400 });
    });
  });
});
