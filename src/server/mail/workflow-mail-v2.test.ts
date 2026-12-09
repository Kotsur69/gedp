import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  A,
  B,
  createFakeDb,
  DOC_A,
  DOC_B,
  HR,
  M1,
  OV,
  rejection,
  seed,
  viewer,
  type FakeDb,
  type OutboxRow,
  type State,
} from "../../../tests/setup/workflow-fake-db";
import {
  cancelPerformanceGoalAsValidator,
  createPerformanceGoalAsValidator,
  updatePerformanceGoalAsValidator,
} from "../performance-goals";
import { revertDocumentStatus, transitionDocument, type ScheduleTask, type TransitionOptions } from "../workflow";
import { composeWorkflowMail, type WorkflowMailContent } from "./workflow-mail";

// Plan v2 notifications (card v2-14) against the in-memory workflow fake: N1 re-send after N+1's
// changes, N4 SEND_TO_EMPLOYEE with counts only, N3 RETURN carrying N+1's changes, N6 HR status
// revert. Same outbox path as WF-07 (workflow-mail.test.ts): queued in the status transaction,
// flushed after the commit. Sending and retry: tests/unit/notification-outbox.test.ts.

const APP = { GEDP_APP_URL: "https://gedp.example.com" };
const GOAL_TITLE = "Cut scrap rate on line 4 by 12%";
const NEW_GOAL_TITLE = "Halve unplanned downtime";
const N1_COMMENT = "Lowered the weight of goal one";
const REVERT_REASON = "Approved by mistake, see ticket 42";

/** A goal in the plan as the PLAN schema accepts it (the fake offers only the "Tekst" type, id 1). */
const PLAN_GOAL = {
  title: NEW_GOAL_TITLE,
  description: "Below 5 hours a month.",
  measures: "Monthly downtime report",
  startDate: "2027-02-01",
  dueDate: "2027-11-30",
  progress: "DO_ROZPOCZECIA",
  targetTypeId: 1,
  target: "Below 5 h",
  weight: 30,
};

let warnLog: MockInstance;
let scheduled: (() => Promise<unknown>)[];

beforeEach(() => {
  scheduled = [];
  warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

type Status = State["documents"][number]["status"];

/**
 * Both documents in `status`, A's optionally with N+1's changes pending. Every goal is a complete row
 * (as in the database) with recognisable content, so its package snapshot parses and any leak shows.
 */
function completeSeed(status: Status = "SZKIC", pending = false): State {
  const state = seed(status, status);
  return {
    ...state,
    documents: state.documents.map((doc) => (doc.id === DOC_A ? { ...doc, pendingManagerChanges: pending } : doc)),
    performanceGoals: state.performanceGoals.map((goal) => ({
      description: null,
      measures: null,
      startDate: null,
      dueDate: null,
      targetTypeId: 1,
      targetValue: null,
      changedByManager: false,
      ...goal,
      title: GOAL_TITLE,
    })),
  };
}

const collect: ScheduleTask = (task) => {
  scheduled.push(task);
};
const options = (): TransitionOptions => ({ mail: { env: APP }, schedule: collect });
const last = (fake: FakeDb): OutboxRow | undefined => fake.state.outbox.at(-1);
const mailText = (row: OutboxRow | undefined) => `${row?.subject}\n${row?.bodyText}`;

/** A sends; N+1 then changes goal 200, cancels 201 and adds one goal - one change of each kind. */
async function sentAndChangedByValidator(): Promise<FakeDb> {
  const fake = createFakeDb(completeSeed());
  await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, options());
  const asM1 = () => fake.as(viewer(M1));
  await updatePerformanceGoalAsValidator(asM1(), viewer(M1), { goalId: 200, goal: { ...PLAN_GOAL, weight: 60 } });
  await cancelPerformanceGoalAsValidator(asM1(), viewer(M1), { goalId: 201 });
  await createPerformanceGoalAsValidator(asM1(), viewer(M1), { documentId: DOC_A, mode: "PLAN", goal: PLAN_GOAL });
  return fake;
}

describe("[v2-14 N1] re-send after N+1's changes", () => {
  it("SEND from ZMIENIONY_PRZEZ_N1 -> every validator, with the re-sent wording and the review link", async () => {
    const fake = createFakeDb(completeSeed("ZMIENIONY_PRZEZ_N1"));
    await transitionDocument(fake.as(viewer(B)), viewer(B), { documentId: DOC_B, action: "SEND" }, options());

    expect(fake.state.outbox.map((row) => [row.kind, row.recipientEmployeeId])).toEqual([
      ["wf07.resubmitted", OV],
      ["wf07.resubmitted", M1],
    ]);
    const row = last(fake);
    expect(row?.subject).toBe(
      "GEDP 2027: cele ponownie do walidacji – Test P3 | GEDP 2027: goals re-sent for validation – Test P3",
    );
    expect(row?.bodyText).toContain("po zmianach odesłanych przez walidatora");
    expect(row?.bodyText).toContain("after the changes their validator sent back");
    expect(row?.bodyText).toContain(`https://gedp.example.com/goal-centre/team/${DOC_B}`);
    expect(scheduled).toHaveLength(1);
  });

  it("a first SEND keeps the plain 'to validate' wording", async () => {
    const fake = createFakeDb(completeSeed("ZWROCONY"));
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, options());
    expect(fake.state.outbox.map((row) => row.kind)).toEqual(["wf07.toValidate"]);
  });
});

describe("[v2-14 N4] N+1 sends changes to the employee", () => {
  it("one mail to the owner, after any number of goal edits, with counts and the comment - no goal text", async () => {
    const fake = await sentAndChangedByValidator();
    // The edits themselves send nothing: only the SEND's mail is queued so far.
    expect(fake.state.outbox.map((row) => row.kind)).toEqual(["wf07.toValidate"]);

    await transitionDocument(
      fake.as(viewer(M1)),
      viewer(M1),
      { documentId: DOC_A, action: "SEND_TO_EMPLOYEE", comment: N1_COMMENT },
      options(),
    );

    expect(fake.state.outbox).toHaveLength(2);
    const row = last(fake);
    expect(row).toMatchObject({
      kind: "wf07.changedByManager",
      recipientEmployeeId: A,
      toAddress: `p${A}@example.com`,
      dedupeKey: `wf07:${fake.state.history.at(-1)?.id}:${A}`,
    });
    expect(row?.subject).toBe("GEDP 2027: walidator zmienił Twoje cele | GEDP 2027: your validator has changed your goals");
    expect(row?.bodyText).toContain("Zmiany w celach wydajnościowych: 1 cel zmieniony, 1 nowy, 1 anulowany.");
    expect(row?.bodyText).toContain("Changes to your performance goals: 1 goal changed, 1 new, 1 cancelled.");
    expect(row?.bodyText).toContain(`Komentarz walidatora:\n${N1_COMMENT}`);
    expect(row?.bodyText).toContain(`Comment from your validator:\n${N1_COMMENT}`);
    expect(row?.bodyText).toContain("Status: Zmieniony przez N+1");
    expect(row?.bodyText).toContain("https://gedp.example.com/goal-centre");
    expect(row?.bodyText).not.toContain("/goal-centre/team/");
    for (const leak of [GOAL_TITLE, NEW_GOAL_TITLE, PLAN_GOAL.description, PLAN_GOAL.target]) {
      expect(mailText(row)).not.toContain(leak);
    }
  });

  it("without a comment there is no comment block", async () => {
    const fake = await sentAndChangedByValidator();
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "SEND_TO_EMPLOYEE" }, options());
    expect(last(fake)?.bodyText).not.toContain("Komentarz walidatora");
    expect(last(fake)?.bodyText).not.toContain("Comment from your validator");
  });

  it("no owner's version to count against (sent before revisions existed): the mail goes, without counts", async () => {
    const fake = createFakeDb(completeSeed("DO_WALIDACJI", true));
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "SEND_TO_EMPLOYEE" }, options());
    expect(last(fake)).toMatchObject({ kind: "wf07.changedByManager", recipientEmployeeId: A });
    expect(last(fake)?.bodyText).not.toContain("Zmiany w celach");
    expect(warnLog).toHaveBeenCalledWith(expect.stringContaining(`document ${DOC_A}`));
  });

  it("an inactive owner gets nothing; the status still changes", async () => {
    const state = completeSeed("DO_WALIDACJI", true);
    const fake = createFakeDb({ ...state, people: state.people.map((p) => (p.id === A ? { ...p, isActive: false } : p)) });
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "SEND_TO_EMPLOYEE" }, options());
    expect(fake.state.outbox).toEqual([]);
    expect(scheduled).toEqual([]);
    expect(fake.state.documents[0]?.status).toBe("ZMIENIONY_PRZEZ_N1");
  });

  it("a refused SEND_TO_EMPLOYEE (nothing pending) queues and schedules nothing", async () => {
    const fake = createFakeDb(completeSeed("DO_WALIDACJI"));
    await rejection(
      transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "SEND_TO_EMPLOYEE" }, options()),
    );
    expect(fake.state.outbox).toEqual([]);
    expect(scheduled).toEqual([]);
  });
});

describe("[v2-14 N3] a RETURN that carries N+1's changes counts them too", () => {
  it("RETURN with pending changes -> the owner's mail has the comment and the counts", async () => {
    const fake = await sentAndChangedByValidator();
    await transitionDocument(
      fake.as(viewer(M1)),
      viewer(M1),
      { documentId: DOC_A, action: "RETURN", comment: "See my changes" },
      options(),
    );
    const row = last(fake);
    expect(row).toMatchObject({ kind: "wf07.returned", recipientEmployeeId: A });
    expect(row?.bodyText).toContain("1 cel zmieniony, 1 nowy, 1 anulowany");
    expect(row?.bodyText).toContain("Komentarz walidatora:\nSee my changes");
  });

  it("RETURN without pending changes has no counts line", async () => {
    const fake = createFakeDb(completeSeed("DO_WALIDACJI"));
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "RETURN", comment: "Fix it" }, options());
    expect(last(fake)?.bodyText).not.toContain("Zmiany w celach");
  });
});

describe("[v2-14 N6] HR status revert", () => {
  const revert = (documentId: number, from: Status, to: Status, reason: string = REVERT_REASON) => ({
    documentId,
    from,
    to,
    reason,
  });

  it("-> the owner and every validator, each with their own link, the reason and both statuses", async () => {
    const fake = createFakeDb(completeSeed("ZATWIERDZONY"));
    await revertDocumentStatus(fake.as(viewer(HR)), viewer(HR), revert(DOC_B, "ZATWIERDZONY", "DO_WALIDACJI"), options());

    expect(fake.state.outbox.map((row) => [row.kind, row.recipientEmployeeId])).toEqual([
      ["wf07.revertedOwner", B],
      ["wf07.revertedValidator", OV],
      ["wf07.revertedValidator", M1],
    ]);
    const historyId = fake.state.history.at(-1)?.id;
    expect(fake.state.outbox.map((row) => row.dedupeKey)).toEqual([B, OV, M1].map((id) => `wf07:${historyId}:${id}`));
    const [owner, validator] = fake.state.outbox;
    expect(owner?.subject).toBe(
      "GEDP 2027: HR cofnął status Twoich celów | GEDP 2027: HR has reverted the status of your goals",
    );
    expect(owner?.bodyText).not.toContain("/goal-centre/team/");
    expect(validator?.subject).toContain("Test P3");
    expect(validator?.bodyText).toContain(`https://gedp.example.com/goal-centre/team/${DOC_B}`);
    for (const row of fake.state.outbox) {
      expect(row.bodyText).toContain(`Powód podany przez HR:\n${REVERT_REASON}`);
      expect(row.bodyText).toContain(`Reason given by HR:\n${REVERT_REASON}`);
      expect(row.bodyText).toContain("Poprzedni status: Zatwierdzony.");
      expect(row.bodyText).toContain("Status: Do walidacji");
      expect(mailText(row)).not.toContain(GOAL_TITLE);
    }
    expect(scheduled).toHaveLength(1);
  });

  it("the HR person who reverted is never mailed, even as the owner's N+1", async () => {
    const state = completeSeed("ZATWIERDZONY");
    const people = state.people.map((p) => (p.id === A ? { ...p, managerId: HR } : p));
    const fake = createFakeDb({ ...state, people });
    await revertDocumentStatus(fake.as(viewer(HR)), viewer(HR), revert(DOC_A, "ZATWIERDZONY", "ZWROCONY"), options());
    expect(fake.state.outbox.map((row) => [row.kind, row.recipientEmployeeId])).toEqual([["wf07.revertedOwner", A]]);
  });

  it("a refused revert (the status moved on) queues and schedules nothing", async () => {
    const fake = createFakeDb(completeSeed("ZATWIERDZONY"));
    await rejection(
      revertDocumentStatus(fake.as(viewer(HR)), viewer(HR), revert(DOC_A, "DO_WALIDACJI", "ZWROCONY"), options()),
    );
    expect(fake.state.outbox).toEqual([]);
    expect(scheduled).toEqual([]);
  });

  it("a mail the outbox refuses rolls the revert back", async () => {
    const fake = createFakeDb(completeSeed("ZATWIERDZONY"));
    const db = fake.as(viewer(HR));
    const refusing = {
      ...db,
      $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        db.$transaction((tx) =>
          fn({
            ...tx,
            notificationOutbox: {
              createManyAndReturn: async () => {
                throw Object.assign(new Error("insert failed"), { code: "P2010" });
              },
            },
          }),
        ),
    } as typeof db;
    await rejection(revertDocumentStatus(refusing, viewer(HR), revert(DOC_A, "ZATWIERDZONY", "ZWROCONY"), options()));
    expect(fake.state.documents[0]?.status).toBe("ZATWIERDZONY");
    expect([fake.state.history, fake.state.audit, fake.state.outbox]).toEqual([[], [], []]);
    expect(scheduled).toEqual([]);
  });
});

describe("[v2-14] counts in both languages", () => {
  const content = (changes: WorkflowMailContent["changes"]): WorkflowMailContent => ({
    kind: "changedByManager",
    employeeName: "Anna Nowak",
    cycleYear: 2027,
    fromStatus: "ZATWIERDZONY",
    status: "ZMIENIONY_PRZEZ_N1",
    comment: null,
    changes,
    link: "https://gedp.example.com/goal-centre",
  });

  it("Polish plural forms and the English list, zero counts left out", () => {
    const { text } = composeWorkflowMail(content({ changed: 2, added: 5, cancelled: 0, removed: 1 }));
    expect(text).toContain("Zmiany w celach wydajnościowych: 2 cele zmienione, 5 nowych, 1 usunięty.");
    expect(text).toContain("Changes to your performance goals: 2 goals changed, 5 new, 1 removed.");
  });

  it("nothing differs from the owner's version: a line that says so instead of empty counts", () => {
    const { text } = composeWorkflowMail(content({ changed: 0, added: 0, cancelled: 0, removed: 0 }));
    expect(text).toContain("Treść celów wydajnościowych nie różni się od Twojej ostatniej wersji.");
    expect(text).toContain("Your performance goals do not differ from your last version.");
    expect(text).not.toContain("Zmiany w celach");
  });
});
