import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  A,
  B,
  createFakeDb,
  DOC_A,
  DOC_B,
  M1,
  OV,
  rejection,
  seed,
  viewer,
  type OutboxRow,
  type State,
} from "../../../tests/setup/workflow-fake-db";
import { transitionDocument, type ScheduleTask, type TransitionOptions } from "../workflow";
import { createDevMailer, MailConfigError } from "./mailer";
import { composeWorkflowMail, enqueueWorkflowMail, type WorkflowMailWriter } from "./workflow-mail";

// WF-07 against the in-memory workflow fake: who gets which mail, that the mail is queued in the
// status transaction (v2-10 outbox) and rolls back with it, that its send is scheduled only after
// the commit, and that it carries no goal content. The plan v2 events (re-send, N4 counts, N6 HR
// revert; card v2-14) are in workflow-mail-v2.test.ts. Claiming and sending the queued rows run
// real SQL and are tested against Postgres in tests/unit/notification-outbox.test.ts.

const APP = { GEDP_APP_URL: "https://gedp.example.com" };
const GOAL_TITLE = "Cut scrap rate on line 4 by 12%";
const BHP_COMMITMENT = "Report every near miss";
const RETURN_COMMENT = "Weights must add up to 100%";

let warnLog: MockInstance;
let errorLog: MockInstance;
let scheduled: (() => Promise<unknown>)[];

beforeEach(() => {
  scheduled = [];
  warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

type Status = State["documents"][number]["status"];

/** Seed whose goals carry recognisable content, to prove it never reaches a mail. */
function seedWithContent(statusA: Status = "SZKIC", statusB: Status = statusA): State {
  const state = seed(statusA, statusB);
  return {
    ...state,
    performanceGoals: state.performanceGoals.map((goal) => ({ ...goal, title: GOAL_TITLE })),
  };
}

const collect: ScheduleTask = (task) => {
  scheduled.push(task);
};
const options = (): TransitionOptions => ({ mail: { env: APP }, schedule: collect });
const addresses = (rows: readonly OutboxRow[]) => rows.map((row) => row.toAddress);

describe("[WF-07] each transition queues a mail for the right person", () => {
  it("SEND -> the N+1 gets a link to the review page", async () => {
    const fake = createFakeDb(seedWithContent());
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, options());

    const [row, ...rest] = fake.state.outbox;
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      kind: "wf07.toValidate",
      recipientEmployeeId: M1,
      toAddress: `p${M1}@example.com`,
      status: "PENDING",
      dedupeKey: `wf07:${fake.state.history[0]?.id}:${M1}`,
    });
    expect(row?.subject).toContain("Test P2");
    expect(row?.subject).toContain("GEDP 2027");
    expect(row?.bodyText).toContain(`https://gedp.example.com/goal-centre/team/${DOC_A}`);
  });

  it("SEND -> both the HR-designated validator and the N+1, since both may validate (WF-09)", async () => {
    const fake = createFakeDb(seedWithContent());
    await transitionDocument(fake.as(viewer(B)), viewer(B), { documentId: DOC_B, action: "SEND" }, options());
    expect(addresses(fake.state.outbox)).toEqual([`p${OV}@example.com`, `p${M1}@example.com`]);
    expect(fake.state.outbox.map((row) => row.recipientEmployeeId)).toEqual([OV, M1]);
  });

  it("SEND -> only active validators", async () => {
    const state = seedWithContent();
    const fake = createFakeDb({ ...state, people: state.people.map((p) => (p.id === OV ? { ...p, isActive: false } : p)) });
    await transitionDocument(fake.as(viewer(B)), viewer(B), { documentId: DOC_B, action: "SEND" }, options());
    expect(addresses(fake.state.outbox)).toEqual([`p${M1}@example.com`]);
  });

  it("SEND -> never to the owner, even when misconfigured as their own override", async () => {
    const state = seedWithContent();
    const people = state.people.map((p) => (p.id === A ? { ...p, validatorOverrideId: A } : p));
    const fake = createFakeDb({ ...state, people });
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, options());
    expect(addresses(fake.state.outbox)).toEqual([`p${M1}@example.com`]);
  });

  it("one row per distinct address when the N+1 is also the override", async () => {
    const state = seedWithContent();
    const people = state.people.map((p) => (p.id === B ? { ...p, validatorOverrideId: M1 } : p));
    const fake = createFakeDb({ ...state, people });
    await transitionDocument(fake.as(viewer(B)), viewer(B), { documentId: DOC_B, action: "SEND" }, options());
    expect(addresses(fake.state.outbox)).toEqual([`p${M1}@example.com`]);
  });

  it("SEND with no active validator: nothing queued or scheduled, the skip is logged with the document id", async () => {
    const state = seedWithContent();
    const fake = createFakeDb({ ...state, people: state.people.map((p) => (p.id === M1 ? { ...p, isActive: false } : p)) });
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, options());
    expect(fake.state.outbox).toEqual([]);
    expect(scheduled).toEqual([]);
    expect(fake.state.documents[0]?.status).toBe("DO_WALIDACJI");
    expect(warnLog).toHaveBeenCalledWith(expect.stringContaining(`document ${DOC_A}`));
  });

  it("APPROVE -> the employee, with a link to their goal centre", async () => {
    const fake = createFakeDb(seedWithContent("DO_WALIDACJI"));
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" }, options());

    const [row] = fake.state.outbox;
    expect(row).toMatchObject({ kind: "wf07.approved", recipientEmployeeId: A, toAddress: `p${A}@example.com` });
    expect(row?.subject).toContain("zatwierdzone");
    expect(row?.subject).toContain("approved");
    expect(row?.bodyText).toContain("https://gedp.example.com/goal-centre");
    expect(row?.bodyText).not.toContain("/goal-centre/team/");
  });

  it("RETURN -> the employee, with the return comment", async () => {
    const fake = createFakeDb(seedWithContent("DO_WALIDACJI"));
    await transitionDocument(
      fake.as(viewer(M1)),
      viewer(M1),
      { documentId: DOC_A, action: "RETURN", comment: `  ${RETURN_COMMENT}  ` },
      options(),
    );
    const [row] = fake.state.outbox;
    expect(row).toMatchObject({ kind: "wf07.returned", toAddress: `p${A}@example.com` });
    expect(row?.bodyText).toContain(`Komentarz walidatora:\n${RETURN_COMMENT}`);
    expect(row?.bodyText).toContain(`Comment from your validator:\n${RETURN_COMMENT}`);
  });

  it("an inactive employee gets nothing, and the skip is logged with the document id", async () => {
    const state = seedWithContent("DO_WALIDACJI");
    const fake = createFakeDb({ ...state, people: state.people.map((p) => (p.id === A ? { ...p, isActive: false } : p)) });
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" }, options());
    expect(fake.state.outbox).toEqual([]);
    expect(fake.state.documents[0]?.status).toBe("ZATWIERDZONY");
    expect(warnLog).toHaveBeenCalledWith(expect.stringContaining(`document ${DOC_A}`));
  });

  it("every transition queues its own mail: a second SEND after a return is not deduplicated away", async () => {
    const fake = createFakeDb(seedWithContent());
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, options());
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "RETURN", comment: "Fix it" }, options());
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, options());
    expect(fake.state.outbox.map((row) => row.kind)).toEqual(["wf07.toValidate", "wf07.returned", "wf07.toValidate"]);
    expect(new Set(fake.state.outbox.map((row) => row.dedupeKey)).size).toBe(3);
  });
});

describe("[WF-07] the mail is part of the status transaction (v2-10)", () => {
  it("a refused transition queues nothing and schedules nothing", async () => {
    const fake = createFakeDb(seedWithContent());
    await rejection(transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" }, options()));
    expect(fake.state.outbox).toEqual([]);
    expect(scheduled).toEqual([]);
  });

  it("an undeliverable address is skipped and logged by id: one bad import row cannot block SEND", async () => {
    const state = seedWithContent();
    const people = state.people.map((p) => (p.id === OV ? { ...p, email: "not-an-address" } : p));
    const fake = createFakeDb({ ...state, people });
    await transitionDocument(fake.as(viewer(B)), viewer(B), { documentId: DOC_B, action: "SEND" }, options());
    expect(fake.state.documents[1]?.status).toBe("DO_WALIDACJI");
    expect(addresses(fake.state.outbox)).toEqual([`p${M1}@example.com`]);
    expect(warnLog).toHaveBeenCalledWith(expect.stringContaining(`document ${DOC_B}: employee ${OV} has no valid address`));
    expect(warnLog).not.toHaveBeenCalledWith(expect.stringContaining("not-an-address"));
  });

  it("a mail the outbox refuses rolls the status change back: it never commits without its mail", async () => {
    const fake = createFakeDb(seedWithContent());
    const db = fake.as(viewer(A));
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
    await rejection(transitionDocument(refusing, viewer(A), { documentId: DOC_A, action: "SEND" }, options()));
    expect(fake.state.documents[0]?.status).toBe("SZKIC");
    expect(fake.state.history).toEqual([]);
    expect(fake.state.audit).toEqual([]);
    expect(fake.state.outbox).toEqual([]);
    expect(scheduled).toEqual([]);
  });

  it("a bad link base rolls the status change back too (production refuses to start with one)", async () => {
    const fake = createFakeDb(seedWithContent());
    const bad = { mail: { env: { GEDP_APP_URL: "http://gedp.example.com" } }, schedule: collect };
    await rejection(transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, bad));
    expect(fake.state.documents[0]?.status).toBe("SZKIC");
    expect(fake.state.outbox).toEqual([]);
  });

  it("the send is scheduled once, after the commit", async () => {
    const fake = createFakeDb(seedWithContent());
    let statusWhenScheduled: string | undefined;
    const observe: ScheduleTask = (task) => {
      statusWhenScheduled = fake.state.documents[0]?.status;
      scheduled.push(task);
    };
    const result = await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, {
      mail: { env: APP },
      schedule: observe,
    });
    expect(result).toMatchObject({ documentId: DOC_A, to: "DO_WALIDACJI" });
    expect(statusWhenScheduled).toBe("DO_WALIDACJI");
    expect(scheduled).toHaveLength(1);
  });

  it("a failing flush can never reach the caller: the task resolves and the status stays committed", async () => {
    const fake = createFakeDb(seedWithContent("DO_WALIDACJI"));
    const broken = () => {
      throw new MailConfigError("MAIL_TRANSPORT is not set");
    };
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" }, {
      ...options(),
      dispatch: { mailer: broken },
    });
    await expect(scheduled[0]?.()).resolves.toBeNull();
    expect(fake.state.documents[0]?.status).toBe("ZATWIERDZONY");
    expect(fake.state.outbox).toHaveLength(1);
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("MailConfigError"));
  });

  it("without a scheduler (scripts, tests) the flush starts detached and the call still returns", async () => {
    const fake = createFakeDb(seedWithContent("DO_WALIDACJI"));
    const dev = createDevMailer(() => undefined);
    const mailer = vi.fn(() => dev);
    const result = await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" }, {
      mail: { env: APP },
      dispatch: { mailer },
    });
    expect(result.to).toBe("ZATWIERDZONY");
    expect(fake.state.outbox).toHaveLength(1);
    // The flush ran on its own (the fake cannot claim rows; Postgres tests cover the send).
    await vi.waitFor(() => expect(mailer).toHaveBeenCalledTimes(1));
  });
});

describe("[WF-07] data minimisation and templates", () => {
  it("no goal content in any mail, in either language", async () => {
    const fake = createFakeDb(seedWithContent());
    const send = { documentId: DOC_A, action: "SEND" };
    await transitionDocument(fake.as(viewer(A)), viewer(A), send, options());
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "RETURN", comment: "Fix it" }, options());
    await transitionDocument(fake.as(viewer(A)), viewer(A), send, options());
    await transitionDocument(fake.as(viewer(M1)), viewer(M1), { documentId: DOC_A, action: "APPROVE" }, options());

    expect(fake.state.outbox).toHaveLength(4);
    for (const row of fake.state.outbox) {
      const all = `${row.subject}\n${row.bodyText}`;
      expect(all).not.toContain(GOAL_TITLE);
      expect(all).not.toContain(BHP_COMMITMENT);
      expect(all).not.toMatch(/weight|waga|60|40/i);
    }
  });

  it("Polish first, then English, with the glossary status names and an ungrouped year", () => {
    const { subject, text } = composeWorkflowMail({
      kind: "approved",
      employeeName: "Anna Nowak",
      cycleYear: 2027,
      fromStatus: "DO_WALIDACJI",
      status: "ZATWIERDZONY",
      comment: null,
      changes: null,
      link: "https://gedp.example.com/goal-centre",
    });
    expect(subject).toBe("GEDP 2027: Twoje cele zostały zatwierdzone | GEDP 2027: your goals have been approved");
    expect(text.indexOf("Status: Zatwierdzony")).toBeGreaterThan(-1);
    expect(text.indexOf("Status: Approved")).toBeGreaterThan(text.indexOf("Status: Zatwierdzony"));
    expect(text).not.toContain("2,027");
  });

  it("a name with a line break or bidi override cannot inject a header or disguise the subject", () => {
    const { subject } = composeWorkflowMail({
      kind: "toValidate",
      employeeName: "Eve\r\nBcc: x@example.com‮gnp.exe",
      cycleYear: 2027,
      fromStatus: "SZKIC",
      status: "DO_WALIDACJI",
      comment: null,
      changes: null,
      link: "https://gedp.example.com/goal-centre/team/10",
    });
    expect(subject).not.toMatch(/[\r\n‮]/);
    expect(subject).toContain("Eve Bcc: x@example.com gnp.exe");
  });

  it("a very long imported name still fits the subject limit", async () => {
    const state = seedWithContent();
    const people = state.people.map((p) => (p.id === A ? { ...p, lastName: "X".repeat(500) } : p));
    const fake = createFakeDb({ ...state, people });
    await transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }, options());
    expect(fake.state.outbox).toHaveLength(1);
  });

  it("a status without a WF-07 mail (back to draft) queues nothing and touches no table", async () => {
    const event = {
      documentId: DOC_A,
      historyId: 1,
      employeeId: A,
      actorId: A,
      cause: "ACTION" as const,
      from: "ZWROCONY" as const,
      to: "SZKIC" as const,
      cycleYear: 2027,
      comment: null,
      changes: null,
    };
    const untouched = {} as WorkflowMailWriter;
    expect(await enqueueWorkflowMail(untouched, event, { env: APP })).toEqual([]);
  });
});
