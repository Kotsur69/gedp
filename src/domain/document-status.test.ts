import { describe, expect, it } from "vitest";
import {
  acceptsComment,
  availableActions,
  canValidatorEdit,
  DOCUMENT_STATUSES,
  editScope,
  findTransition,
  isCommentRequired,
  isDocumentStatus,
  isRevertAllowed,
  keepsPendingChangesAfterRevert,
  ownerSeesVersionBeforeChanges,
  PACKAGE_EDITABLE_STATUSES,
  pendingChangesAllow,
  revertTargets,
  submitActionOf,
  TRANSITIONS,
  WORKFLOW_ACTIONS,
  workflowCommentSchema,
  type DocumentStatusValue,
  type WorkflowRoles,
} from "./document-status";

describe("transition table (WF-01, WF-03, workflow v2)", () => {
  // The only legal moves; every other (action, from) pair must be refused.
  const LEGAL = new Map([
    ["SEND:SZKIC", "DO_WALIDACJI"],
    ["SEND:ZWROCONY", "DO_WALIDACJI"],
    // v2-12: the owner re-sends the package N+1 changed.
    ["SEND:ZMIENIONY_PRZEZ_N1", "DO_WALIDACJI"],
    ["APPROVE:DO_WALIDACJI", "ZATWIERDZONY"],
    ["RETURN:DO_WALIDACJI", "ZWROCONY"],
    // v2-12 (D2, D5): N+1's changes always go back to the owner, also mid-year.
    ["SEND_TO_EMPLOYEE:DO_WALIDACJI", "ZMIENIONY_PRZEZ_N1"],
    ["SEND_TO_EMPLOYEE:ZATWIERDZONY", "ZMIENIONY_PRZEZ_N1"],
    // WF-09 (Q-05): an owner nobody validates closes the plan straight from an editable status.
    ["CLOSE:SZKIC", "ZATWIERDZONY"],
    ["CLOSE:ZWROCONY", "ZATWIERDZONY"],
    ["CLOSE:ZMIENIONY_PRZEZ_N1", "ZATWIERDZONY"],
  ]);

  it("has exactly the legal moves", () => {
    expect(TRANSITIONS).toHaveLength(LEGAL.size);
  });

  for (const action of WORKFLOW_ACTIONS) {
    for (const from of DOCUMENT_STATUSES) {
      const expected = LEGAL.get(`${action}:${from}`) ?? null;
      it(`${action} from ${from} -> ${expected ?? "refused"}`, () => {
        expect(findTransition(action, from)?.to ?? null).toBe(expected);
      });
    }
  }

  it("the owner with a validator sends, the owner without one closes, the validator approves, returns and sends back", () => {
    const actionsOf = (actor: string) => TRANSITIONS.filter((t) => t.actor === actor).map((t) => t.action);
    expect(actionsOf("OWNER")).toEqual(["SEND", "SEND", "SEND"]);
    expect(actionsOf("OWNER_WITHOUT_VALIDATOR")).toEqual(["CLOSE", "CLOSE", "CLOSE"]);
    expect(actionsOf("VALIDATOR")).toEqual(["APPROVE", "RETURN", "SEND_TO_EMPLOYEE", "SEND_TO_EMPLOYEE"]);
  });

  it("a return needs a comment, a send to the employee may carry one, nothing else takes one", () => {
    expect(WORKFLOW_ACTIONS.filter(isCommentRequired)).toEqual(["RETURN"]);
    expect(WORKFLOW_ACTIONS.filter(acceptsComment)).toEqual(["RETURN", "SEND_TO_EMPLOYEE"]);
  });

  it("only the owner's send or close needs the package conditions; N+1 sends changes back at any weight (O2)", () => {
    const gated = TRANSITIONS.filter((t) => t.requiresPackageConditions).map((t) => t.action);
    expect(gated).toEqual(["SEND", "SEND", "SEND", "CLOSE", "CLOSE", "CLOSE"]);
  });

  it("[D2] approve only without pending N+1 changes, send to the employee only with them, return either way", () => {
    const ruleOf = (action: string) => [...new Set(TRANSITIONS.filter((t) => t.action === action).map((t) => t.pendingChanges))];
    expect(ruleOf("APPROVE")).toEqual(["FORBIDDEN"]);
    expect(ruleOf("SEND_TO_EMPLOYEE")).toEqual(["REQUIRED"]);
    expect(ruleOf("RETURN")).toEqual(["ANY"]);
    expect(ruleOf("SEND")).toEqual(["ANY"]);
    expect(ruleOf("CLOSE")).toEqual(["ANY"]);
    expect(pendingChangesAllow("FORBIDDEN", true)).toBe(false);
    expect(pendingChangesAllow("FORBIDDEN", false)).toBe(true);
    expect(pendingChangesAllow("REQUIRED", true)).toBe(true);
    expect(pendingChangesAllow("REQUIRED", false)).toBe(false);
    expect(pendingChangesAllow("ANY", true)).toBe(true);
    expect(pendingChangesAllow("ANY", false)).toBe(true);
  });

  const owner: WorkflowRoles = { isOwner: true, isValidator: false, ownerHasValidator: true };
  const validator: WorkflowRoles = { isOwner: false, isValidator: true, ownerHasValidator: true };

  it("offers each role only its own buttons", () => {
    expect(availableActions("SZKIC", owner, false)).toEqual(["SEND"]);
    expect(availableActions("ZWROCONY", owner, false)).toEqual(["SEND"]);
    expect(availableActions("ZMIENIONY_PRZEZ_N1", owner, false)).toEqual(["SEND"]);
    expect(availableActions("DO_WALIDACJI", owner, false)).toEqual([]);
    expect(availableActions("DO_WALIDACJI", validator, false)).toEqual(["APPROVE", "RETURN"]);
    expect(availableActions("SZKIC", validator, false)).toEqual([]);
    expect(availableActions("ZMIENIONY_PRZEZ_N1", validator, false)).toEqual([]);
    expect(availableActions("ZATWIERDZONY", validator, false)).toEqual([]);
    expect(availableActions("ZATWIERDZONY", { isOwner: true, isValidator: true, ownerHasValidator: true }, false)).toEqual([]);
  });

  it("[D2] with pending N+1 changes the validator sends them back instead of approving", () => {
    expect(availableActions("DO_WALIDACJI", validator, true)).toEqual(["RETURN", "SEND_TO_EMPLOYEE"]);
    expect(availableActions("ZATWIERDZONY", validator, true)).toEqual(["SEND_TO_EMPLOYEE"]);
  });

  it("[WF-09] an owner nobody validates gets 'close' instead of 'send', and only while editable", () => {
    const soleOwner = { isOwner: true, isValidator: false, ownerHasValidator: false };
    expect(availableActions("SZKIC", soleOwner, false)).toEqual(["CLOSE"]);
    expect(availableActions("ZWROCONY", soleOwner, false)).toEqual(["CLOSE"]);
    expect(availableActions("ZMIENIONY_PRZEZ_N1", soleOwner, false)).toEqual(["CLOSE"]);
    expect(availableActions("DO_WALIDACJI", soleOwner, false)).toEqual([]);
    expect(availableActions("ZATWIERDZONY", soleOwner, false)).toEqual([]);
    // Someone else looking at such a document (HR, N+2) never gets the owner's close.
    expect(availableActions("SZKIC", { isOwner: false, isValidator: false, ownerHasValidator: false }, false)).toEqual([]);
  });

  it("picks the one submit action among the buttons", () => {
    expect(submitActionOf(["SEND"])).toBe("SEND");
    expect(submitActionOf(["CLOSE"])).toBe("CLOSE");
    expect(submitActionOf(["APPROVE", "RETURN"])).toBeNull();
    expect(submitActionOf(["RETURN", "SEND_TO_EMPLOYEE"])).toBeNull();
    expect(submitActionOf([])).toBeNull();
  });

  it("narrows database text to a status", () => {
    expect(isDocumentStatus("ZATWIERDZONY")).toBe(true);
    expect(isDocumentStatus("ZMIENIONY_PRZEZ_N1")).toBe(true);
    expect(isDocumentStatus("APPROVED")).toBe(false);
  });
});

describe("[WF-08] HR status revert targets", () => {
  it("only ever goes back, nearest status first; a draft has nowhere to go", () => {
    expect(revertTargets("SZKIC", true)).toEqual([]);
    expect(revertTargets("ZWROCONY", true)).toEqual(["SZKIC"]);
    expect(revertTargets("ZMIENIONY_PRZEZ_N1", true)).toEqual(["SZKIC"]);
    expect(revertTargets("DO_WALIDACJI", true)).toEqual(["ZWROCONY", "SZKIC"]);
    expect(revertTargets("ZATWIERDZONY", true)).toEqual(["DO_WALIDACJI", "ZWROCONY", "SZKIC"]);
  });

  it("[WF-09] never into DO_WALIDACJI when nobody validates the owner", () => {
    expect(revertTargets("ZATWIERDZONY", false)).toEqual(["ZWROCONY", "SZKIC"]);
    expect(revertTargets("DO_WALIDACJI", false)).toEqual(["ZWROCONY", "SZKIC"]);
    expect(revertTargets("ZWROCONY", false)).toEqual(["SZKIC"]);
    expect(isRevertAllowed("ZATWIERDZONY", "DO_WALIDACJI", false)).toBe(false);
    expect(isRevertAllowed("ZATWIERDZONY", "SZKIC", false)).toBe(true);
  });

  it("refuses every forward or same-status move, and never makes a document 'changed by N+1'", () => {
    // ZWROCONY and ZMIENIONY_PRZEZ_N1 sit on the same step: both are back with the owner after a send.
    const step: Readonly<Record<DocumentStatusValue, number>> = {
      SZKIC: 0,
      ZWROCONY: 1,
      ZMIENIONY_PRZEZ_N1: 1,
      DO_WALIDACJI: 2,
      ZATWIERDZONY: 3,
    };
    for (const from of DOCUMENT_STATUSES) {
      for (const to of DOCUMENT_STATUSES) {
        const expected = to !== "ZMIENIONY_PRZEZ_N1" && step[to] < step[from];
        expect(isRevertAllowed(from, to, true), `${from} -> ${to}`).toBe(expected);
      }
    }
  });

  it("[D2] keeps N+1's unsent changes pending only when the package goes back to validation", () => {
    expect(DOCUMENT_STATUSES.filter(keepsPendingChangesAfterRevert)).toEqual(["DO_WALIDACJI"]);
  });
});

describe("edit locks per part (WF-02, WF-05, Q-13; O1 of 9.12.2026)", () => {
  it("performance goals: full editing while with the owner, none in validation, progress only once approved", () => {
    expect(DOCUMENT_STATUSES.map((status) => editScope("PERFORMANCE", status, true))).toEqual([
      "FULL",
      "NONE",
      "FULL",
      "FULL",
      "PROGRESS_ONLY",
    ]);
  });

  it("development goals and Group goals are outside the package: editable in every status of an open cycle", () => {
    for (const part of ["DEVELOPMENT", "GROUP"] as const) {
      expect(DOCUMENT_STATUSES.map((status) => editScope(part, status, true))).toEqual(DOCUMENT_STATUSES.map(() => "FULL"));
    }
  });

  it("a cycle that is not open is view only whatever the part and status", () => {
    for (const part of ["PERFORMANCE", "DEVELOPMENT", "GROUP"] as const) {
      expect(DOCUMENT_STATUSES.map((status) => editScope(part, status, false))).toEqual(DOCUMENT_STATUSES.map(() => "NONE"));
    }
  });

  it("[WF-04, v2-12] N+1 edits performance goals in validation and once approved", () => {
    expect(DOCUMENT_STATUSES.filter((status) => canValidatorEdit("PERFORMANCE", status, true))).toEqual([
      "DO_WALIDACJI",
      "ZATWIERDZONY",
    ]);
  });

  it("[O1] N+1 edits development goals in every status, never Group goals; nothing in a closed cycle", () => {
    expect(DOCUMENT_STATUSES.filter((status) => canValidatorEdit("DEVELOPMENT", status, true))).toEqual([...DOCUMENT_STATUSES]);
    expect(DOCUMENT_STATUSES.filter((status) => canValidatorEdit("GROUP", status, true))).toEqual([]);
    for (const part of ["PERFORMANCE", "DEVELOPMENT", "GROUP"] as const) {
      expect(DOCUMENT_STATUSES.filter((status) => canValidatorEdit(part, status, false))).toEqual([]);
    }
  });

  it("[D5] the owner sees their last sent / approved version while N+1 has unsent changes (v2-13: in validation too)", () => {
    expect(DOCUMENT_STATUSES.filter((status) => ownerSeesVersionBeforeChanges(status, true))).toEqual([
      "DO_WALIDACJI",
      "ZATWIERDZONY",
    ]);
    expect(DOCUMENT_STATUSES.filter((status) => ownerSeesVersionBeforeChanges(status, false))).toEqual([]);
  });

  it("derives the owner's editable package statuses from the same table", () => {
    expect(PACKAGE_EDITABLE_STATUSES).toEqual(["SZKIC", "ZWROCONY", "ZMIENIONY_PRZEZ_N1"]);
  });
});

describe("workflow comment", () => {
  const parse = (value: unknown) => workflowCommentSchema.safeParse(value);

  it("trims; blank, null and missing become null", () => {
    expect(parse("  Please fix weights  ").data).toBe("Please fix weights");
    expect(parse("   ").data).toBeNull();
    expect(parse(null).data).toBeNull();
    expect(parse(undefined).data).toBeNull();
  });

  it("refuses text over the limit and NUL", () => {
    expect(parse("x".repeat(2001)).error?.issues[0]?.message).toBe("COMMENT_TOO_LONG");
    expect(parse("x".repeat(2000)).success).toBe(true);
    expect(parse("a\u0000b").error?.issues[0]?.message).toBe("INVALID_INPUT");
    expect(parse(42).success).toBe(false);
  });
});
