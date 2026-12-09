import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import { ensureOwnDocument } from "./group-goals";
import { HIERARCHY_TX_OPTIONS, rebuildHierarchy } from "./hierarchy";
import { TEAM_GOAL_MAIL_KIND } from "./mail/team-goal-mail";
import { createPerformanceGoal, loadPerformanceGoals, PerformanceGoalError, updatePerformanceGoal } from "./performance-goals";
import { ForbiddenError, NotFoundError, type Viewer } from "./permissions";
import { assignTeamGoal, TEAM_GOAL_AUDIT_ACTION, TeamGoalError } from "./team-goals";
import { transitionDocument, WorkflowError, type TransitionOptions } from "./workflow";

// v2-15 team goals (plan v2 D7; weights: Łukasz 8.12.2026, Mati 8.12.2026) against Postgres: the
// assignment's scope, its single all-or-nothing transaction, "Me too", the per-person limits, the
// delivery into each status, the N5 mails and the audit rows, and the employee's road from an
// over-100% plan back to a sendable one.

describe.skipIf(!hasTestDb)("team goals - database", () => {
  // skipIf still runs this body to collect tests, so only connect when a test DB exists.
  const db = hasTestDb ? createTestDb() : null!;
  let ids: Map<string, number>;
  let cycleId: number;
  let numericTypeId: number;

  // No mail is flushed here: the rows stay queued (sending is tested in notification-outbox.test.ts).
  const OPTIONS: TransitionOptions = { mail: { env: { GEDP_APP_URL: "https://gedp.example.com" } }, schedule: () => undefined };
  const UNKNOWN_EMPLOYEE_ID = 999_999;

  const id = (amei: string): number => {
    const value = ids.get(amei);
    if (value === undefined) throw new Error(`unknown test person ${amei}`);
    return value;
  };
  const as = (amei: string): Viewer => ({ id: id(amei), isHrAdmin: amei === "HR" });

  const goal = (title: string, weight: number) => ({
    title,
    description: `${title} - description`,
    measures: "Monthly report",
    startDate: "2027-02-01",
    dueDate: "2027-11-30",
    progress: "DO_ROZPOCZECIA",
    targetTypeId: numericTypeId,
    target: 120,
    weight,
  });

  const assignIds = (amei: string, recipientIds: readonly number[], options: { self?: boolean; weight?: number } = {}) =>
    assignTeamGoal(
      db,
      as(amei),
      { cycleId, recipientIds, includeSelf: options.self ?? false, goal: goal("Team: cut scrap", options.weight ?? 30) },
      OPTIONS,
    );
  const assign = (amei: string, recipients: readonly string[], options: { self?: boolean; weight?: number } = {}) =>
    assignIds(amei, recipients.map(id), options);

  const transition = (amei: string, documentId: number, action: string) =>
    transitionDocument(db, as(amei), { documentId, action }, OPTIONS);

  /** The person's own document with one goal of `weight` in the plan. */
  async function documentWithPlan(amei: string, weight = 100): Promise<{ documentId: number; goalId: number }> {
    const doc = await ensureOwnDocument(db, as(amei), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected in an open cycle");
    const own = await createPerformanceGoal(db, as(amei), { documentId: doc.id, mode: "PLAN", goal: goal(`${amei} own goal`, weight) });
    return { documentId: doc.id, goalId: own.id };
  }

  const goalsOf = (amei: string) =>
    db.performanceGoal.findMany({
      where: { document: { employeeId: id(amei), cycleId } },
      orderBy: { id: "asc" },
      select: { id: true, title: true, weight: true, state: true, changedByManager: true, cascadeGroupId: true, cascadedFromId: true },
    });

  const documentOf = (amei: string) =>
    db.gedpDocument.findUnique({
      where: { employeeId_cycleId: { employeeId: id(amei), cycleId } },
      select: { id: true, status: true, pendingManagerChanges: true },
    });

  const teamMails = () =>
    db.notificationOutbox.findMany({
      where: { kind: TEAM_GOAL_MAIL_KIND },
      orderBy: { id: "asc" },
      select: { recipientEmployeeId: true, dedupeKey: true, bodyText: true, subject: true },
    });

  async function expectNothingWritten(): Promise<void> {
    expect(await db.performanceGoal.count({ where: { cascadeGroupId: { not: null } } })).toBe(0);
    expect(await teamMails()).toEqual([]);
    expect(await db.auditLog.count({ where: { action: TEAM_GOAL_AUDIT_ACTION } })).toBe(0);
  }

  async function rejection(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error: unknown) {
      return error;
    }
    throw new Error("expected a rejection");
  }

  // N2 -> M1 -> {A, B, C}; A -> D (M1's indirect report); N2 -> P (M1's peer) -> Y; X sits under N2
  // with M1 as HR-set substitute validator (WF-09); HR is admin and nobody's manager.
  beforeEach(async () => {
    await resetTestDb(db);
    ids = await insertPeople(db, [
      { amei: "N2", managerAmei: null },
      { amei: "M1", managerAmei: "N2" },
      { amei: "A", managerAmei: "M1" },
      { amei: "B", managerAmei: "M1" },
      { amei: "C", managerAmei: "M1" },
      { amei: "D", managerAmei: "A" },
      { amei: "P", managerAmei: "N2" },
      { amei: "Y", managerAmei: "P" },
      { amei: "X", managerAmei: "N2" },
      { amei: "HR", managerAmei: null },
    ]);
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: true } });
    await db.employee.update({ where: { id: id("X") }, data: { validatorOverrideId: id("M1") } });
    await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);
    cycleId = (await db.cycle.create({ data: { year: 2027, status: "OTWARTY" } })).id;
    const createType = (code: string, isNumeric: boolean) =>
      db.targetType.create({ data: { cycleId, code, namePl: code, nameEn: code, isNumeric } });
    numericTypeId = (await createType("LICZBA", true)).id;
    await createType("TEKST", false);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("assigns one goal with one weight to 2 of 3 reports: independent copies, changed by N+1, one group, no source row", async () => {
    const result = await assign("M1", ["A", "B"]);

    expect(result.ownGoalId).toBeNull();
    expect(result.copies.map((copy) => [copy.employeeId, copy.delivery, copy.weightTotal])).toEqual([
      [id("A"), "ADDED_TO_PLAN", 30],
      [id("B"), "ADDED_TO_PLAN", 30],
    ]);
    for (const amei of ["A", "B"]) {
      expect(await goalsOf(amei)).toEqual([
        expect.objectContaining({
          title: "Team: cut scrap",
          weight: 30,
          state: "W_PLANIE",
          changedByManager: true,
          cascadeGroupId: result.cascadeGroupId,
          cascadedFromId: null,
        }),
      ]);
    }
    // C was not ticked; M1 did not tick "Me too".
    expect(await documentOf("C")).toBeNull();
    expect(await db.gedpDocument.count({ where: { employeeId: id("M1") } })).toBe(0);

    // A and B never opened the cycle: their SZKIC documents were created, authored by N+1.
    for (const amei of ["A", "B"]) {
      const doc = await documentOf(amei);
      expect(doc).toMatchObject({ status: "SZKIC", pendingManagerChanges: false });
      const history = await db.documentStatusHistory.findMany({ where: { documentId: doc?.id } });
      expect(history).toEqual([expect.objectContaining({ fromStatus: null, toStatus: "SZKIC", authorId: id("M1") })]);
    }

    // The employee sees it with the cascade icon and the "changed by N+1" flag.
    const docA = await documentOf("A");
    const ownerView = await loadPerformanceGoals(db, as("A"), docA!.id, "OTWARTY");
    expect(ownerView.goals).toEqual([expect.objectContaining({ isTeamGoal: true, changedByManager: true })]);
  });

  it("writes one audit row per goal and one N5 mail per recipient (none to N+1)", async () => {
    const result = await assign("M1", ["A", "B"], { self: true });

    const audits = await db.auditLog.findMany({ where: { action: TEAM_GOAL_AUDIT_ACTION }, orderBy: { id: "asc" } });
    expect(audits.map((row) => [row.actorId, row.entity, Number(row.entityId)])).toEqual([
      [id("M1"), "performance_goal", result.ownGoalId],
      ...result.copies.map((copy) => [id("M1"), "performance_goal", copy.goalId]),
    ]);
    expect(audits[1]?.after).toMatchObject({
      cascadeGroupId: result.cascadeGroupId,
      cascadedFromId: result.ownGoalId,
      changedByManager: true,
      employeeId: id("A"),
      delivery: "ADDED_TO_PLAN",
      weight: 30,
    });

    const mails = await teamMails();
    expect(mails.map((mail) => [mail.recipientEmployeeId, mail.dedupeKey])).toEqual([
      [id("A"), `n5:${result.cascadeGroupId}:${id("A")}`],
      [id("B"), `n5:${result.cascadeGroupId}:${id("B")}`],
    ]);
    expect(mails[0]?.subject).toBe("GEDP 2027: nowy cel zespołowy od Test M1 | GEDP 2027: new team goal from Test M1");
    // Never the goal's content (data minimisation, as WF-07).
    expect(mails[0]?.bodyText).not.toContain("cut scrap");
  });

  it("[Me too] N+1's own goal is the source; it is not 'changed by N+1'; the copies point at it", async () => {
    const result = await assign("M1", ["A"], { self: true });
    const [own] = await goalsOf("M1");
    expect(own).toMatchObject({ id: result.ownGoalId, changedByManager: false, cascadeGroupId: result.cascadeGroupId, cascadedFromId: null });
    expect(await goalsOf("A")).toEqual([expect.objectContaining({ cascadedFromId: result.ownGoalId, changedByManager: true })]);
    // Deleting the source keeps the copy a team goal through its group (ON DELETE SET NULL).
    await db.performanceGoal.delete({ where: { id: own!.id } });
    expect(await goalsOf("A")).toEqual([expect.objectContaining({ cascadedFromId: null, cascadeGroupId: result.cascadeGroupId })]);
  });

  it("[Me too] refused when N+1's own plan is with their validator, with the reason - and nobody gets the goal", async () => {
    const own = await documentWithPlan("M1");
    await transition("M1", own.documentId, "SEND");
    const error = await rejection(assign("M1", ["A"], { self: true }));
    expect(error).toBeInstanceOf(TeamGoalError);
    expect(error).toMatchObject({ code: "RECIPIENTS_REFUSED", refusals: [{ employeeId: id("M1"), reason: "NOT_EDITABLE" }] });
    await expectNothingWritten();
    expect(await documentOf("A")).toBeNull();
  });

  describe("scope: only the people N+1 validates", () => {
    it("an indirect report is forbidden and nothing is written, not even a document", async () => {
      expect(await rejection(assign("M1", ["A", "D"]))).toBeInstanceOf(ForbiddenError);
      await expectNothingWritten();
      expect(await db.gedpDocument.count()).toBe(0);
    });

    it("someone outside the viewer's structure, or an unknown id, is not found (never revealed)", async () => {
      expect(await rejection(assign("M1", ["Y"]))).toBeInstanceOf(NotFoundError);
      expect(await rejection(assignIds("M1", [UNKNOWN_EMPLOYEE_ID]))).toBeInstanceOf(NotFoundError);
      await expectNothingWritten();
    });

    it("N+2 cannot assign to the whole subtree; HR cannot assign to anyone it does not validate", async () => {
      expect(await rejection(assign("N2", ["A"]))).toBeInstanceOf(ForbiddenError);
      expect(await rejection(assign("HR", ["A"]))).toBeInstanceOf(ForbiddenError);
      await expectNothingWritten();
    });

    it("the HR-set substitute validator (WF-09) may assign to the person they validate", async () => {
      const result = await assign("M1", ["X"]);
      expect(result.copies.map((copy) => copy.employeeId)).toEqual([id("X")]);
    });

    it("the viewer cannot tick themselves (that is 'Me too'), nor tick someone twice", async () => {
      await expect(assign("M1", ["A", "M1"])).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });
      await expect(assign("M1", ["A", "A"])).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expectNothingWritten();
    });
  });

  describe("all or nothing, with every refusal named (v2-05 limits per person)", () => {
    it("one full plan and one inactive person refuse the whole save, both with a reason; B gets nothing", async () => {
      await db.cycle.update({ where: { id: cycleId }, data: { maxPerformanceGoals: 1 } });
      await documentWithPlan("A");
      await db.employee.update({ where: { id: id("C") }, data: { isActive: false } });

      const error = await rejection(assign("M1", ["A", "B", "C"]));
      expect(error).toMatchObject({ code: "RECIPIENTS_REFUSED", status: 409 });
      expect((error as TeamGoalError).refusals.toSorted((a, b) => a.employeeId - b.employeeId)).toEqual([
        { employeeId: id("A"), reason: "GOALS_MAX_REACHED" },
        { employeeId: id("C"), reason: "INACTIVE" },
      ]);
      await expectNothingWritten();
      // The documents the save would have created for B and C were rolled back with it.
      expect(await documentOf("B")).toBeNull();
      expect(await documentOf("C")).toBeNull();
      expect(await goalsOf("A")).toHaveLength(1);

      // Unticked, the same goal goes to B.
      expect((await assign("M1", ["B"])).copies).toHaveLength(1);
    });

    it("a weight below the cycle minimum is refused for everyone (one weight), as a field error", async () => {
      await db.cycle.update({ where: { id: cycleId }, data: { minGoalWeight: 10 } });
      const error = await rejection(assign("M1", ["A", "B"], { weight: 5 }));
      expect(error).toBeInstanceOf(PerformanceGoalError);
      expect(error).toMatchObject({ code: "WEIGHT_BELOW_MIN", issues: [{ field: "weight", code: "WEIGHT_BELOW_MIN" }] });
      await expectNothingWritten();
    });

    it("an incomplete goal is refused before the database: a team goal goes straight into the plans", async () => {
      await expect(
        assignTeamGoal(db, as("M1"), { cycleId, recipientIds: [id("A")], includeSelf: false, goal: { title: "Only a title" } }, OPTIONS),
      ).rejects.toMatchObject({ code: "DESCRIPTION_REQUIRED" });
      await expectNothingWritten();
    });

    it("a closed cycle is refused", async () => {
      await db.cycle.update({ where: { id: cycleId }, data: { status: "ZAMKNIETY" } });
      await expect(assign("M1", ["A"])).rejects.toMatchObject({ code: "CYCLE_NOT_OPEN" });
      await expectNothingWritten();
    });
  });

  describe("delivery by status", () => {
    it.each(["DO_WALIDACJI", "ZATWIERDZONY"] as const)(
      "%s: N+1's change, sent to the employee by the same save (ZMIENIONY_PRZEZ_N1), N5 instead of N4",
      async (status) => {
        const { documentId } = await documentWithPlan("A");
        await transition("A", documentId, "SEND");
        if (status === "ZATWIERDZONY") await transition("M1", documentId, "APPROVE");
        const mailsBefore = await db.notificationOutbox.count();

        const result = await assign("M1", ["A"]);
        expect(result.copies).toEqual([expect.objectContaining({ delivery: "SENT_TO_EMPLOYEE", weightTotal: 130 })]);
        expect(await documentOf("A")).toMatchObject({ status: "ZMIENIONY_PRZEZ_N1", pendingManagerChanges: false });

        const last = await db.documentStatusHistory.findFirst({ where: { documentId }, orderBy: { id: "desc" } });
        expect(last).toMatchObject({ fromStatus: status, toStatus: "ZMIENIONY_PRZEZ_N1", authorId: id("M1"), comment: null });
        const revision = await db.documentRevision.findFirst({ where: { documentId }, orderBy: { version: "desc" } });
        expect(revision).toMatchObject({ kind: "SENT_TO_EMPLOYEE", authorId: id("M1") });
        const audit = await db.auditLog.findFirst({ where: { entity: "gedp_document", action: "STATUS_SEND_TO_EMPLOYEE" } });
        expect(audit?.after).toMatchObject({ trigger: TEAM_GOAL_AUDIT_ACTION, cascadeGroupId: result.cascadeGroupId });

        // Exactly one new mail, the N5 one, saying the plan came back and the weights need fixing.
        const mails = await db.notificationOutbox.findMany({ orderBy: { id: "asc" }, skip: mailsBefore });
        expect(mails.map((mail) => [mail.kind, mail.recipientEmployeeId])).toEqual([[TEAM_GOAL_MAIL_KIND, id("A")]]);
        expect(mails[0]?.bodyText).toContain("Twoje cele wróciły do Ciebie");
        expect(mails[0]?.bodyText).toContain("wynosi teraz 130%");

        // The employee sees the new goal at once (no D5 shield: nothing is pending any more).
        const ownerView = await loadPerformanceGoals(db, as("A"), documentId, "OTWARTY");
        expect(ownerView.goals.map((g) => [g.title, g.isTeamGoal])).toEqual([
          ["A own goal", false],
          ["Team: cut scrap", true],
        ]);
        expect(ownerView.canChange).toBe(true);
      },
    );

    it("ZWROCONY is the employee's turn: straight into the plan, status kept", async () => {
      const { documentId } = await documentWithPlan("A");
      await transition("A", documentId, "SEND");
      await db.gedpDocument.update({ where: { id: documentId }, data: { status: "ZWROCONY" } });
      const result = await assign("M1", ["A"]);
      expect(result.copies[0]?.delivery).toBe("ADDED_TO_PLAN");
      expect(await documentOf("A")).toMatchObject({ status: "ZWROCONY", pendingManagerChanges: false });
    });
  });

  it("a large team in validation fits one transaction (each plan goes back: the costliest case)", async () => {
    const TEAM_SIZE = 50;
    const people = Array.from({ length: TEAM_SIZE }, (_, index) => `R${index}`);
    const added = await insertPeople(db, people.map((amei) => ({ amei, managerAmei: null })));
    await db.employee.updateMany({ where: { id: { in: [...added.values()] } }, data: { managerId: id("M1") } });
    ids = new Map([...ids, ...added]);
    for (const amei of people) {
      const { documentId } = await documentWithPlan(amei);
      await transition(amei, documentId, "SEND");
    }

    const result = await assign("M1", people);

    expect(result.copies).toHaveLength(TEAM_SIZE);
    expect(result.copies.every((copy) => copy.delivery === "SENT_TO_EMPLOYEE")).toBe(true);
    expect(await teamMails()).toHaveLength(TEAM_SIZE);
  });

  describe("[D7] weights over 100% (Łukasz 8.12.2026, Mati 8.12.2026)", () => {
    it("the team goal pushes the plan to 130%; the employee cannot send until exactly 100%", async () => {
      const { documentId, goalId } = await documentWithPlan("A", 100);
      await assign("M1", ["A"], { weight: 30 });
      const plan = await loadPerformanceGoals(db, as("A"), documentId, "OTWARTY");
      expect(plan.counters.totalWeightInPlan).toBe(130);

      const blocked = await rejection(transition("A", documentId, "SEND"));
      expect(blocked).toBeInstanceOf(WorkflowError);
      expect(blocked).toMatchObject({
        code: "CONDITIONS_NOT_MET",
        missing: [expect.objectContaining({ key: "workflow.conditions.weightSum", params: { required: 100, current: 130 } })],
      });

      // Lowering another goal is enough.
      await updatePerformanceGoal(db, as("A"), { goalId, mode: "AUTO", goal: goal("A own goal", 70) });
      await expect(transition("A", documentId, "SEND")).resolves.toMatchObject({ to: "DO_WALIDACJI" });
    });

    it("the employee may change the team goal's own weight (not locked); the other copies stay as they were", async () => {
      const { documentId, goalId } = await documentWithPlan("A", 80);
      const result = await assign("M1", ["A", "B"], { weight: 30 });
      const copyA = result.copies.find((copy) => copy.employeeId === id("A"));

      await updatePerformanceGoal(db, as("A"), { goalId: copyA!.goalId, mode: "AUTO", goal: goal("Team: cut scrap", 20) });
      expect((await loadPerformanceGoals(db, as("A"), documentId, "OTWARTY")).counters.totalWeightInPlan).toBe(100);
      await expect(transition("A", documentId, "SEND")).resolves.toMatchObject({ to: "DO_WALIDACJI" });

      // Copies are independent: B's copy keeps the weight N+1 gave it; A's own goal is untouched.
      expect(await goalsOf("B")).toEqual([expect.objectContaining({ weight: 30, title: "Team: cut scrap" })]);
      expect(await goalsOf("A")).toEqual([
        expect.objectContaining({ id: goalId, weight: 80 }),
        expect.objectContaining({ id: copyA!.goalId, weight: 20, cascadeGroupId: result.cascadeGroupId }),
      ]);
    });
  });
});
