import { describe, expect, it } from "vitest";
import {
  A,
  B,
  createFakeDb,
  DOC_A,
  DOC_B,
  expectWorkflowError,
  HR,
  M1,
  OV,
  rejection,
  seed,
  viewer,
  type State,
} from "../../tests/setup/workflow-fake-db";
import { ForbiddenError, hasValidator } from "./permissions";
import { loadDocumentWorkflow, revertDocumentStatus, transitionDocument } from "./workflow";

// WF-09 (Q-05, answered 2.12.2026): a person with nobody above them in the structure needs no
// acceptance - they close their own document (CLOSE: SZKIC / ZWROCONY -> ZATWIERDZONY) without
// validation. An HR-set substitute validator outranks that (assumption to confirm with HR): with one,
// the normal SEND road applies. Against the in-memory fake client of tests/setup/workflow-fake-db.ts.

/** seed() with A at the top of the structure: no manager, no substitute, no one above. */
function topLevelSeed(statusA: State["documents"][number]["status"] = "SZKIC"): State {
  const initial = seed(statusA);
  return {
    ...initial,
    people: initial.people.map((p) => (p.id === A ? { ...p, managerId: null, validatorOverrideId: null, ancestorIds: [] } : p)),
  };
}

const close = { documentId: DOC_A, action: "CLOSE" } as const;
const REASON = "Cele do ponownego ustalenia po zmianie zakresu obowiązków";

describe("[WF-09] hasValidator - the one rule for 'is there anyone to validate'", () => {
  it("a manager or an HR-set substitute validates; with neither nobody does", () => {
    expect(hasValidator({ managerId: 1, validatorOverrideId: null })).toBe(true);
    expect(hasValidator({ managerId: null, validatorOverrideId: 5 })).toBe(true);
    expect(hasValidator({ managerId: 1, validatorOverrideId: 5 })).toBe(true);
    expect(hasValidator({ managerId: null, validatorOverrideId: null })).toBe(false);
  });
});

describe("[WF-09] CLOSE by an owner nobody validates", () => {
  it("SZKIC -> ZATWIERDZONY with a history row and an audit row by the owner, and no mail", async () => {
    const fake = createFakeDb(topLevelSeed());
    const result = await transitionDocument(fake.as(viewer(A)), viewer(A), close);

    expect(result).toMatchObject({ documentId: DOC_A, from: "SZKIC", to: "ZATWIERDZONY" });
    // Nobody validated it: validatorId stays empty.
    expect(fake.state.documents[0]).toMatchObject({ status: "ZATWIERDZONY", validatorId: null });
    expect(fake.state.history).toEqual([
      expect.objectContaining({ documentId: DOC_A, fromStatus: "SZKIC", toStatus: "ZATWIERDZONY", authorId: A, comment: null }),
    ]);
    expect(fake.state.audit).toEqual([
      expect.objectContaining({
        actorId: A,
        entity: "gedp_document",
        entityId: String(DOC_A),
        action: "STATUS_CLOSE",
        before: { status: "SZKIC", pendingManagerChanges: false },
        after: { status: "ZATWIERDZONY", comment: null, historyId: result.historyId, revisionVersion: 1, pendingManagerChanges: false },
      }),
    ]);
    // No validator to tell, and the owner approved their own plan: no WF-07 mail at all.
    expect(fake.state.outbox).toEqual([]);
  });

  it("a returned document (e.g. reverted by HR) is closed again from ZWROCONY", async () => {
    const fake = createFakeDb(topLevelSeed("ZWROCONY"));
    await transitionDocument(fake.as(viewer(A)), viewer(A), close);
    expect(fake.state.documents[0]?.status).toBe("ZATWIERDZONY");
    expect(fake.state.history.at(-1)).toMatchObject({ fromStatus: "ZWROCONY", toStatus: "ZATWIERDZONY", authorId: A });
  });

  it("the package conditions are enforced on the server and nothing is written when they fail", async () => {
    const initial = topLevelSeed();
    initial.performanceGoals = initial.performanceGoals.map((g) => (g.id === 201 ? { ...g, state: "ANULOWANY" } : g));
    const fake = createFakeDb(initial);

    const error = await expectWorkflowError(transitionDocument(fake.as(viewer(A)), viewer(A), close), "CONDITIONS_NOT_MET", 409);
    expect(error.missing).toEqual([
      { condition: "WF-C4", key: "workflow.conditions.weightSum", params: { required: 100, current: 60 } },
    ]);
    expect(fake.state.documents[0]?.status).toBe("SZKIC");
    expect(fake.state.history).toEqual([]);
    expect(fake.state.revisions).toEqual([]);
    expect(fake.state.audit).toEqual([]);
  });

  it("[O1] an unacknowledged Group goal no longer blocks the close", async () => {
    const initial = topLevelSeed();
    initial.acks = initial.acks.filter((ack) => !(ack.documentId === DOC_A && ack.templateId === 100));
    const fake = createFakeDb(initial);
    await transitionDocument(fake.as(viewer(A)), viewer(A), close);
    expect(fake.state.documents[0]?.status).toBe("ZATWIERDZONY");
  });

  it("[v2-12] from ZMIENIONY_PRZEZ_N1 too, for an owner who lost their last validator after N+1 sent changes", async () => {
    const fake = createFakeDb(topLevelSeed("ZMIENIONY_PRZEZ_N1"));
    await transitionDocument(fake.as(viewer(A)), viewer(A), close);
    expect(fake.state.documents[0]?.status).toBe("ZATWIERDZONY");
    // A self-close is an approval of the package: it writes an APPROVED revision.
    expect(fake.state.revisions).toEqual([expect.objectContaining({ documentId: DOC_A, version: 1, kind: "APPROVED", authorId: A })]);
  });

  it("takes no comment, like a send", async () => {
    const fake = createFakeDb(topLevelSeed());
    await expectWorkflowError(
      transitionDocument(fake.as(viewer(A)), viewer(A), { ...close, comment: "closing" }),
      "INVALID_INPUT",
      400,
    );
  });

  it("only from an editable status: in validation or once approved it is an illegal transition", async () => {
    for (const status of ["DO_WALIDACJI", "ZATWIERDZONY"] as const) {
      const fake = createFakeDb(topLevelSeed(status));
      await expectWorkflowError(transitionDocument(fake.as(viewer(A)), viewer(A), close), "ILLEGAL_TRANSITION", 409);
      expect(fake.state.history).toEqual([]);
    }
  });

  it("only the owner closes: HR, who sees and edits everything, cannot close it for them", async () => {
    const fake = createFakeDb(topLevelSeed());
    expect(await rejection(transitionDocument(fake.as(viewer(HR)), viewer(HR), close))).toBeInstanceOf(ForbiddenError);
    expect(fake.state.documents[0]?.status).toBe("SZKIC");
    expect(fake.state.audit).toEqual([]);
  });

  it("the owner cannot send it for validation: nobody would ever act on it", async () => {
    const fake = createFakeDb(topLevelSeed());
    await expectWorkflowError(
      transitionDocument(fake.as(viewer(A)), viewer(A), { documentId: DOC_A, action: "SEND" }),
      "NO_VALIDATOR",
      409,
    );
    expect(fake.state.documents[0]?.status).toBe("SZKIC");
    expect(fake.state.outbox).toEqual([]);
  });
});

describe("[WF-09] CLOSE is refused to anyone who has a validator (server side)", () => {
  it("an owner with a manager gets VALIDATION_REQUIRED and nothing moves", async () => {
    const fake = createFakeDb(seed());
    await expectWorkflowError(transitionDocument(fake.as(viewer(A)), viewer(A), close), "VALIDATION_REQUIRED", 409);
    expect(fake.state.documents[0]?.status).toBe("SZKIC");
    expect(fake.state.history).toEqual([]);
    expect(fake.state.audit).toEqual([]);
  });

  it("an HR-set substitute validator outranks 'nobody above': close is refused, send works", async () => {
    const initial = seed();
    initial.people = initial.people.map((p) => (p.id === B ? { ...p, managerId: null, ancestorIds: [] } : p));
    const fake = createFakeDb(initial);

    await expectWorkflowError(
      transitionDocument(fake.as(viewer(B)), viewer(B), { documentId: DOC_B, action: "CLOSE" }),
      "VALIDATION_REQUIRED",
      409,
    );
    await transitionDocument(fake.as(viewer(B)), viewer(B), { documentId: DOC_B, action: "SEND" });
    expect(fake.state.documents[1]?.status).toBe("DO_WALIDACJI");
    // ...and the substitute then validates it as before.
    await transitionDocument(fake.as(viewer(OV)), viewer(OV), { documentId: DOC_B, action: "APPROVE" });
    expect(fake.state.documents[1]).toMatchObject({ status: "ZATWIERDZONY", validatorId: OV });
  });

  it("a manager assigned between the permission read and the write is caught by the write itself", async () => {
    const fake = createFakeDb(topLevelSeed(), {
      afterPermissionRead: (state) => {
        const owner = state.people.find((p) => p.id === A);
        if (owner) owner.managerId = M1;
      },
    });
    expect(await rejection(transitionDocument(fake.as(viewer(A)), viewer(A), close))).toBeInstanceOf(ForbiddenError);
    expect(fake.state.documents[0]?.status).toBe("SZKIC");
    expect(fake.state.history).toEqual([]);
    expect(fake.state.audit).toEqual([]);
  });

  it("a send whose last validator went away in the meantime is caught the same way", async () => {
    const fake = createFakeDb(seed(), {
      afterPermissionRead: (state) => {
        const owner = state.people.find((p) => p.id === A);
        if (owner) owner.managerId = null;
      },
    });
    const send = { documentId: DOC_A, action: "SEND" };
    expect(await rejection(transitionDocument(fake.as(viewer(A)), viewer(A), send))).toBeInstanceOf(ForbiddenError);
    expect(fake.state.documents[0]?.status).toBe("SZKIC");
  });
});

describe("[WF-09] loadDocumentWorkflow for an owner nobody validates", () => {
  it("offers 'close' instead of 'send', with the missing conditions and the draft warning of a send", async () => {
    const fake = createFakeDb(topLevelSeed());
    const view = await loadDocumentWorkflow(fake.as(viewer(A)), viewer(A), DOC_A, "OTWARTY");
    expect(view).toMatchObject({ isOwner: true, ownerHasValidator: false, actions: ["CLOSE"], missing: [] });
    // Goal 202 in the seed is an unfinished performance draft: closing would lock it.
    expect(view.unfinishedDrafts).toEqual({ performance: 1 });
  });

  it("someone else looking at the same document gets no close button", async () => {
    const fake = createFakeDb(topLevelSeed());
    const view = await loadDocumentWorkflow(fake.as(viewer(HR)), viewer(HR), DOC_A, "OTWARTY");
    expect(view).toMatchObject({ isOwner: false, ownerHasValidator: false, actions: [] });
  });

  it("an owner with a manager still gets 'send'", async () => {
    const fake = createFakeDb(seed());
    const view = await loadDocumentWorkflow(fake.as(viewer(A)), viewer(A), DOC_A, "OTWARTY");
    expect(view).toMatchObject({ ownerHasValidator: true, actions: ["SEND"] });
  });
});

describe("[WF-08 + WF-09] HR revert keeps working on a self-closed document", () => {
  it("HR reverts it to SZKIC and the owner closes it again", async () => {
    const fake = createFakeDb(topLevelSeed());
    await transitionDocument(fake.as(viewer(A)), viewer(A), close);
    await revertDocumentStatus(fake.as(viewer(HR)), viewer(HR), { documentId: DOC_A, from: "ZATWIERDZONY", to: "SZKIC", reason: REASON });
    expect(fake.state.documents[0]?.status).toBe("SZKIC");

    await transitionDocument(fake.as(viewer(A)), viewer(A), close);
    expect(fake.state.documents[0]?.status).toBe("ZATWIERDZONY");
    expect(fake.state.history.map((h) => `${h.fromStatus}->${h.toStatus}`)).toEqual([
      "SZKIC->ZATWIERDZONY",
      "ZATWIERDZONY->SZKIC",
      "SZKIC->ZATWIERDZONY",
    ]);
    expect(fake.state.audit.map((a) => a.action)).toEqual(["STATUS_CLOSE", "STATUS_REVERT", "STATUS_CLOSE"]);
  });

  it("never back into DO_WALIDACJI, where nobody could act on it", async () => {
    const fake = createFakeDb(topLevelSeed("ZATWIERDZONY"));
    await expectWorkflowError(
      revertDocumentStatus(fake.as(viewer(HR)), viewer(HR), {
        documentId: DOC_A,
        from: "ZATWIERDZONY",
        to: "DO_WALIDACJI",
        reason: REASON,
      }),
      "NO_VALIDATOR",
      409,
    );
    expect(fake.state.documents[0]?.status).toBe("ZATWIERDZONY");
    expect(fake.state.history).toEqual([]);
  });

  it("an owner with a validator can still be reverted into validation", async () => {
    const fake = createFakeDb(seed("ZATWIERDZONY"));
    await revertDocumentStatus(fake.as(viewer(HR)), viewer(HR), {
      documentId: DOC_A,
      from: "ZATWIERDZONY",
      to: "DO_WALIDACJI",
      reason: REASON,
    });
    expect(fake.state.documents[0]?.status).toBe("DO_WALIDACJI");
  });
});
