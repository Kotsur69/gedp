import { beforeEach, describe, expect, it, vi } from "vitest";

// The transition action hands Next's `after` to transitionDocument, so the WF-07 mails queued in
// the status transaction are sent once the response is out (v2-10). Without it the flush would
// run detached, which a serverless platform may freeze with the function.

const requireEmployee = vi.fn();
vi.mock("@/server/current-employee", () => ({ requireEmployee }));

const fakeDb = { marker: "db" };
// Most tests only check what is handed to transitionDocument; the WF-09 test swaps in the
// in-memory workflow client to run the real server rule behind the action.
let currentDb: unknown = fakeDb;
vi.mock("@/server/db", () => ({ db: () => currentDb }));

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
const actualWorkflow = await vi.importActual<typeof import("@/server/workflow")>("@/server/workflow");
// Imported after the mocks: the fake imports @/server/workflow, whose mock factory needs them.
const { A, createFakeDb, DOC_A, seed, viewer } = await import("../../../../../tests/setup/workflow-fake-db");

const VIEWER = { id: 2, isHrAdmin: false };
const INPUT = { documentId: 10, action: "SEND" };

beforeEach(() => {
  vi.clearAllMocks();
  currentDb = fakeDb;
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

  it("[WF-09] a person WITH a manager cannot close their own document through the action", async () => {
    const workflowDb = createFakeDb(seed());
    currentDb = workflowDb.as(viewer(A));
    requireEmployee.mockResolvedValue(viewer(A));
    transitionDocument.mockImplementation(actualWorkflow.transitionDocument);

    const result = await transitionDocumentAction({ documentId: DOC_A, action: "CLOSE" });

    expect(result).toEqual({ ok: false, code: "VALIDATION_REQUIRED", missing: [] });
    // The page offered the wrong button: it is redrawn with "Wyślij do walidacji".
    expect(refresh).toHaveBeenCalled();
    expect(workflowDb.state.documents[0]?.status).toBe("SZKIC");
    expect(workflowDb.state.history).toEqual([]);
    expect(workflowDb.state.audit).toEqual([]);
  });
});
