import { describe, expect, it } from "vitest";
import {
  availableActions,
  canValidatorEditGoals,
  DOCUMENT_STATUSES,
  EDITABLE_DOCUMENT_STATUSES,
  findTransition,
  goalEditScope,
  isCommentRequired,
  isDocumentStatus,
  isRevertAllowed,
  revertTargets,
  submitActionOf,
  TRANSITIONS,
  WORKFLOW_ACTIONS,
  workflowCommentSchema,
} from "./document-status";

describe("transition table (WF-01, WF-03)", () => {
  // The only legal moves; every other (action, from) pair must be refused.
  const LEGAL = new Map([
    ["SEND:SZKIC", "DO_WALIDACJI"],
    ["SEND:ZWROCONY", "DO_WALIDACJI"],
    ["APPROVE:DO_WALIDACJI", "ZATWIERDZONY"],
    ["RETURN:DO_WALIDACJI", "ZWROCONY"],
    // WF-09 (Q-05): an owner nobody validates closes the plan straight from an editable status.
    ["CLOSE:SZKIC", "ZATWIERDZONY"],
    ["CLOSE:ZWROCONY", "ZATWIERDZONY"],
  ]);

  it("has exactly the four one-step N+1 transitions plus the two self-closes", () => {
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

  it("the owner with a validator sends, the owner without one closes, the validator approves and returns", () => {
    const actionsOf = (actor: string) => TRANSITIONS.filter((t) => t.actor === actor).map((t) => t.action);
    expect(actionsOf("OWNER")).toEqual(["SEND", "SEND"]);
    expect(actionsOf("OWNER_WITHOUT_VALIDATOR")).toEqual(["CLOSE", "CLOSE"]);
    expect(actionsOf("VALIDATOR")).toEqual(["APPROVE", "RETURN"]);
  });

  it("only a return needs a comment; only a send or a close needs the closing conditions", () => {
    expect(WORKFLOW_ACTIONS.filter(isCommentRequired)).toEqual(["RETURN"]);
    const gated = TRANSITIONS.filter((t) => t.requiresClosingConditions).map((t) => t.action);
    expect(gated).toEqual(["SEND", "SEND", "CLOSE", "CLOSE"]);
  });

  it("offers each role only its own buttons", () => {
    const owner = { isOwner: true, isValidator: false, ownerHasValidator: true };
    const validator = { isOwner: false, isValidator: true, ownerHasValidator: true };
    expect(availableActions("SZKIC", owner)).toEqual(["SEND"]);
    expect(availableActions("ZWROCONY", owner)).toEqual(["SEND"]);
    expect(availableActions("DO_WALIDACJI", owner)).toEqual([]);
    expect(availableActions("DO_WALIDACJI", validator)).toEqual(["APPROVE", "RETURN"]);
    expect(availableActions("SZKIC", validator)).toEqual([]);
    expect(availableActions("ZATWIERDZONY", { isOwner: true, isValidator: true, ownerHasValidator: true })).toEqual([]);
  });

  it("[WF-09] an owner nobody validates gets 'close' instead of 'send', and only while editable", () => {
    const soleOwner = { isOwner: true, isValidator: false, ownerHasValidator: false };
    expect(availableActions("SZKIC", soleOwner)).toEqual(["CLOSE"]);
    expect(availableActions("ZWROCONY", soleOwner)).toEqual(["CLOSE"]);
    expect(availableActions("DO_WALIDACJI", soleOwner)).toEqual([]);
    expect(availableActions("ZATWIERDZONY", soleOwner)).toEqual([]);
    // Someone else looking at such a document (HR, N+2) never gets the owner's close.
    expect(availableActions("SZKIC", { isOwner: false, isValidator: false, ownerHasValidator: false })).toEqual([]);
  });

  it("picks the one submit action among the buttons", () => {
    expect(submitActionOf(["SEND"])).toBe("SEND");
    expect(submitActionOf(["CLOSE"])).toBe("CLOSE");
    expect(submitActionOf(["APPROVE", "RETURN"])).toBeNull();
    expect(submitActionOf([])).toBeNull();
  });

  it("narrows database text to a status", () => {
    expect(isDocumentStatus("ZATWIERDZONY")).toBe(true);
    expect(isDocumentStatus("APPROVED")).toBe(false);
  });
});

describe("[WF-08] HR status revert targets", () => {
  it("only ever goes back, nearest status first; a draft has nowhere to go", () => {
    expect(revertTargets("SZKIC", true)).toEqual([]);
    expect(revertTargets("ZWROCONY", true)).toEqual(["SZKIC"]);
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

  it("refuses every forward or same-status move", () => {
    const order = ["SZKIC", "ZWROCONY", "DO_WALIDACJI", "ZATWIERDZONY"] as const;
    for (const [fromIndex, from] of order.entries()) {
      for (const [toIndex, to] of order.entries()) {
        expect(isRevertAllowed(from, to, true), `${from} -> ${to}`).toBe(toIndex < fromIndex);
      }
    }
  });
});

describe("edit locks (WF-02, WF-05, Q-13)", () => {
  it("full editing in SZKIC and ZWROCONY, none while in validation, progress only once approved", () => {
    expect(DOCUMENT_STATUSES.map((status) => goalEditScope(status, true))).toEqual([
      "FULL",
      "NONE",
      "FULL",
      "PROGRESS_ONLY",
    ]);
  });

  it("a cycle that is not open is view only whatever the status", () => {
    expect(DOCUMENT_STATUSES.map((status) => goalEditScope(status, false))).toEqual(["NONE", "NONE", "NONE", "NONE"]);
  });

  it("[WF-04] the validator edits goals only while the document is in validation and the cycle is open", () => {
    expect(DOCUMENT_STATUSES.filter((status) => canValidatorEditGoals(status, true))).toEqual(["DO_WALIDACJI"]);
    expect(DOCUMENT_STATUSES.filter((status) => canValidatorEditGoals(status, false))).toEqual([]);
  });

  it("derives the editable statuses from the same table", () => {
    expect(EDITABLE_DOCUMENT_STATUSES).toEqual(["SZKIC", "ZWROCONY"]);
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
