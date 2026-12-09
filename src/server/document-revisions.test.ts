import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import { diffPackage, parsePackageSnapshot, type PackageSnapshot } from "@/domain/document-revision";
import { updateGoalProgress } from "./goal-progress";
import { ensureOwnDocument } from "./group-goals";
import { loadPackageDiff } from "./package-diff";
import { copyPerformanceGoalsFromPreviousYear, countCopyableGoals } from "./performance-goal-copy";
import { HIERARCHY_TX_OPTIONS, rebuildHierarchy } from "./hierarchy";
import {
  cancelPerformanceGoal,
  cancelPerformanceGoalAsValidator,
  createPerformanceGoal,
  createPerformanceGoalAsValidator,
  deletePerformanceGoal,
  loadPerformanceGoals,
  updatePerformanceGoal,
  updatePerformanceGoalAsValidator,
} from "./performance-goals";
import { correctPerformanceGoalAsHr } from "./performance-goal-hr";
import { ForbiddenError, NotFoundError, type Viewer } from "./permissions";
import { revertDocumentStatus, transitionDocument, type TransitionOptions } from "./workflow";

// Workflow v2 against Postgres (card v2-12): what the in-memory fake cannot show - the owner's
// read path under D5, snapshots that went through JSONB, and concurrent writers serialised by the
// document row lock. Rules: src/domain/document-status.ts, src/domain/document-revision.ts.

describe.skipIf(!hasTestDb)("workflow v2 - database", () => {
  // skipIf still runs this body to collect tests, so only connect when a test DB exists.
  const db = hasTestDb ? createTestDb() : null!;
  let ids: Map<string, number>;
  let cycleId: number;
  let numericTypeId: number;

  // No mail is flushed here: the rows stay queued (sending is tested in notification-outbox.test.ts).
  const OPTIONS: TransitionOptions = { mail: { env: { GEDP_APP_URL: "https://gedp.example.com" } }, schedule: () => undefined };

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

  const transition = (amei: string, documentId: number, action: string, comment?: string) =>
    transitionDocument(db, as(amei), { documentId, action, comment }, OPTIONS);

  /** A's document with goals "Alpha" 60% and "Beta" 40% in the plan, sent by A and approved by M1. */
  async function approvedDocument(): Promise<{ documentId: number; alpha: number; beta: number }> {
    const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected in an open cycle");
    const alpha = await createPerformanceGoal(db, as("A"), { documentId: doc.id, mode: "PLAN", goal: goal("Alpha", 60) });
    const beta = await createPerformanceGoal(db, as("A"), { documentId: doc.id, mode: "PLAN", goal: goal("Beta", 40) });
    await transition("A", doc.id, "SEND");
    await transition("M1", doc.id, "APPROVE");
    return { documentId: doc.id, alpha: alpha.id, beta: beta.id };
  }

  async function revisions(documentId: number) {
    const rows = await db.documentRevision.findMany({ where: { documentId }, orderBy: { version: "asc" } });
    return rows.map((row) => ({ ...row, snapshot: parsePackageSnapshot(row.snapshot) }));
  }

  const titleOf = (snapshot: PackageSnapshot, goalId: number) => snapshot.performanceGoals.find((g) => g.id === goalId)?.title;

  async function documentRow(documentId: number) {
    return db.gedpDocument.findUniqueOrThrow({ where: { id: documentId }, select: { status: true, pendingManagerChanges: true } });
  }

  // N2 -> M1 -> {A, B}; HR is admin and nobody's manager.
  beforeEach(async () => {
    await resetTestDb(db);
    ids = await insertPeople(db, [
      { amei: "N2", managerAmei: null },
      { amei: "M1", managerAmei: "N2" },
      { amei: "A", managerAmei: "M1" },
      { amei: "B", managerAmei: "M1" },
      { amei: "HR", managerAmei: null },
    ]);
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: true } });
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

  it("[D5] the owner keeps seeing the approved version until N+1 sends; N+1, N+2 and HR see the live rows", async () => {
    const { documentId, alpha, beta } = await approvedDocument();

    // N+1's mid-year batch: a changed goal, a cancelled goal, a new goal (130% in total: O2).
    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha, goal: { ...goal("Alpha (narrower)", 50) } });
    await cancelPerformanceGoalAsValidator(db, as("M1"), { goalId: beta });
    const gamma = await createPerformanceGoalAsValidator(db, as("M1"), { documentId, mode: "PLAN", goal: goal("Gamma", 80) });
    expect(await documentRow(documentId)).toEqual({ status: "ZATWIERDZONY", pendingManagerChanges: true });

    const owner = await loadPerformanceGoals(db, as("A"), documentId, "OTWARTY");
    expect(owner.goals.map((g) => [g.id, g.title, g.weight, g.state])).toEqual([
      [alpha, "Alpha", 60, "W_PLANIE"],
      [beta, "Beta", 40, "W_PLANIE"],
    ]);
    expect(owner).toMatchObject({ status: "ZATWIERDZONY", canChange: false, canUpdateProgress: true });
    expect(owner.counters.totalWeightInPlan).toBe(100);

    for (const amei of ["M1", "N2", "HR"]) {
      const live = await loadPerformanceGoals(db, as(amei), documentId, "OTWARTY");
      expect(live.goals.map((g) => [g.id, g.title, g.state])).toEqual([
        [alpha, "Alpha (narrower)", "W_PLANIE"],
        [beta, "Beta", "ANULOWANY"],
        [gamma.id, "Gamma", "W_PLANIE"],
      ]);
    }

    // The owner keeps moving progress meanwhile: written to the live row, shown on the approved version.
    await updateGoalProgress(db, as("A"), { part: "PERFORMANCE", goalId: alpha, progress: "W_TRAKCIE" });
    expect((await loadPerformanceGoals(db, as("A"), documentId, "OTWARTY")).goals[0]).toMatchObject({
      title: "Alpha",
      progress: "W_TRAKCIE",
    });
    // A goal N+1 added does not exist for the owner yet.
    await expect(
      updateGoalProgress(db, as("A"), { part: "PERFORMANCE", goalId: gamma.id, progress: "W_TRAKCIE" }),
    ).rejects.toBeInstanceOf(NotFoundError);

    // N+2 cannot send N+1's changes; N+1 can.
    await expect(transition("N2", documentId, "SEND_TO_EMPLOYEE")).rejects.toBeInstanceOf(ForbiddenError);
    await transition("M1", documentId, "SEND_TO_EMPLOYEE", "New line goal, Beta dropped");

    const after = await loadPerformanceGoals(db, as("A"), documentId, "OTWARTY");
    expect(after.status).toBe("ZMIENIONY_PRZEZ_N1");
    expect(after.canChange).toBe(true);
    expect(after.goals.map((g) => [g.id, g.title, g.state])).toEqual([
      [alpha, "Alpha (narrower)", "W_PLANIE"],
      [beta, "Beta", "ANULOWANY"],
      [gamma.id, "Gamma", "W_PLANIE"],
    ]);
    // The progress the owner set while N+1 was editing survived the send.
    expect(after.goals[0]?.progress).toBe("W_TRAKCIE");

    // Revisions: what was sent, approved and sent back - and the diff the owner will be shown.
    const rows = await revisions(documentId);
    expect(rows.map((row) => [row.version, row.kind, row.authorId])).toEqual([
      [1, "SENT", id("A")],
      [2, "APPROVED", id("M1")],
      [3, "SENT_TO_EMPLOYEE", id("M1")],
    ]);
    const [, approved, sentBack] = rows;
    expect(
      diffPackage(approved!.snapshot.performanceGoals, sentBack!.snapshot.performanceGoals).map((d) => [d.goalId, d.kind]),
    ).toEqual([
      [alpha, "CHANGED"],
      [beta, "CANCELLED"],
      [gamma.id, "ADDED"],
    ]);
  });

  it("[D5, v2-13] in validation the owner keeps seeing the version they sent until N+1 sends the changes", async () => {
    const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected in an open cycle");
    const alpha = await createPerformanceGoal(db, as("A"), { documentId: doc.id, mode: "PLAN", goal: goal("Alpha", 100) });
    await transition("A", doc.id, "SEND");

    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha.id, goal: goal("Alpha (N+1)", 70) });
    const gamma = await createPerformanceGoalAsValidator(db, as("M1"), { documentId: doc.id, mode: "PLAN", goal: goal("Gamma", 30) });
    // The SENT revision still matches the rows N+1 started from: no baseline.
    expect((await revisions(doc.id)).map((row) => row.kind)).toEqual(["SENT"]);

    const owner = await loadPerformanceGoals(db, as("A"), doc.id, "OTWARTY");
    expect(owner.goals.map((g) => [g.id, g.title, g.weight, g.changedByManager])).toEqual([[alpha.id, "Alpha", 100, false]]);
    expect(owner).toMatchObject({ status: "DO_WALIDACJI", canChange: false, canUpdateProgress: false });
    expect(owner.counters.changedByManager).toBe(0);
    await expect(cancelPerformanceGoal(db, as("A"), { goalId: gamma.id })).rejects.toBeInstanceOf(NotFoundError);
    expect((await loadPerformanceGoals(db, as("M1"), doc.id, "OTWARTY")).goals.map((g) => g.title)).toEqual([
      "Alpha (N+1)",
      "Gamma",
    ]);

    await transition("M1", doc.id, "SEND_TO_EMPLOYEE");
    const after = await loadPerformanceGoals(db, as("A"), doc.id, "OTWARTY");
    expect(after.goals.map((g) => [g.title, g.weight, g.changedByManager])).toEqual([
      ["Alpha (N+1)", 70, true],
      ["Gamma", 30, true],
    ]);
  });

  it("[D5, v2-13] a document sent before v2-12 (no revision) gets a SENT baseline on N+1's first edit", async () => {
    const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected");
    const alpha = await createPerformanceGoal(db, as("A"), { documentId: doc.id, mode: "PLAN", goal: goal("Legacy", 100) });
    // Sent the old way: status and history only, no revision.
    await db.gedpDocument.update({ where: { id: doc.id }, data: { status: "DO_WALIDACJI" } });
    await db.documentStatusHistory.create({
      data: { documentId: doc.id, fromStatus: "SZKIC", toStatus: "DO_WALIDACJI", authorId: id("A") },
    });

    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha.id, goal: goal("Legacy (N+1)", 100) });
    const [baseline] = await revisions(doc.id);
    expect(baseline).toMatchObject({ version: 1, kind: "SENT", authorId: id("A") });
    expect(titleOf(baseline!.snapshot, alpha.id)).toBe("Legacy");
    expect((await loadPerformanceGoals(db, as("A"), doc.id, "OTWARTY")).goals.map((g) => g.title)).toEqual(["Legacy"]);
  });

  it("[v2-13] each side gets its diff: N+1 their unsent changes, the owner what N+1 sent, N+1 what the owner changed", async () => {
    const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected in an open cycle");
    const alpha = await createPerformanceGoal(db, as("A"), { documentId: doc.id, mode: "PLAN", goal: goal("Alpha", 100) });
    await transition("A", doc.id, "SEND");
    // First send: never handed back, so N+1 has nothing to compare with yet.
    expect(await loadPackageDiff(db, as("M1"), doc.id)).toBeNull();

    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha.id, goal: goal("Alpha", 60) });
    const gamma = await createPerformanceGoalAsValidator(db, as("M1"), { documentId: doc.id, mode: "PLAN", goal: goal("Gamma", 40) });
    const pending = await loadPackageDiff(db, as("M1"), doc.id);
    expect(pending).toMatchObject({ perspective: "VALIDATOR_PENDING", summary: { added: 1, changed: 1, cancelled: 0, removed: 0 } });
    expect(pending?.goals).toEqual([
      { goalId: alpha.id, kind: "CHANGED", title: "Alpha", changes: [{ field: "weight", before: 100, after: 60 }] },
      { goalId: gamma.id, kind: "ADDED", title: "Gamma", changes: [] },
    ]);
    // D5: no diff - and so no trace of the draft - for the owner, N+2 or HR.
    for (const amei of ["A", "N2", "HR"]) expect(await loadPackageDiff(db, as(amei), doc.id)).toBeNull();

    await transition("M1", doc.id, "SEND_TO_EMPLOYEE", "Split the goal");
    const owner = await loadPackageDiff(db, as("A"), doc.id);
    expect(owner).toMatchObject({ perspective: "OWNER", summary: { added: 1, changed: 1 } });
    expect(owner?.goals.map((g) => [g.goalId, g.kind])).toEqual([
      [alpha.id, "CHANGED"],
      [gamma.id, "ADDED"],
    ]);
    expect(await loadPackageDiff(db, as("M1"), doc.id)).toBeNull();

    // The owner accepts as is and re-sends: N+1 sees that nothing changed since the hand-back.
    await transition("A", doc.id, "SEND");
    expect(await loadPackageDiff(db, as("M1"), doc.id)).toMatchObject({
      perspective: "VALIDATOR_OWNER_CHANGES",
      goals: [],
      summary: { added: 0, changed: 0, cancelled: 0, removed: 0 },
    });
  });

  it("[v2-12] a snapshot survives the JSONB round trip with every field the owner sees", async () => {
    const { documentId, alpha } = await approvedDocument();
    const [sent] = await revisions(documentId);
    expect(sent!.snapshot.performanceGoals.find((g) => g.id === alpha)).toEqual({
      id: alpha,
      title: "Alpha",
      description: "Alpha - description",
      measures: "Monthly report",
      startDate: "2027-02-01",
      dueDate: "2027-11-30",
      progress: 0,
      targetTypeId: numericTypeId,
      targetTypeCode: "LICZBA",
      target: "120",
      weight: 60,
      state: "W_PLANIE",
      changedByManager: false,
    });
  });

  it("[D5] a document approved before v2-12 (no revision) keeps its approved version from N+1's first edit", async () => {
    const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected");
    const alpha = await createPerformanceGoal(db, as("A"), { documentId: doc.id, mode: "PLAN", goal: goal("Legacy", 100) });
    // Approved the old way: status and history only, no revision.
    await db.gedpDocument.update({ where: { id: doc.id }, data: { status: "ZATWIERDZONY", validatorId: id("M1") } });
    await db.documentStatusHistory.create({
      data: { documentId: doc.id, fromStatus: "DO_WALIDACJI", toStatus: "ZATWIERDZONY", authorId: id("M1") },
    });

    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha.id, goal: goal("Legacy (changed)", 100) });
    const [baseline] = await revisions(doc.id);
    expect(baseline).toMatchObject({ version: 1, kind: "APPROVED", authorId: id("M1") });
    expect(titleOf(baseline!.snapshot, alpha.id)).toBe("Legacy");
    expect((await loadPerformanceGoals(db, as("A"), doc.id, "OTWARTY")).goals.map((g) => g.title)).toEqual(["Legacy"]);
  });

  it("[D5] an approval the rows still match needs no new baseline on N+1's first edit", async () => {
    const { documentId, alpha } = await approvedDocument();
    // Progress is not part of the plan: moving it does not make the approval stale.
    await updateGoalProgress(db, as("A"), { part: "PERFORMANCE", goalId: alpha, progress: "UKONCZONY" });
    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha, goal: goal("Alpha (N+1)", 60) });
    expect((await revisions(documentId)).map((row) => row.kind)).toEqual(["SENT", "APPROVED"]);
  });

  it("[D5][v2-17] an HR correction of an approved document is its own revision; the approval stays as approved", async () => {
    const { documentId, alpha, beta } = await approvedDocument();
    await correctPerformanceGoalAsHr(
      db,
      as("HR"),
      { goalId: beta, goal: goal("Beta (HR typo fix)", 40), reason: "Typo in the title" },
      OPTIONS,
    );
    await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha, goal: goal("Alpha (N+1)", 60) });

    // No baseline is invented on N+1's first edit: the approval plus HR's correction is the owner's version.
    const rows = await revisions(documentId);
    expect(rows.map((row) => [row.version, row.kind, row.authorId])).toEqual([
      [1, "SENT", id("A")],
      [2, "APPROVED", id("M1")],
      [3, "HR_CORRECTION", id("HR")],
    ]);
    expect(titleOf(rows[1]!.snapshot, beta)).toBe("Beta");
    expect(parsePackageSnapshot(rows[2]!.snapshot).correction).toMatchObject({
      goalId: beta,
      before: { title: "Beta" },
      after: { title: "Beta (HR typo fix)" },
    });
    const owner = await loadPerformanceGoals(db, as("A"), documentId, "OTWARTY");
    expect(owner.goals.map((g) => g.title)).toEqual(["Alpha", "Beta (HR typo fix)"]);
    // N+1's pending diff shows N+1's own change only, never HR's.
    const diff = await loadPackageDiff(db, as("M1"), documentId);
    expect(diff?.goals.map((change) => [change.goalId, change.kind])).toEqual([[alpha, "CHANGED"]]);
  });

  it("[D5] a goal N+1 added and has not sent is 'not found' for every owner write, like another document's goal", async () => {
    const { documentId, alpha } = await approvedDocument();
    const hidden = await createPerformanceGoalAsValidator(db, as("M1"), { documentId, mode: "PLAN", goal: goal("Hidden", 10) });
    const writes = [
      () => updatePerformanceGoal(db, as("A"), { goalId: hidden.id, mode: "AUTO", goal: goal("Probe", 10) }),
      () => deletePerformanceGoal(db, as("A"), { goalId: hidden.id }),
      () => cancelPerformanceGoal(db, as("A"), { goalId: hidden.id }),
    ];
    for (const write of writes) await expect(write()).rejects.toBeInstanceOf(NotFoundError);
    // A goal the owner does see answers as before: the approved package is not editable.
    await expect(cancelPerformanceGoal(db, as("A"), { goalId: alpha })).rejects.toMatchObject({ code: "NOT_EDITABLE" });
  });

  it("[D5] 'copy last year' takes the approved version when N+1 left unsent changes in last year's document", async () => {
    const lastYear = await db.cycle.create({ data: { year: 2026, status: "ZAMKNIETY" } });
    const old = await db.gedpDocument.create({
      data: { employeeId: id("A"), cycleId: lastYear.id, status: "ZATWIERDZONY", pendingManagerChanges: true },
    });
    const kept = await db.performanceGoal.create({
      data: { documentId: old.id, title: "Changed by N+1, unsent", state: "W_PLANIE", weight: 100, targetTypeId: numericTypeId },
    });
    await db.performanceGoal.create({
      data: { documentId: old.id, title: "Added by N+1, unsent", state: "W_PLANIE", weight: 20, targetTypeId: numericTypeId },
    });
    await db.documentRevision.create({
      data: {
        documentId: old.id,
        version: 1,
        kind: "APPROVED",
        authorId: id("M1"),
        snapshot: {
          version: 1,
          performanceGoals: [
            {
              id: kept.id,
              title: "As approved",
              description: null,
              measures: null,
              startDate: "2026-02-01",
              dueDate: "2026-11-30",
              progress: 50,
              targetTypeId: null,
              targetTypeCode: "LICZBA",
              target: "7",
              weight: 100,
              state: "W_PLANIE",
              changedByManager: false,
            },
          ],
        },
      },
    });

    expect(await countCopyableGoals(db, as("A"), 2027)).toEqual({ previousYear: 2026, count: 1 });
    const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
    const copied = await copyPerformanceGoalsFromPreviousYear(db, as("A"), { documentId: doc!.id });
    expect(copied.map((g) => [g.title, g.target, g.weight, g.dueDate, g.targetTypeCode, g.state])).toEqual([
      ["As approved", "7", 100, "2027-11-30", "LICZBA", "SZKIC"],
    ]);
  });

  it("[point 7] an approved goal is cancelled, never deleted, after an HR revert; a goal never approved is refused as before", async () => {
    const { documentId, alpha } = await approvedDocument();
    await revertDocumentStatus(db, as("HR"), { documentId, from: "ZATWIERDZONY", to: "SZKIC", reason: "Wrong year" });

    await expect(deletePerformanceGoal(db, as("A"), { goalId: alpha })).resolves.toMatchObject({
      outcome: "CANCELLED",
      goal: { id: alpha, state: "ANULOWANY" },
    });
    expect(await db.performanceGoal.findUniqueOrThrow({ where: { id: alpha }, select: { state: true } })).toEqual({
      state: "ANULOWANY",
    });

    const fresh = await createPerformanceGoal(db, as("A"), { documentId, mode: "DRAFT", goal: { title: "Fresh" } });
    // Sent before, so a goal that was never approved is still only cancelled through "Anuluj cel" (G2-25).
    await expect(deletePerformanceGoal(db, as("A"), { goalId: fresh.id })).rejects.toMatchObject({ code: "DOCUMENT_ALREADY_SENT" });
  });

  describe("concurrency: the document row lock serialises N+1, the owner and every status change", () => {
    it("two N+1 edits race a send-to-employee: the snapshot holds exactly the edits that committed first", async () => {
      const { documentId, alpha, beta } = await approvedDocument();
      await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha, goal: goal("Alpha 1", 60) });

      const [editAlpha, editBeta, send] = await Promise.allSettled([
        updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha, goal: goal("Alpha 2", 60) }),
        updatePerformanceGoalAsValidator(db, as("M1"), { goalId: beta, goal: goal("Beta 2", 40) }),
        transition("M1", documentId, "SEND_TO_EMPLOYEE"),
      ]);
      expect(send.status).toBe("fulfilled");
      const sentBack = (await revisions(documentId)).find((row) => row.kind === "SENT_TO_EMPLOYEE");
      const cases = [
        [editAlpha, alpha, "Alpha 2"],
        [editBeta, beta, "Beta 2"],
      ] as const;
      for (const [edit, goalId, title] of cases) {
        if (edit.status === "fulfilled") {
          expect(titleOf(sentBack!.snapshot, goalId)).toBe(title);
        } else {
          // Too late: the package is with the owner now.
          expect(edit.reason).toMatchObject({ code: "NOT_EDITABLE" });
          expect(titleOf(sentBack!.snapshot, goalId)).not.toBe(title);
        }
      }
      expect(await documentRow(documentId)).toEqual({ status: "ZMIENIONY_PRZEZ_N1", pendingManagerChanges: false });
    });

    it("an approve racing an N+1 edit never approves the edit", async () => {
      const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
      if (!doc) throw new Error("document expected");
      const alpha = await createPerformanceGoal(db, as("A"), { documentId: doc.id, mode: "PLAN", goal: goal("Alpha", 100) });
      await transition("A", doc.id, "SEND");

      const [approve, edit] = await Promise.allSettled([
        transition("M1", doc.id, "APPROVE"),
        updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha.id, goal: goal("Alpha (N+1)", 100) }),
      ]);
      expect(edit.status).toBe("fulfilled");
      const approvedRevision = (await revisions(doc.id)).find((row) => row.kind === "APPROVED");
      if (approve.status === "fulfilled") {
        // Approved first; the edit then started a mid-year batch on the approved document.
        expect(titleOf(approvedRevision!.snapshot, alpha.id)).toBe("Alpha");
        expect(await documentRow(doc.id)).toEqual({ status: "ZATWIERDZONY", pendingManagerChanges: true });
      } else {
        expect(approve.reason).toMatchObject({ code: "PENDING_MANAGER_CHANGES" });
        expect(approvedRevision).toBeUndefined();
        expect(await documentRow(doc.id)).toEqual({ status: "DO_WALIDACJI", pendingManagerChanges: true });
      }
    });

    it("the owner's re-send racing an N+1 edit: the edit is refused or lands after the send, never in the sent package", async () => {
      const { documentId, alpha } = await approvedDocument();
      await updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha, goal: goal("Alpha 1", 60) });
      await transition("M1", documentId, "SEND_TO_EMPLOYEE");

      const [send, edit] = await Promise.allSettled([
        transition("A", documentId, "SEND"),
        updatePerformanceGoalAsValidator(db, as("M1"), { goalId: alpha, goal: goal("Alpha 2", 60) }),
      ]);
      expect(send.status).toBe("fulfilled");
      const resent = (await revisions(documentId)).filter((row) => row.kind === "SENT").at(-1);
      expect(titleOf(resent!.snapshot, alpha)).toBe("Alpha 1");
      const row = await documentRow(documentId);
      if (edit.status === "fulfilled") {
        expect(row).toEqual({ status: "DO_WALIDACJI", pendingManagerChanges: true });
      } else {
        expect(edit.reason).toMatchObject({ code: "NOT_EDITABLE" });
        expect(row).toEqual({ status: "DO_WALIDACJI", pendingManagerChanges: false });
      }
    });
  });
});
