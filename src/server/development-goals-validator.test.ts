import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import { createDevelopmentGoalAsValidator, DevelopmentGoalError } from "./development-goals";
import { ensureOwnDocument } from "./group-goals";
import { HIERARCHY_TX_OPTIONS, rebuildHierarchy } from "./hierarchy";
import { composeDevelopmentGoalMail, DEVELOPMENT_GOAL_MAIL_KIND } from "./mail/development-goal-mail";
import { ForbiddenError, NotFoundError, type Viewer } from "./permissions";
import type { TransitionOptions } from "./workflow";

// v2-16: N+1 adds a development goal to a direct report (N+2 to N+1 likewise). O1: applied at once
// in every status of an open cycle - "Zmieniony przez N+1", never a pending change or a revision -
// plus one N4-style mail to the employee per add.

const APP_URL = "https://gedp.example.com";

describe("development goal mail (v2-16)", () => {
  it("names who added it, the year and the status in Polish then English - never the goal's content", () => {
    const mail = composeDevelopmentGoalMail({
      managerName: "Anna\r\nBcc: x@example.com Nowak",
      cycleYear: 2027,
      status: "ZATWIERDZONY",
      isInPlan: true,
      link: `${APP_URL}/goal-centre`,
    });
    expect(mail.subject).toBe(
      "GEDP 2027: nowy cel rozwojowy od Anna Bcc: x@example.com Nowak | GEDP 2027: new development goal from Anna Bcc: x@example.com Nowak",
    );
    expect(mail.subject).not.toMatch(/[\r\n]/);
    const [polish, english] = mail.text.split("----------------------------------------");
    expect(polish).toContain("dodaje Ci cel rozwojowy na GEDP 2027");
    expect(polish).toContain("Status: Zatwierdzony");
    expect(english).toContain("has added a development goal to your GEDP 2027");
    expect(english).toContain(`${APP_URL}/goal-centre`);
    expect(english).toContain("It is already in your plan");
  });

  it("a goal that stayed a draft asks the employee to complete it instead", () => {
    const mail = composeDevelopmentGoalMail({
      managerName: "Anna Nowak",
      cycleYear: 2027,
      status: "SZKIC",
      isInPlan: false,
      link: `${APP_URL}/goal-centre`,
    });
    expect(mail.text).toContain("Cel jest zapisany jako szkic – uzupełnij go i dodaj do planu.");
    expect(mail.text).toContain("It is saved as a draft – complete it and add it to your plan.");
    expect(mail.text).not.toContain("already in your plan");
  });
});

describe.skipIf(!hasTestDb)("v2-16 N+1 adds a development goal - database", () => {
  // skipIf still runs this body to collect tests, so only connect when a test DB exists.
  const db = hasTestDb ? createTestDb() : null!;
  let ids: Map<string, number>;
  let cycleId: number;
  let competencyId: number;
  let areaId: number;

  const id = (amei: string): number => {
    const value = ids.get(amei);
    if (value === undefined) throw new Error(`unknown test person ${amei}`);
    return value;
  };
  const as = (amei: string): Viewer => ({ id: id(amei), isHrAdmin: amei === "HR" });
  const schedule = vi.fn();
  const options = (): TransitionOptions => ({ mail: { env: { GEDP_APP_URL: APP_URL } }, schedule });
  const planGoal = () => ({
    competencyId,
    developmentAreaId: areaId,
    actionTitle: "Run the supplier negotiation workshop",
    actionDescription: "Prepare and lead two sessions.",
    startDate: "2027-02-01",
    endDate: "2027-11-30",
    progress: "DO_ROZPOCZECIA",
  });
  const add = (actor: string, documentId: number, goal: unknown = planGoal()) =>
    createDevelopmentGoalAsValidator(db, as(actor), { documentId, mode: "AUTO", goal }, options());

  async function ownDocument(amei: string): Promise<number> {
    const doc = await ensureOwnDocument(db, as(amei), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected in an open cycle");
    return doc.id;
  }

  const mails = () =>
    db.notificationOutbox.findMany({
      where: { kind: DEVELOPMENT_GOAL_MAIL_KIND },
      orderBy: { id: "asc" },
      select: { recipientEmployeeId: true, dedupeKey: true, subject: true, bodyText: true },
    });

  beforeEach(async () => {
    schedule.mockClear();
    await resetTestDb(db);
    // TOP -> M1 -> A, B; HR on its own.
    ids = await insertPeople(db, [
      { amei: "TOP", managerAmei: null },
      { amei: "M1", managerAmei: "TOP" },
      { amei: "A", managerAmei: "M1" },
      { amei: "B", managerAmei: "M1" },
      { amei: "HR", managerAmei: null },
    ]);
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: true } });
    await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);
    cycleId = (await db.cycle.create({ data: { year: 2027, status: "OTWARTY" } })).id;
    competencyId = (await db.competency.create({ data: { cycleId, namePl: "Odwaga", nameEn: "Courage" } })).id;
    areaId = (await db.developmentArea.create({ data: { cycleId, namePl: "Obecna rola", nameEn: "Current role" } })).id;
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("[v2-16, O1] N+1 adds a goal in every open-cycle status: flagged, audited, mailed, applied at once", async () => {
    const documentId = await ownDocument("A");
    const statuses = ["SZKIC", "ZWROCONY", "ZMIENIONY_PRZEZ_N1", "DO_WALIDACJI", "ZATWIERDZONY"] as const;
    const goalIds: number[] = [];
    for (const status of statuses) {
      await db.gedpDocument.update({ where: { id: documentId }, data: { status } });
      const created = await add("M1", documentId);
      expect(created).toMatchObject({ documentId, state: "W_PLANIE", changedByManager: true, draftReason: null });
      goalIds.push(created.id);
      // Never a pending change, a revision or a status change.
      expect(
        await db.gedpDocument.findUniqueOrThrow({ where: { id: documentId }, select: { status: true, pendingManagerChanges: true } }),
      ).toEqual({ status, pendingManagerChanges: false });
    }
    expect(await db.documentRevision.count({ where: { documentId } })).toBe(0);

    const audit = await db.auditLog.findMany({
      where: { entity: "development_goal", action: "CREATE_BY_MANAGER" },
      orderBy: { id: "asc" },
    });
    expect(audit).toHaveLength(statuses.length);
    expect(audit[0]).toMatchObject({
      actorId: id("M1"),
      entityId: String(goalIds[0]),
      after: { documentId, actionTitle: "Run the supplier negotiation workshop", changedByManager: true },
    });

    // One mail per add, to the employee only; flushed after each commit.
    const queued = await mails();
    expect(queued.map((mail) => [mail.recipientEmployeeId, mail.dedupeKey])).toEqual(
      goalIds.map((goalId) => [id("A"), `devgoal:${goalId}`]),
    );
    expect(queued[3]?.bodyText).toContain("Status: Do walidacji");
    for (const mail of queued) expect(`${mail.subject}${mail.bodyText}`).not.toContain("supplier negotiation");
    expect(schedule).toHaveBeenCalledTimes(statuses.length);
  });

  it("[v2-16] N+2 adds to their own N+1; nobody else may: owner, indirect superior, peer, HR", async () => {
    const reportDocument = await ownDocument("A");
    const managerDocument = await ownDocument("M1");

    // N+2 -> N+1: TOP is M1's direct manager.
    expect(await add("TOP", managerDocument)).toMatchObject({ changedByManager: true });

    // Owner (validates nobody's own goals), N+2 for an indirect report, HR as such: may view, not validate.
    for (const actor of ["A", "TOP", "HR"]) {
      await expect(add(actor, reportDocument)).rejects.toBeInstanceOf(ForbiddenError);
    }
    // A peer may not even see the document.
    await expect(add("B", reportDocument)).rejects.toBeInstanceOf(NotFoundError);

    expect(await db.developmentGoal.count({ where: { documentId: reportDocument } })).toBe(0);
    expect((await mails()).map((mail) => mail.recipientEmployeeId)).toEqual([id("M1")]);
  });

  it("[WF-09] the HR-designated override validator may add as well", async () => {
    await db.employee.update({ where: { id: id("A") }, data: { validatorOverrideId: id("B") } });
    const documentId = await ownDocument("A");
    expect(await add("B", documentId)).toMatchObject({ changedByManager: true });
    expect(await db.auditLog.count({ where: { actorId: id("B"), action: "CREATE_BY_MANAGER" } })).toBe(1);
  });

  it("[v2-05, v2-08] owner's rules apply: a full plan keeps a draft (with the reason); a closed cycle refuses", async () => {
    await db.cycle.update({ where: { id: cycleId }, data: { maxDevelopmentGoals: 1 } });
    const documentId = await ownDocument("A");
    expect(await add("M1", documentId)).toMatchObject({ state: "W_PLANIE" });
    const draft = await add("M1", documentId);
    expect(draft).toMatchObject({ state: "SZKIC", changedByManager: true, draftReason: { fields: [], isPlanFull: true } });

    await db.cycle.update({ where: { id: cycleId }, data: { status: "ZAMKNIETY" } });
    const refused = add("M1", documentId);
    await expect(refused).rejects.toBeInstanceOf(DevelopmentGoalError);
    await expect(refused).rejects.toMatchObject({ code: "NOT_EDITABLE", status: 409 });
    expect(await db.developmentGoal.count({ where: { documentId } })).toBe(2);
    const [inPlan, asDraft] = await mails();
    expect(inPlan?.bodyText).toContain("It is already in your plan");
    expect(asDraft?.bodyText).toContain("It is saved as a draft");
  });

  it("a mail that cannot be queued rolls the goal back: no goal, no audit row, nothing flushed", async () => {
    const documentId = await ownDocument("A");
    const broken: TransitionOptions = { mail: { env: { GEDP_APP_URL: "not a url", NODE_ENV: "production" } }, schedule };
    await expect(
      createDevelopmentGoalAsValidator(db, as("M1"), { documentId, mode: "AUTO", goal: planGoal() }, broken),
    ).rejects.toThrow();
    expect(await db.developmentGoal.count()).toBe(0);
    expect(await db.auditLog.count({ where: { action: "CREATE_BY_MANAGER" } })).toBe(0);
    expect(await mails()).toEqual([]);
    expect(schedule).not.toHaveBeenCalled();
  });

  it("an invalid payload writes nothing; an inactive employee gets the goal but no mail", async () => {
    const documentId = await ownDocument("A");
    await expect(add("M1", documentId, { ...planGoal(), endDate: "2027-01-01" })).rejects.toBeInstanceOf(
      DevelopmentGoalError,
    );
    expect(await db.developmentGoal.count()).toBe(0);

    await db.employee.update({ where: { id: id("A") }, data: { isActive: false } });
    expect(await add("M1", documentId)).toMatchObject({ changedByManager: true });
    expect(await mails()).toEqual([]);
    expect(schedule).not.toHaveBeenCalled();
  });
});
