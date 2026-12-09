import { describe, expect, it } from "vitest";
import type { PackageGoalSnapshot } from "@/domain/document-revision";
import type { DocumentStatusValue } from "@/domain/document-status";
import {
  A,
  B,
  createFakeDb,
  DOC_A,
  expectWorkflowError,
  HR,
  M1,
  N2,
  rejection,
  seed,
  viewer,
  type State,
} from "../../tests/setup/workflow-fake-db";
import { updateDevelopmentGoalAsValidator } from "./development-goals";
import {
  cancelPerformanceGoalAsValidator,
  createPerformanceGoalAsValidator,
  deletePerformanceGoal,
  updatePerformanceGoalAsValidator,
} from "./performance-goals";
import { ForbiddenError, NotFoundError } from "./permissions";
import { loadDocumentWorkflow, revertDocumentStatus, transitionDocument } from "./workflow";

// Workflow v2 (card v2-12; plan v2 section 2, D2, D5; Mati 9.12.2026: O1 package = performance
// goals, O2 N+1 sends changes at any weight) against the in-memory fake client. The read path of
// D5, JSONB snapshots, grants and concurrency run against Postgres in document-revisions.test.ts.

/** Columns the fake seed leaves out, with the values a real row has (the "Tekst" type is id 1). */
const DRAFT_COLUMNS = {
  description: null,
  measures: null,
  startDate: null,
  dueDate: null,
  targetTypeId: 1,
  targetValue: null,
};

/**
 * A's document in `status`, optionally with N+1's changes pending. Every goal is a complete row (as
 * in the database), so its package snapshot parses; draft 202 is titled "Draft".
 */
function v2Seed(status: DocumentStatusValue, pending = false): State {
  const initial = seed(status);
  initial.documents = initial.documents.map((doc) => (doc.id === DOC_A ? { ...doc, pendingManagerChanges: pending } : doc));
  initial.performanceGoals = initial.performanceGoals.map((g) => ({
    ...DRAFT_COLUMNS,
    title: `Goal ${g.id}`,
    ...g,
    changedByManager: false,
    ...(g.id === 202 ? { ...DRAFT_COLUMNS, title: "Draft" } : {}),
  }));
  return initial;
}

const docA = (fake: ReturnType<typeof createFakeDb>) => fake.state.documents.find((doc) => doc.id === DOC_A);
const sendToEmployee = (comment?: string) => ({ documentId: DOC_A, action: "SEND_TO_EMPLOYEE", comment });
const editDraft = { goalId: 202, goal: { title: "Clarified by N+1" } };

/** A goal in the plan as the PLAN schema accepts it (the fake offers only the "Tekst" type, id 1). */
const PLAN_GOAL = {
  title: "Cut scrap on line 4",
  description: "Scrap below 2%.",
  measures: "Monthly scrap report",
  startDate: "2027-02-01",
  dueDate: "2027-11-30",
  progress: "DO_ROZPOCZECIA",
  targetTypeId: 1,
  target: "Below 2%",
  weight: 30,
};

function snapshotGoal(id: number, extra: Partial<PackageGoalSnapshot> = {}): PackageGoalSnapshot {
  return {
    id,
    title: `Goal ${id}`,
    description: null,
    measures: null,
    startDate: null,
    dueDate: null,
    progress: 0,
    targetTypeId: null,
    targetTypeCode: null,
    target: null,
    weight: null,
    state: "W_PLANIE",
    changedByManager: false,
    ...extra,
  };
}

describe("[v2-12] SEND_TO_EMPLOYEE - N+1's batched changes go back to the owner", () => {
  it.each(["DO_WALIDACJI", "ZATWIERDZONY"] as const)(
    "from %s with pending changes: ZMIENIONY_PRZEZ_N1, comment in the history, mark cleared, SENT_TO_EMPLOYEE revision",
    async (status) => {
      const fake = createFakeDb(v2Seed(status, true));
      const result = await transitionDocument(fake.as(viewer(M1)), viewer(M1), sendToEmployee("  Lowered two weights  "));

      expect(result).toMatchObject({ from: status, to: "ZMIENIONY_PRZEZ_N1" });
      expect(docA(fake)).toMatchObject({ status: "ZMIENIONY_PRZEZ_N1", pendingManagerChanges: false, validatorId: M1 });
      expect(fake.state.history).toEqual([
        expect.objectContaining({ fromStatus: status, toStatus: "ZMIENIONY_PRZEZ_N1", authorId: M1, comment: "Lowered two weights" }),
      ]);
      expect(fake.state.revisions).toEqual([
        expect.objectContaining({ documentId: DOC_A, version: 1, kind: "SENT_TO_EMPLOYEE", authorId: M1 }),
      ]);
      expect(fake.state.audit).toEqual([
        expect.objectContaining({
          action: "STATUS_SEND_TO_EMPLOYEE",
          before: { status, pendingManagerChanges: true },
          after: {
            status: "ZMIENIONY_PRZEZ_N1",
            comment: "Lowered two weights",
            historyId: result.historyId,
            revisionVersion: 1,
            pendingManagerChanges: false,
          },
        }),
      ]);
      // N4 (v2-14): one mail to the owner; its content is tested in mail/workflow-mail-v2.test.ts.
      expect(fake.state.outbox.map((row) => [row.kind, row.recipientEmployeeId])).toEqual([["wf07.changedByManager", A]]);
    },
  );

  it("the comment is optional", async () => {
    const fake = createFakeDb(v2Seed("DO_WALIDACJI", true));
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), sendToEmployee());
    expect(fake.state.history.at(-1)).toMatchObject({ comment: null });
  });

  it("[O2] goes back at any weight total: the 100% rule is the owner's, on the re-send", async () => {
    const initial = v2Seed("DO_WALIDACJI", true);
    initial.performanceGoals = initial.performanceGoals.map((g) => (g.id === 200 ? { ...g, weight: 90 } : g));
    const fake = createFakeDb(initial);
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), sendToEmployee());
    expect(docA(fake)?.status).toBe("ZMIENIONY_PRZEZ_N1");
  });

  it("without pending changes there is nothing to send: NO_PENDING_CHANGES, nothing written", async () => {
    for (const status of ["DO_WALIDACJI", "ZATWIERDZONY"] as const) {
      const fake = createFakeDb(v2Seed(status));
      await expectWorkflowError(transitionDocument(fake.as(viewer(M1)), viewer(M1), sendToEmployee()), "NO_PENDING_CHANGES", 409);
      expect(docA(fake)?.status).toBe(status);
      expect([fake.state.history, fake.state.revisions, fake.state.audit]).toEqual([[], [], []]);
    }
  });

  it("only from DO_WALIDACJI or ZATWIERDZONY", async () => {
    for (const status of ["SZKIC", "ZWROCONY", "ZMIENIONY_PRZEZ_N1"] as const) {
      const fake = createFakeDb(v2Seed(status, true));
      await expectWorkflowError(transitionDocument(fake.as(viewer(M1)), viewer(M1), sendToEmployee()), "ILLEGAL_TRANSITION", 409);
    }
  });

  it("only the validator: not the owner, N+2 or HR; someone who cannot see the document gets not found", async () => {
    const fake = createFakeDb(v2Seed("DO_WALIDACJI", true));
    for (const id of [A, N2, HR]) {
      expect(await rejection(transitionDocument(fake.as(viewer(id)), viewer(id), sendToEmployee()))).toBeInstanceOf(ForbiddenError);
    }
    expect(await rejection(transitionDocument(fake.as(viewer(B)), viewer(B), sendToEmployee()))).toBeInstanceOf(NotFoundError);
    expect(docA(fake)).toMatchObject({ status: "DO_WALIDACJI", pendingManagerChanges: true });
  });
});

describe("[v2-12, D2] a package N+1 changed always goes back to the owner", () => {
  it("APPROVE is refused while changes are pending, and nothing is written", async () => {
    const fake = createFakeDb(v2Seed("DO_WALIDACJI", true));
    await expectWorkflowError(
      transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" }),
      "PENDING_MANAGER_CHANGES",
      409,
    );
    expect(docA(fake)).toMatchObject({ status: "DO_WALIDACJI", pendingManagerChanges: true, validatorId: null });
    expect([fake.state.history, fake.state.revisions, fake.state.audit, fake.state.outbox]).toEqual([[], [], [], []]);
  });

  it("RETURN still works with pending changes: the owner gets them, with a RETURNED revision", async () => {
    const fake = createFakeDb(v2Seed("DO_WALIDACJI", true));
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "RETURN", comment: "See my changes" });
    expect(docA(fake)).toMatchObject({ status: "ZWROCONY", pendingManagerChanges: false });
    expect(fake.state.revisions).toEqual([expect.objectContaining({ kind: "RETURNED", authorId: M1 })]);
  });

  it("the owner re-sends from ZMIENIONY_PRZEZ_N1 only with every package condition met", async () => {
    const incomplete = v2Seed("ZMIENIONY_PRZEZ_N1");
    incomplete.performanceGoals = incomplete.performanceGoals.map((g) => (g.id === 200 ? { ...g, weight: 90 } : g));
    const refused = createFakeDb(incomplete);
    const error = await expectWorkflowError(
      transitionDocument(refused.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }),
      "CONDITIONS_NOT_MET",
      409,
    );
    expect(error.missing).toEqual([
      { condition: "WF-C4", key: "workflow.conditions.weightSum", params: { required: 100, current: 130 } },
    ]);

    const fake = createFakeDb(v2Seed("ZMIENIONY_PRZEZ_N1"));
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" });
    expect(docA(fake)?.status).toBe("DO_WALIDACJI");
    expect(fake.state.revisions).toEqual([expect.objectContaining({ kind: "SENT", authorId: A })]);
  });

  it("the buttons follow the mark: approve without it, send-to-employee with it; the owner never learns of it", async () => {
    const view = async (pending: boolean, id: number, status: DocumentStatusValue = "DO_WALIDACJI") => {
      const fake = createFakeDb(v2Seed(status, pending));
      return loadDocumentWorkflow(fake.as(viewer(id)), viewer(id), DOC_A, "OTWARTY");
    };
    expect(await view(false, M1)).toMatchObject({ actions: ["APPROVE", "RETURN"], hasPendingManagerChanges: false });
    expect(await view(true, M1)).toMatchObject({ actions: ["RETURN", "SEND_TO_EMPLOYEE"], hasPendingManagerChanges: true });
    expect(await view(true, M1, "ZATWIERDZONY")).toMatchObject({ actions: ["SEND_TO_EMPLOYEE"], hasPendingManagerChanges: true });
    // D5: the owner (and N+2, HR) see no trace of N+1's unsent draft in the workflow panel.
    for (const id of [A, N2, HR]) {
      expect(await view(true, id, "ZATWIERDZONY")).toMatchObject({ actions: [], hasPendingManagerChanges: false });
    }
  });
});

describe("[v2-12] N+1 edits mark the document as having pending changes", () => {
  it("an edit in DO_WALIDACJI sets the mark; an unchanged save does not", async () => {
    const unchanged = createFakeDb(v2Seed("DO_WALIDACJI"));
    await updatePerformanceGoalAsValidator(unchanged.as(viewer(M1)), viewer(M1), { goalId: 202, goal: { title: "Draft" } });
    expect(docA(unchanged)?.pendingManagerChanges).toBe(false);

    const fake = createFakeDb(v2Seed("DO_WALIDACJI"));
    await updatePerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), editDraft);
    expect(docA(fake)?.pendingManagerChanges).toBe(true);
    // v2-13 (D5 in validation): a document sent without a revision gets the rows N+1 started from
    // as its SENT baseline, credited to the owner (the seed has no status history).
    expect(fake.state.revisions.map(({ version, kind, authorId }) => ({ version, kind, authorId }))).toEqual([
      { version: 1, kind: "SENT", authorId: A },
    ]);
  });

  it("[D5] the first edit of an approved document keeps the approved version as the newest revision", async () => {
    const initial = v2Seed("ZATWIERDZONY");
    initial.history = [
      { id: 1, documentId: DOC_A, fromStatus: "DO_WALIDACJI", toStatus: "ZATWIERDZONY", authorId: M1, comment: null, createdAt: new Date(Date.UTC(2027, 0, 20)) },
    ];
    const fake = createFakeDb(initial);
    await updatePerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), editDraft);

    expect(docA(fake)).toMatchObject({ status: "ZATWIERDZONY", pendingManagerChanges: true });
    // Written before the goal changed, credited to whoever approved it.
    expect(fake.state.revisions).toEqual([expect.objectContaining({ version: 1, kind: "APPROVED", authorId: M1 })]);
    const baseline = fake.state.revisions[0]?.snapshot as { performanceGoals: { id: number; title?: string }[] };
    expect(baseline.performanceGoals.find((goal) => goal.id === 202)?.title).toBe("Draft");

    // The next edit in the same batch adds nothing.
    await updatePerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), { goalId: 202, goal: { title: "Again" } });
    expect(fake.state.revisions).toHaveLength(1);
  });

  it("[D5] an approval the rows no longer match (e.g. after an HR correction) gets a fresh baseline", async () => {
    const initial = v2Seed("ZATWIERDZONY");
    initial.revisions = [
      { id: 1, documentId: DOC_A, version: 1, kind: "APPROVED", authorId: M1, snapshot: { version: 1, performanceGoals: [] }, createdAt: new Date() },
    ];
    const fake = createFakeDb(initial);
    await updatePerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), editDraft);
    expect(fake.state.revisions.map(({ version, kind }) => [version, kind])).toEqual([
      [1, "APPROVED"],
      [2, "APPROVED"],
    ]);
    // The new baseline is the rows as the owner saw them, before N+1's edit.
    const baseline = fake.state.revisions[1]?.snapshot as { performanceGoals: { id: number; title?: string }[] };
    expect(baseline.performanceGoals.find((goal) => goal.id === 202)?.title).toBe("Draft");
  });

  it("N+1 adds a goal: 'Zmieniony przez N+1', pending, audited - and over 100% is allowed (O2)", async () => {
    const fake = createFakeDb(v2Seed("DO_WALIDACJI"));
    const created = await createPerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), {
      documentId: DOC_A,
      mode: "PLAN",
      goal: PLAN_GOAL,
    });
    expect(created).toMatchObject({ title: PLAN_GOAL.title, state: "W_PLANIE", weight: 30, changedByManager: true, draftReason: null });
    expect(docA(fake)?.pendingManagerChanges).toBe(true);
    expect(fake.state.audit).toEqual([
      expect.objectContaining({
        actorId: M1,
        entity: "performance_goal",
        entityId: String(created.id),
        action: "CREATE_BY_MANAGER",
        after: expect.objectContaining({ documentId: DOC_A, title: PLAN_GOAL.title, changedByManager: true }),
      }),
    ]);
  });

  it("N+1 adds a goal only in validation or once approved, and only as the validator", async () => {
    for (const status of ["SZKIC", "ZWROCONY", "ZMIENIONY_PRZEZ_N1"] as const) {
      const fake = createFakeDb(v2Seed(status));
      const refused = await rejection(
        createPerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, mode: "PLAN", goal: PLAN_GOAL }),
      );
      expect(refused).toMatchObject({ code: "NOT_EDITABLE", status: 409 });
    }
    const fake = createFakeDb(v2Seed("DO_WALIDACJI"));
    for (const id of [A, N2, HR]) {
      const refused = await rejection(
        createPerformanceGoalAsValidator(fake.as(viewer(id)), viewer(id), { documentId: DOC_A, mode: "PLAN", goal: PLAN_GOAL }),
      );
      expect(refused).toBeInstanceOf(ForbiddenError);
    }
    expect(fake.state.performanceGoals).toHaveLength(4);
    expect(docA(fake)?.pendingManagerChanges).toBe(false);
  });

  it("N+1 cancels a goal (never a hard delete): ANULOWANY, flagged, pending, audited", async () => {
    const fake = createFakeDb(v2Seed("ZATWIERDZONY"));
    const cancelled = await cancelPerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), { goalId: 201 });
    expect(cancelled).toMatchObject({ id: 201, state: "ANULOWANY", changedByManager: true });
    expect(fake.state.performanceGoals.find((g) => g.id === 201)).toMatchObject({ state: "ANULOWANY" });
    expect(docA(fake)?.pendingManagerChanges).toBe(true);
    expect(fake.state.audit.at(-1)).toMatchObject({
      action: "CANCEL_BY_MANAGER",
      before: expect.objectContaining({ state: "W_PLANIE", changedByManager: false }),
      after: expect.objectContaining({ state: "ANULOWANY", changedByManager: true }),
    });
    const again = await rejection(cancelPerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), { goalId: 201 }));
    expect(again).toMatchObject({ code: "GOAL_CANCELLED", status: 409 });
  });

  it("N+2, HR and the owner cannot cancel; a goal of another document is not found", async () => {
    const fake = createFakeDb(v2Seed("DO_WALIDACJI"));
    for (const id of [A, N2, HR]) {
      expect(await rejection(cancelPerformanceGoalAsValidator(fake.as(viewer(id)), viewer(id), { goalId: 201 }))).toBeInstanceOf(
        ForbiddenError,
      );
    }
    expect(await rejection(cancelPerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), { goalId: 999 }))).toBeInstanceOf(
      NotFoundError,
    );
    expect(fake.state.performanceGoals.find((g) => g.id === 201)?.state).toBe("W_PLANIE");
  });

  it("[O1] N+1's development goal edits apply at once: no pending mark, in any status", async () => {
    for (const status of ["SZKIC", "ZATWIERDZONY"] as const) {
      const initial = v2Seed(status);
      initial.developmentGoals = initial.developmentGoals.map((g) => (g.id === 300 ? { ...g, state: "SZKIC" } : g));
      const fake = createFakeDb(initial);
      const updated = await updateDevelopmentGoalAsValidator(fake.as(viewer(M1)), viewer(M1), {
        goalId: 300,
        goal: { competencyId: 400, actionTitle: "Lead the 5S workshop" },
      });
      expect(updated).toMatchObject({ actionTitle: "Lead the 5S workshop", changedByManager: true });
      expect(docA(fake)?.pendingManagerChanges).toBe(false);
      expect(fake.state.revisions).toEqual([]);
    }
  });
});

describe("[v2-12] a revision per transition, in the same transaction", () => {
  it("the whole road writes versions 1..n with the kind of each step", async () => {
    const fake = createFakeDb(v2Seed("SZKIC"));
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" });
    await updatePerformanceGoalAsValidator(fake.as(viewer(M1)), viewer(M1), editDraft);
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), sendToEmployee("Clarified the draft"));
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" });
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" });

    expect(fake.state.revisions.map(({ version, kind, authorId }) => ({ version, kind, authorId }))).toEqual([
      { version: 1, kind: "SENT", authorId: A },
      { version: 2, kind: "SENT_TO_EMPLOYEE", authorId: M1 },
      { version: 3, kind: "SENT", authorId: A },
      { version: 4, kind: "APPROVED", authorId: M1 },
    ]);
    const titleIn = (index: number) =>
      (fake.state.revisions[index]?.snapshot as { performanceGoals: { id: number; title?: string }[] }).performanceGoals.find(
        (goal) => goal.id === 202,
      )?.title;
    // Each snapshot is the package as it was at that step.
    expect([titleIn(0), titleIn(1), titleIn(3)]).toEqual(["Draft", "Clarified by N+1", "Clarified by N+1"]);
    expect(docA(fake)).toMatchObject({ status: "ZATWIERDZONY", pendingManagerChanges: false });
  });

  it("a refused transition writes no revision (it rolls back with the status)", async () => {
    const fake = createFakeDb(v2Seed("DO_WALIDACJI", true));
    await rejection(transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" }));
    expect(fake.state.revisions).toEqual([]);
  });
});

describe("[WF-08, D2] an HR revert and N+1's pending changes", () => {
  const REASON = "Goals need another look after the reorganisation";

  it("back to DO_WALIDACJI the changes stay pending, so N+1 still cannot approve them", async () => {
    const fake = createFakeDb(v2Seed("ZATWIERDZONY", true));
    await revertDocumentStatus(fake.as(viewer(HR)), viewer(HR), {
      documentId: DOC_A,
      from: "ZATWIERDZONY",
      to: "DO_WALIDACJI",
      reason: REASON,
    });
    expect(docA(fake)).toMatchObject({ status: "DO_WALIDACJI", pendingManagerChanges: true });
    await expectWorkflowError(
      transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" }),
      "PENDING_MANAGER_CHANGES",
      409,
    );
  });

  it("back to a status the owner edits the mark goes: the owner sees the rows as they are", async () => {
    for (const to of ["ZWROCONY", "SZKIC"] as const) {
      const fake = createFakeDb(v2Seed("ZATWIERDZONY", true));
      await revertDocumentStatus(fake.as(viewer(HR)), viewer(HR), { documentId: DOC_A, from: "ZATWIERDZONY", to, reason: REASON });
      expect(docA(fake)).toMatchObject({ status: to, pendingManagerChanges: false });
      expect(fake.state.revisions).toEqual([]);
    }
  });

  it("HR never reverts into ZMIENIONY_PRZEZ_N1, and from it only to SZKIC", async () => {
    const fake = createFakeDb(v2Seed("ZATWIERDZONY"));
    await expectWorkflowError(
      revertDocumentStatus(fake.as(viewer(HR)), viewer(HR), {
        documentId: DOC_A,
        from: "ZATWIERDZONY",
        to: "ZMIENIONY_PRZEZ_N1",
        reason: REASON,
      }),
      "ILLEGAL_TRANSITION",
      409,
    );
    const changed = createFakeDb(v2Seed("ZMIENIONY_PRZEZ_N1"));
    await revertDocumentStatus(changed.as(viewer(HR)), viewer(HR), {
      documentId: DOC_A,
      from: "ZMIENIONY_PRZEZ_N1",
      to: "SZKIC",
      reason: REASON,
    });
    expect(docA(changed)?.status).toBe("SZKIC");
  });
});

describe("[v2-12 point 7] a goal in any APPROVED revision is never hard-deleted", () => {
  /** A self-closed (WF-09 style, never sent) document HR reverted to SZKIC, with draft 202 once approved. */
  function revertedAfterApproval(): State {
    const initial = v2Seed("SZKIC");
    initial.revisions = [
      {
        id: 1,
        documentId: DOC_A,
        version: 1,
        kind: "APPROVED",
        authorId: A,
        snapshot: { version: 1, performanceGoals: [snapshotGoal(202, { state: "SZKIC" })] },
        createdAt: new Date(Date.UTC(2027, 0, 20)),
      },
    ];
    return initial;
  }

  it("deleting it cancels it instead, audited as a cancel", async () => {
    const fake = createFakeDb(revertedAfterApproval());
    const result = await deletePerformanceGoal(fake.as(viewer(A)), viewer(A), { goalId: 202 });
    expect(result).toMatchObject({ outcome: "CANCELLED", goal: { id: 202, state: "ANULOWANY", changedByManager: false } });
    expect(fake.state.performanceGoals.find((g) => g.id === 202)?.state).toBe("ANULOWANY");
    expect(fake.state.audit).toEqual([expect.objectContaining({ entityId: "202", action: "CANCEL" })]);
  });

  it("a goal never approved is deleted as before", async () => {
    const fake = createFakeDb(revertedAfterApproval());
    // Goal 200 was not in the approved snapshot; the document was never sent.
    await expect(deletePerformanceGoal(fake.as(viewer(A)), viewer(A), { goalId: 200 })).resolves.toEqual({ outcome: "DELETED" });
    expect(fake.state.performanceGoals.some((g) => g.id === 200)).toBe(false);
  });

  it("a malformed snapshot fails loudly instead of letting the delete through", async () => {
    const initial = revertedAfterApproval();
    initial.revisions[0] = { ...initial.revisions[0]!, snapshot: { version: 1, performanceGoals: [{ id: 202 }] } };
    const fake = createFakeDb(initial);
    await expect(deletePerformanceGoal(fake.as(viewer(A)), viewer(A), { goalId: 202 })).rejects.toThrow(/document_revision snapshot/);
    expect(fake.state.performanceGoals.some((g) => g.id === 202)).toBe(true);
  });
});
