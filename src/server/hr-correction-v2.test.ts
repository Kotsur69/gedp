import { describe, expect, it } from "vitest";
import {
  A,
  createFakeDb,
  DOC_A,
  HR,
  M1,
  seed,
  untouchable,
  viewer,
  type State,
} from "../../tests/setup/workflow-fake-db";
import type { DocumentStatusValue } from "@/domain/document-status";
import {
  HR_ACKNOWLEDGE_AUDIT_ACTION,
  HR_CANCEL_AUDIT_ACTION,
  HR_CORRECTION_AUDIT_ACTION,
  HR_CREATE_AUDIT_ACTION,
  HR_DELETE_AUDIT_ACTION,
  HR_UNACKNOWLEDGE_AUDIT_ACTION,
} from "@/domain/hr-correction";
import {
  cancelDevelopmentGoalAsHr,
  correctDevelopmentGoalAsHr,
  createDevelopmentGoalAsHr,
  deleteDevelopmentGoalAsHr,
} from "./development-goal-hr";
import { correctBhpCommitmentAsHr, setGroupGoalAcknowledgementAsHr } from "./group-goals";
import { HR_CORRECTION_MAIL_KIND } from "./mail/hr-correction-mail";
import {
  cancelPerformanceGoalAsHr,
  correctPerformanceGoalAsHr,
  createPerformanceGoalAsHr,
  deletePerformanceGoalAsHr,
} from "./performance-goal-hr";
import { ForbiddenError, type Viewer } from "./permissions";
import type { TransitionOptions } from "./workflow";

// v2-17: HR adds, corrects, cancels and deletes performance and development goals and sets or
// removes Group goal acknowledgements on any document, in any status and cycle, each save with a
// required reason: audit before / after + reason, an HR_CORRECTION revision for performance goals,
// one N7 mail per save to the owner and the current N+1, never a status change. Against the
// in-memory fake client (tests/setup/workflow-fake-db.ts); the revision read path is tested against
// Postgres in document-revisions.test.ts.

const REASON = "Agreed with the employee in the 1:1 on 4 March";
const OPTIONS: TransitionOptions = { mail: { env: { GEDP_APP_URL: "https://gedp.example.com" } }, schedule: () => undefined };
const STATUSES: readonly DocumentStatusValue[] = ["SZKIC", "DO_WALIDACJI", "ZWROCONY", "ZMIENIONY_PRZEZ_N1", "ZATWIERDZONY"];

const PERFORMANCE_GOAL = {
  title: "Cut scrap on line 3",
  description: "Lower the scrap rate of line 3.",
  measures: "Monthly scrap report",
  startDate: "2027-02-01",
  dueDate: "2027-11-30",
  progress: "DO_ROZPOCZECIA",
  targetTypeId: 1,
  target: "Below 2%",
  weight: 20,
};

const DEVELOPMENT_GOAL = {
  competencyId: 400,
  developmentAreaId: 410,
  actionTitle: "Shadow the quality lead",
  actionDescription: "Two days a month with the quality lead.",
  startDate: "2027-03-01",
  endDate: "2027-10-31",
  progress: "DO_ROZPOCZECIA",
};

type Db = Parameters<typeof createPerformanceGoalAsHr>[0];
type Writer = (db: Db, actor: Viewer, input: unknown, options?: TransitionOptions) => Promise<unknown>;

/** Every v2-17 writer with a valid input for DOC_A (goals 201 / 202 / 300, templates 100 / 102). */
const WRITERS: readonly [string, Writer, Record<string, unknown>][] = [
  ["createPerformanceGoalAsHr", createPerformanceGoalAsHr, { documentId: DOC_A, mode: "AUTO", goal: PERFORMANCE_GOAL }],
  ["correctPerformanceGoalAsHr", correctPerformanceGoalAsHr, { goalId: 202, goal: { title: "Fixed title" } }],
  ["cancelPerformanceGoalAsHr", cancelPerformanceGoalAsHr, { goalId: 201 }],
  ["deletePerformanceGoalAsHr", deletePerformanceGoalAsHr, { goalId: 201 }],
  ["createDevelopmentGoalAsHr", createDevelopmentGoalAsHr, { documentId: DOC_A, mode: "AUTO", goal: DEVELOPMENT_GOAL }],
  ["correctDevelopmentGoalAsHr", correctDevelopmentGoalAsHr, { goalId: 300, goal: DEVELOPMENT_GOAL }],
  ["cancelDevelopmentGoalAsHr", cancelDevelopmentGoalAsHr, { goalId: 300 }],
  ["deleteDevelopmentGoalAsHr", deleteDevelopmentGoalAsHr, { goalId: 300 }],
  ["setGroupGoalAcknowledgementAsHr", setGroupGoalAcknowledgementAsHr, { documentId: DOC_A, templateId: 100, acknowledged: false }],
  ["correctBhpCommitmentAsHr", correctBhpCommitmentAsHr, { documentId: DOC_A, templateId: 102, commitment: "Stop the line" }],
];

/** DOC_A in `status`, sent once unless it is a draft (delete vs cancel). */
function seeded(status: DocumentStatusValue = "ZATWIERDZONY", tweak: (state: State) => void = () => {}) {
  const initial = seed(status);
  if (status !== "SZKIC") {
    initial.history.push({
      id: 1,
      documentId: DOC_A,
      fromStatus: "SZKIC",
      toStatus: "DO_WALIDACJI",
      authorId: A,
      comment: null,
      createdAt: new Date(Date.UTC(2027, 0, 20)),
    });
  }
  tweak(initial);
  return createFakeDb(initial);
}

type Fake = ReturnType<typeof seeded>;
const hr = viewer(HR);

/** The document is never touched by a correction: same status, no new history row, no pending flag. */
function expectStatusUnchanged(fake: Fake, status: DocumentStatusValue) {
  expect(fake.state.documents.find((d) => d.id === DOC_A)).toMatchObject({ status, pendingManagerChanges: false });
  expect(fake.state.history.filter((h) => h.id !== 1)).toEqual([]);
}

/** One N7 mail per save to the owner A and their N+1 M1, with the reason, never to HR. */
function expectN7(fake: Fake, saves = 1) {
  const mails = fake.state.outbox.filter((row) => row.kind === HR_CORRECTION_MAIL_KIND);
  expect(mails).toHaveLength(2 * saves);
  expect(new Set(mails.map((row) => row.recipientEmployeeId))).toEqual(new Set([A, M1]));
  expect(new Set(mails.map((row) => row.dedupeKey)).size).toBe(mails.length);
  for (const mail of mails) expect(mail.bodyText).toContain(REASON);
}

describe("[v2-17] every HR writer", () => {
  it.each(WRITERS)("%s refuses a missing or blank reason before any database call", async (_name, write, input) => {
    for (const reason of [undefined, "", "   "]) {
      await expect(write(untouchable, hr, { ...input, reason }, OPTIONS)).rejects.toMatchObject({ code: "REASON_REQUIRED" });
    }
  });

  it.each(WRITERS)("%s refuses the owner, N+1 and a demoted HR admin, writing nothing", async (_name, write, input) => {
    for (const actor of [A, M1]) {
      const fake = seeded();
      const attempt = write(fake.as(viewer(actor)), viewer(actor), { ...input, reason: REASON }, OPTIONS);
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenError);
      expect(fake.state.audit).toEqual([]);
    }
    const demoted = seeded("ZATWIERDZONY", (state) => {
      state.people = state.people.map((p) => (p.id === HR ? { ...p, isHrAdmin: false } : p));
    });
    await expect(write(demoted.as(hr), hr, { ...input, reason: REASON }, OPTIONS)).rejects.toBeInstanceOf(ForbiddenError);
    expect(demoted.state.audit).toEqual([]);
    expect(demoted.state.outbox).toEqual([]);
    expect(demoted.state.revisions).toEqual([]);
  });
});

describe("[v2-17] an HR admin's own document", () => {
  it.each(WRITERS)("%s refuses it: their goals go through their N+1", async (_name, write, input) => {
    const fake = seeded("ZATWIERDZONY", (state) => {
      state.documents = state.documents.map((d) => (d.id === DOC_A ? { ...d, employeeId: HR } : d));
    });
    await expect(write(fake.as(hr), hr, { ...input, reason: REASON }, OPTIONS)).rejects.toBeInstanceOf(ForbiddenError);
    expect(fake.state.audit).toEqual([]);
    expect(fake.state.outbox).toEqual([]);
  });
});

describe("[v2-17] performance goals", () => {
  it.each(STATUSES)("HR adds a goal while the document is %s; status unchanged, audit, revision, N7", async (status) => {
    const fake = seeded(status);
    const input = { documentId: DOC_A, mode: "AUTO", goal: PERFORMANCE_GOAL, reason: `  ${REASON} ` };
    const created = await createPerformanceGoalAsHr(fake.as(hr), hr, input, OPTIONS);

    expect(created).toMatchObject({ state: "W_PLANIE", title: PERFORMANCE_GOAL.title, weight: 20, changedByManager: false });
    expectStatusUnchanged(fake, status);
    expect(fake.state.audit).toEqual([
      expect.objectContaining({
        actorId: HR,
        entity: "performance_goal",
        action: HR_CREATE_AUDIT_ACTION,
        after: expect.objectContaining({ documentId: DOC_A, title: PERFORMANCE_GOAL.title, reason: REASON }),
      }),
    ]);
    expect(fake.state.revisions).toEqual([
      expect.objectContaining({
        documentId: DOC_A,
        kind: "HR_CORRECTION",
        authorId: HR,
        snapshot: expect.objectContaining({
          correction: expect.objectContaining({ goalId: created.id, before: null, after: expect.objectContaining({ weight: 20 }) }),
        }),
      }),
    ]);
    expectN7(fake);
  });

  it("does not check the 100% weight total, but keeps the field rules", async () => {
    const fake = seeded();
    const plan = (goal: Record<string, unknown>) => ({ documentId: DOC_A, mode: "PLAN", goal, reason: REASON });
    // 60 + 40 already in the plan: 120% after this save is shown as a warning, never refused.
    await createPerformanceGoalAsHr(fake.as(hr), hr, plan(PERFORMANCE_GOAL), OPTIONS);
    const inPlan = fake.state.performanceGoals.filter((g) => g.documentId === DOC_A && g.state === "W_PLANIE");
    expect(inPlan.reduce((sum, g) => sum + (g.weight ?? 0), 0)).toBe(120);

    await expect(createPerformanceGoalAsHr(fake.as(hr), hr, plan({ ...PERFORMANCE_GOAL, weight: 0 }), OPTIONS)).rejects.toMatchObject({
      status: 400,
    });
    const backwards = { goalId: 200, goal: { ...PERFORMANCE_GOAL, dueDate: "2027-01-01" }, reason: REASON };
    await expect(correctPerformanceGoalAsHr(fake.as(hr), hr, backwards, OPTIONS)).rejects.toMatchObject({ status: 400 });
    expect(fake.state.audit).toHaveLength(1);
  });

  it("corrects dates with a revision carrying before / after; an unchanged save writes nothing", async () => {
    const fake = seeded();
    const goal = { title: "Fixed title", startDate: "2027-04-01", dueDate: "2027-09-30" };
    const input = { goalId: 202, goal, reason: REASON };
    await correctPerformanceGoalAsHr(fake.as(hr), hr, input, OPTIONS);
    await correctPerformanceGoalAsHr(fake.as(hr), hr, input, OPTIONS);

    expect(fake.state.audit).toEqual([expect.objectContaining({ action: HR_CORRECTION_AUDIT_ACTION })]);
    expect(fake.state.revisions).toEqual([
      expect.objectContaining({
        kind: "HR_CORRECTION",
        snapshot: expect.objectContaining({
          correction: expect.objectContaining({
            goalId: 202,
            before: expect.objectContaining({ startDate: null }),
            after: expect.objectContaining({ title: "Fixed title", startDate: "2027-04-01", dueDate: "2027-09-30" }),
          }),
        }),
      }),
    ]);
    expectN7(fake);
  });

  it("cancels a goal of an approved document; a second cancel is refused", async () => {
    const fake = seeded();
    const cancelled = await cancelPerformanceGoalAsHr(fake.as(hr), hr, { goalId: 201, reason: REASON }, OPTIONS);
    expect(cancelled).toMatchObject({ id: 201, state: "ANULOWANY" });
    expect(fake.state.audit).toEqual([
      expect.objectContaining({
        action: HR_CANCEL_AUDIT_ACTION,
        before: expect.objectContaining({ state: "W_PLANIE" }),
        after: expect.objectContaining({ state: "ANULOWANY", reason: REASON }),
      }),
    ]);
    const [revision] = fake.state.revisions;
    expect(revision?.snapshot).toMatchObject({
      correction: { goalId: 201, before: { state: "W_PLANIE" }, after: { state: "ANULOWANY" } },
    });
    expectN7(fake);
    await expect(cancelPerformanceGoalAsHr(fake.as(hr), hr, { goalId: 201, reason: REASON }, OPTIONS)).rejects.toMatchObject({
      code: "GOAL_CANCELLED",
    });
  });

  it("deletes a goal of a never-sent document, and cancels one of a sent document instead", async () => {
    const draft = seeded("SZKIC");
    const deleted = await deletePerformanceGoalAsHr(draft.as(hr), hr, { goalId: 202, reason: REASON }, OPTIONS);
    expect(deleted).toEqual({ outcome: "DELETED" });
    expect(draft.state.performanceGoals.some((g) => g.id === 202)).toBe(false);
    expect(draft.state.audit).toEqual([
      expect.objectContaining({ action: HR_DELETE_AUDIT_ACTION, after: { documentId: DOC_A, reason: REASON } }),
    ]);
    expect(draft.state.revisions[0]?.snapshot).toMatchObject({ correction: { goalId: 202, after: null } });
    expectN7(draft);

    const sent = seeded("DO_WALIDACJI");
    const outcome = await deletePerformanceGoalAsHr(sent.as(hr), hr, { goalId: 202, reason: REASON }, OPTIONS);
    expect(outcome).toMatchObject({ outcome: "CANCELLED", goal: { id: 202, state: "ANULOWANY" } });
    expect(sent.state.audit).toEqual([expect.objectContaining({ action: HR_CANCEL_AUDIT_ACTION })]);
  });
});

describe("[v2-17] development goals", () => {
  it.each(STATUSES)("HR adds a goal while the document is %s (closed cycle); audit and N7, no revision", async (status) => {
    const fake = seeded(status, (state) => {
      state.cycle.status = "ZAMKNIETY";
    });
    const input = { documentId: DOC_A, mode: "AUTO", goal: DEVELOPMENT_GOAL, reason: REASON };
    const created = await createDevelopmentGoalAsHr(fake.as(hr), hr, input, OPTIONS);

    expect(created).toMatchObject({ state: "W_PLANIE", actionTitle: DEVELOPMENT_GOAL.actionTitle, changedByManager: false });
    expectStatusUnchanged(fake, status);
    expect(fake.state.audit).toEqual([
      expect.objectContaining({
        entity: "development_goal",
        action: HR_CREATE_AUDIT_ACTION,
        after: expect.objectContaining({ actionTitle: DEVELOPMENT_GOAL.actionTitle, reason: REASON }),
      }),
    ]);
    expect(fake.state.revisions).toEqual([]);
    expectN7(fake);
  });

  it("keeps the catalogue rules: an inactive competency is refused", async () => {
    const fake = seeded("ZATWIERDZONY", (state) => {
      state.competencies = state.competencies.map((c) => ({ ...c, isActive: false }));
    });
    const input = { documentId: DOC_A, mode: "PLAN", goal: DEVELOPMENT_GOAL, reason: REASON };
    await expect(createDevelopmentGoalAsHr(fake.as(hr), hr, input, OPTIONS)).rejects.toMatchObject({ status: 400 });
    expect(fake.state.audit).toEqual([]);
    expect(fake.state.outbox).toEqual([]);
  });

  it("corrects, cancels and deletes like Part 2, one mail per save", async () => {
    const fake = seeded();
    await correctDevelopmentGoalAsHr(fake.as(hr), hr, { goalId: 300, goal: DEVELOPMENT_GOAL, reason: REASON }, OPTIONS);
    expect(fake.state.audit).toEqual([expect.objectContaining({ action: HR_CORRECTION_AUDIT_ACTION })]);
    expectN7(fake);

    const cancelled = await cancelDevelopmentGoalAsHr(fake.as(hr), hr, { goalId: 300, reason: REASON }, OPTIONS);
    expect(cancelled).toMatchObject({ state: "ANULOWANY" });
    expect(fake.state.audit.at(-1)).toMatchObject({ action: HR_CANCEL_AUDIT_ACTION, after: expect.objectContaining({ reason: REASON }) });
    expectN7(fake, 2);

    const draft = seeded("SZKIC");
    const deleted = await deleteDevelopmentGoalAsHr(draft.as(hr), hr, { goalId: 300, reason: REASON }, OPTIONS);
    expect(deleted).toEqual({ outcome: "DELETED" });
    expect(draft.state.developmentGoals.some((g) => g.id === 300)).toBe(false);
    expect(draft.state.audit).toEqual([expect.objectContaining({ action: HR_DELETE_AUDIT_ACTION })]);

    const sent = seeded("ZATWIERDZONY");
    const outcome = await deleteDevelopmentGoalAsHr(sent.as(hr), hr, { goalId: 300, reason: REASON }, OPTIONS);
    expect(outcome).toMatchObject({ outcome: "CANCELLED" });
  });
});

describe("[v2-17] Group goal acknowledgements", () => {
  const ackOf = (fake: Fake, templateId: number) =>
    fake.state.acks.find((a) => a.documentId === DOC_A && a.templateId === templateId);
  const ackInput = (templateId: number, acknowledged: unknown) => ({ documentId: DOC_A, templateId, acknowledged, reason: REASON });

  it.each(STATUSES)("HR removes and sets Leadership while the document is %s", async (status) => {
    const fake = seeded(status);
    const removed = await setGroupGoalAcknowledgementAsHr(fake.as(hr), hr, ackInput(100, false), OPTIONS);
    expect(removed).toEqual({ templateId: 100, acknowledgedAt: null });
    expect(ackOf(fake, 100)).toBeUndefined();

    const set = await setGroupGoalAcknowledgementAsHr(fake.as(hr), hr, ackInput(100, true), OPTIONS);
    expect(set.acknowledgedAt).toBeInstanceOf(Date);
    expect(ackOf(fake, 100)).toBeDefined();
    expect(fake.state.audit).toEqual([
      expect.objectContaining({
        entity: "group_goal_ack",
        action: HR_UNACKNOWLEDGE_AUDIT_ACTION,
        // Audit rows are stored as JSON: the date is an ISO string.
        before: expect.objectContaining({ type: "PRZYWODZTWO", acknowledgedAt: expect.any(String) }),
        after: expect.objectContaining({ acknowledgedAt: null, reason: REASON }),
      }),
      expect.objectContaining({
        action: HR_ACKNOWLEDGE_AUDIT_ACTION,
        before: expect.objectContaining({ acknowledgedAt: null }),
        after: expect.objectContaining({ reason: REASON }),
      }),
    ]);
    expectStatusUnchanged(fake, status);
    expectN7(fake, 2);
  });

  it("writes nothing when the goal is already in the requested state, and refuses the BHP goal", async () => {
    const fake = seeded();
    await setGroupGoalAcknowledgementAsHr(fake.as(hr), hr, ackInput(101, true), OPTIONS);
    expect(fake.state.audit).toEqual([]);
    expect(fake.state.outbox).toEqual([]);
    await expect(setGroupGoalAcknowledgementAsHr(fake.as(hr), hr, ackInput(102, false), OPTIONS)).rejects.toMatchObject({
      code: "WRONG_GOAL_TYPE",
    });
    await expect(setGroupGoalAcknowledgementAsHr(fake.as(hr), hr, ackInput(100, "no"), OPTIONS)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("the BHP commitment correction mails too", async () => {
    const fake = seeded();
    const input = { documentId: DOC_A, templateId: 102, commitment: "Stop the line", reason: REASON };
    await correctBhpCommitmentAsHr(fake.as(hr), hr, input, OPTIONS);
    expectN7(fake);
  });
});

describe("[v2-17] the N7 mail", () => {
  it("names the part and the reason, links each side to its own page, never carries goal content", async () => {
    const fake = seeded();
    const input = { goalId: 202, goal: { title: "Secret plan title" }, reason: REASON };
    await correctPerformanceGoalAsHr(fake.as(hr), hr, input, OPTIONS);
    const [owner, manager] = [A, M1].map((id) => fake.state.outbox.find((row) => row.recipientEmployeeId === id));
    expect(owner?.subject).toContain("HR");
    expect(owner?.bodyText).toContain("https://gedp.example.com/goal-centre\n");
    expect(manager?.bodyText).toContain(`https://gedp.example.com/goal-centre/team/${DOC_A}`);
    for (const mail of [owner, manager]) {
      expect(mail?.bodyText).toContain("Cele wydajnościowe");
      expect(mail?.bodyText).not.toContain("Secret plan title");
    }
  });

  it("never mails HR (here the owner's N+1) or an inactive owner", async () => {
    const fake = seeded("ZATWIERDZONY", (state) => {
      state.people = state.people.map((p) => (p.id === A ? { ...p, managerId: HR, isActive: false } : p));
    });
    await correctPerformanceGoalAsHr(fake.as(hr), hr, { goalId: 202, goal: { title: "x" }, reason: REASON }, OPTIONS);
    expect(fake.state.audit).toHaveLength(1);
    expect(fake.state.outbox).toEqual([]);
  });
});
