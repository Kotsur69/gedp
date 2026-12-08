import { beforeEach, describe, expect, it, vi } from "vitest";

// The transition action hands Next's `after` to transitionDocument, so the WF-07 mails queued in
// the status transaction are sent once the response is out (v2-10). Without it the flush would
// run detached, which a serverless platform may freeze with the function.

const requireEmployee = vi.fn();
vi.mock("@/server/current-employee", () => ({ requireEmployee }));

const fakeDb = { marker: "db" };
vi.mock("@/server/db", () => ({ db: () => fakeDb }));

const refresh = vi.fn();
vi.mock("next/cache", () => ({ refresh }));

const after = vi.fn();
vi.mock("next/server", () => ({ after }));

const transitionDocument = vi.fn();
vi.mock("@/server/workflow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/workflow")>()),
  transitionDocument,
}));

const { transitionDocumentAction } = await import("./workflow-actions");
const { WorkflowError } = await import("@/server/workflow");

const VIEWER = { id: 2, isHrAdmin: false };
const INPUT = { documentId: 10, action: "SEND" };

beforeEach(() => {
  vi.clearAllMocks();
  requireEmployee.mockResolvedValue(VIEWER);
});

describe("transitionDocumentAction", () => {
  it("passes the session viewer and Next's after() as the scheduler of the mail flush", async () => {
    transitionDocument.mockResolvedValue({ documentId: 10 });
    expect(await transitionDocumentAction(INPUT)).toEqual({ ok: true });
    expect(transitionDocument).toHaveBeenCalledWith(fakeDb, VIEWER, INPUT, { schedule: after });
    expect(refresh).toHaveBeenCalled();
  });

  it("reports a workflow refusal by code", async () => {
    transitionDocument.mockRejectedValue(new WorkflowError("ILLEGAL_TRANSITION"));
    expect(await transitionDocumentAction(INPUT)).toEqual({ ok: false, code: "ILLEGAL_TRANSITION", missing: [] });
  });
});
