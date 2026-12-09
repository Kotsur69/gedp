import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import { parsePackageSnapshot } from "@/domain/document-revision";
import { HR_CORRECTION_MAIL_KIND } from "./mail/hr-correction-mail";
import { ensureOwnDocument, setGroupGoalAcknowledgementAsHr } from "./group-goals";
import { HIERARCHY_TX_OPTIONS, rebuildHierarchy } from "./hierarchy";
import { loadPackageDiff } from "./package-diff";
import { cancelPerformanceGoalAsHr, correctPerformanceGoalAsHr, createPerformanceGoalAsHr } from "./performance-goal-hr";
import { createPerformanceGoal, loadPerformanceGoals, updatePerformanceGoalAsValidator } from "./performance-goals";
import { ForbiddenError, type Viewer } from "./permissions";
import { transitionDocument, type TransitionOptions } from "./workflow";

// v2-17 against Postgres: the HR_CORRECTION revision through JSONB and the readers that lay it over
// their base (D5 owner's version, N+1's diff, the owner's diff after "send to employee"), the live
// active-HR check inside the transaction, and the N7 rows committed with the correction.

describe.skipIf(!hasTestDb)("[v2-17] HR corrections - database", () => {
  // skipIf still runs this body to collect tests, so only connect when a test DB exists.
  const db = hasTestDb ? createTestDb() : null!;
  let ids: Map<string, number>;
  let cycleId: number;
  let typeId: number;

  // No mail is flushed here: the rows stay queued (sending is tested in notification-outbox.test.ts).
  const OPTIONS: TransitionOptions = { mail: { env: { GEDP_APP_URL: "https://gedp.example.com" } }, schedule: () => undefined };
  const REASON = "Agreed in the 1:1";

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
    targetTypeId: typeId,
    target: "Done",
    weight,
  });

  const transition = (amei: string, documentId: number, action: string) =>
    transitionDocument(db, as(amei), { documentId, action }, OPTIONS);

  /** A's document with "Alpha" 60% and "Beta" 40% in the plan, sent by A and approved by M1. */
  async function approvedDocument(): Promise<{ documentId: number; alpha: number; beta: number }> {
    const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected in an open cycle");
    const alpha = await createPerformanceGoal(db, as("A"), { documentId: doc.id, mode: "PLAN", goal: goal("Alpha", 60) });
    const beta = await createPerformanceGoal(db, as("A"), { documentId: doc.id, mode: "PLAN", goal: goal("Beta", 40) });
    await transition("A", doc.id, "SEND");
    await transition("M1", doc.id, "APPROVE");
    return { documentId: doc.id, alpha: alpha.id, beta: beta.id };
  }

  const changes = async (amei: string, documentId: number) =>
    (await loadPackageDiff(db, as(amei), documentId))?.goals.map((change) => [change.goalId, change.kind]);

  const revisionKinds = async (documentId: number) =>
    (await db.documentRevision.findMany({ where: { documentId }, orderBy: { version: "asc" }, select: { kind: true } })).map(
      (row) => row.kind,
    );

  // N2 -> M1 -> A; HR is admin and nobody's manager.
  beforeEach(async () => {
    await resetTestDb(db);
    ids = await insertPeople(db, [
      { amei: "N2", managerAmei: null },
      { amei: "M1", managerAmei: "N2" },
      { amei: "A", managerAmei: "M1" },
      { amei: "HR", managerAmei: null },
    ]);
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: true } });
    await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);
    cycleId = (await db.cycle.create({ data: { year: 2027, status: "OTWARTY" } })).id;
    const type = await db.targetType.create({ data: { cycleId, code: "TEKST", namePl: "Tekst", nameEn: "Text", isNumeric: false } });
    typeId = type.id;
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("HR corrects while N+1 has unsent changes: the owner's version gets HR's changes, every diff keeps only N+1's", async () => {
    const { documentId, alpha, beta } = await approvedDocument();
    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha, goal: goal("Alpha (N+1)", 60) });
    await correctPerformanceGoalAsHr(db, as("HR"), { goalId: beta, goal: goal("Beta (HR)", 40), reason: REASON }, OPTIONS);
    const gamma = { documentId, mode: "PLAN", goal: goal("Gamma (HR)", 10), reason: REASON };
    await createPerformanceGoalAsHr(db, as("HR"), gamma, OPTIONS);

    // D5: the owner still does not see N+1's unsent change, but does see HR's corrections.
    const owner = await loadPerformanceGoals(db, as("A"), documentId, "OTWARTY");
    expect(owner.goals.map((g) => g.title)).toEqual(["Alpha", "Beta (HR)", "Gamma (HR)"]);
    expect(await changes("M1", documentId)).toEqual([[alpha, "CHANGED"]]);

    // Once N+1 hands the changes back, the owner's diff is N+1's change only.
    await transition("M1", documentId, "SEND_TO_EMPLOYEE");
    expect(await changes("A", documentId)).toEqual([[alpha, "CHANGED"]]);
  });

  it("HR's cancel in an approved document leaves the APPROVED revision and the status as they were; N7 rows commit", async () => {
    const { documentId, alpha, beta } = await approvedDocument();
    await cancelPerformanceGoalAsHr(db, as("HR"), { goalId: beta, reason: REASON }, OPTIONS);

    const rows = await db.documentRevision.findMany({ where: { documentId }, orderBy: { version: "asc" } });
    expect(rows.map((row) => row.kind)).toEqual(["SENT", "APPROVED", "HR_CORRECTION"]);
    expect(parsePackageSnapshot(rows[1]!.snapshot).performanceGoals.find((g) => g.id === beta)?.state).toBe("W_PLANIE");
    const document = await db.gedpDocument.findUniqueOrThrow({ where: { id: documentId }, select: { status: true } });
    expect(document).toEqual({ status: "ZATWIERDZONY" });
    const mails = await db.notificationOutbox.findMany({ where: { kind: HR_CORRECTION_MAIL_KIND } });
    expect(mails.map((row) => row.recipientEmployeeId).sort()).toEqual([id("A"), id("M1")].sort());

    // N+1's later first edit invents no baseline: the approval plus HR's correction is current.
    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha, goal: goal("Alpha (N+1)", 60) });
    expect(await revisionKinds(documentId)).toEqual(["SENT", "APPROVED", "HR_CORRECTION"]);
    expect(await changes("M1", documentId)).toEqual([[alpha, "CHANGED"]]);
  });

  it("an HR admin demoted after signing in is refused inside the transaction; nothing is written", async () => {
    const { documentId } = await approvedDocument();
    const template = await db.groupGoalTemplate.create({
      data: { cycleId, type: "PRZYWODZTWO", sortOrder: 1, contentPl: "Lider", contentEn: "Leader" },
    });
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: false } });

    const input = { documentId, templateId: template.id, acknowledged: true, reason: REASON };
    await expect(setGroupGoalAcknowledgementAsHr(db, as("HR"), input, OPTIONS)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await db.groupGoalAck.count({ where: { documentId } })).toBe(0);
    expect(await db.notificationOutbox.count({ where: { kind: HR_CORRECTION_MAIL_KIND } })).toBe(0);
  });
});
