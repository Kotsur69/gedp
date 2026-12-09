import { z } from "zod";

// GEDP document workflow (WF-01..03, WF-05, WF-06, WF-09): the ONE place that says which status
// changes exist, who may make them and what each status still lets the owner edit. Pure and
// client-safe: the server (src/server/workflow.ts) enforces it, the UI only mirrors it.
//
//   SZKIC ──(owner: SEND)──> DO_WALIDACJI ──(validator: APPROVE)──> ZATWIERDZONY
//   ZWROCONY ──(owner: SEND)──┘     └──(validator: RETURN + comment)──> ZWROCONY
//
//   SZKIC / ZWROCONY ──(owner without a validator: CLOSE)──> ZATWIERDZONY        (WF-09, Q-05)
//
// Whether the owner HAS a validator (N+1 or the HR-set substitute) is decided by the permission
// module (src/server/permissions.ts, hasValidator) against the live structure; this file only says
// that SEND needs one and CLOSE needs none. [ZAŁ] An HR-set substitute validator outranks
// "nobody above": with one, the normal SEND road applies (to be confirmed with HR).
// [ZAŁ] One-step N+1 validation until Q-02 answers. A second step (e.g. N+2) is one more status
// plus rows in TRANSITIONS; nothing else in this file has to change.
// [ZAŁ] Q-13: after approval only goal progress may change, no new goals.

/** Mirrors the Prisma enum DocumentStatus (kept literal so client bundles never import Prisma). */
export const DOCUMENT_STATUSES = ["SZKIC", "DO_WALIDACJI", "ZWROCONY", "ZATWIERDZONY"] as const;
export type DocumentStatusValue = (typeof DOCUMENT_STATUSES)[number];

/** Narrows text read from the database (e.g. `status::text` in a raw query). */
export function isDocumentStatus(value: string): value is DocumentStatusValue {
  return (DOCUMENT_STATUSES as readonly string[]).includes(value);
}

export const WORKFLOW_ACTIONS = ["SEND", "APPROVE", "RETURN", "CLOSE"] as const;
export type WorkflowAction = (typeof WORKFLOW_ACTIONS)[number];

/**
 * OWNER = the employee whose document it is, while someone validates it;
 * OWNER_WITHOUT_VALIDATOR = the same employee when nobody does (no manager, no HR-set substitute:
 * WF-09, Q-05), who closes the document alone; VALIDATOR = N+1 or the HR-set override (canValidate).
 */
export type WorkflowActor = "OWNER" | "OWNER_WITHOUT_VALIDATOR" | "VALIDATOR";

export interface Transition {
  readonly action: WorkflowAction;
  readonly from: DocumentStatusValue;
  readonly to: DocumentStatusValue;
  readonly actor: WorkflowActor;
  /** WF-03: a return must say why. */
  readonly isCommentRequired: boolean;
  /** WF-C1..C5 must all pass (closing-conditions.ts), re-checked on the server inside the transaction. */
  readonly requiresClosingConditions: boolean;
}

export const TRANSITIONS: readonly Transition[] = Object.freeze([
  { action: "SEND", from: "SZKIC", to: "DO_WALIDACJI", actor: "OWNER", isCommentRequired: false, requiresClosingConditions: true },
  { action: "SEND", from: "ZWROCONY", to: "DO_WALIDACJI", actor: "OWNER", isCommentRequired: false, requiresClosingConditions: true },
  { action: "APPROVE", from: "DO_WALIDACJI", to: "ZATWIERDZONY", actor: "VALIDATOR", isCommentRequired: false, requiresClosingConditions: false },
  { action: "RETURN", from: "DO_WALIDACJI", to: "ZWROCONY", actor: "VALIDATOR", isCommentRequired: true, requiresClosingConditions: false },
  // WF-09 (Q-05, 2.12.2026): nobody above the owner, so no validation - the owner closes the plan.
  { action: "CLOSE", from: "SZKIC", to: "ZATWIERDZONY", actor: "OWNER_WITHOUT_VALIDATOR", isCommentRequired: false, requiresClosingConditions: true },
  { action: "CLOSE", from: "ZWROCONY", to: "ZATWIERDZONY", actor: "OWNER_WITHOUT_VALIDATOR", isCommentRequired: false, requiresClosingConditions: true },
]);

/** The transition `action` triggers from `from`, or null when it is not allowed from there. */
export function findTransition(action: WorkflowAction, from: DocumentStatusValue): Transition | null {
  return TRANSITIONS.find((t) => t.action === action && t.from === from) ?? null;
}

export function isCommentRequired(action: WorkflowAction): boolean {
  return TRANSITIONS.some((t) => t.action === action && t.isCommentRequired);
}

export function isOwnerActor(actor: WorkflowActor): boolean {
  return actor !== "VALIDATOR";
}

export interface WorkflowRoles {
  isOwner: boolean;
  isValidator: boolean;
  /** The document's owner has a validator right now (permissions.ts hasValidator). */
  ownerHasValidator: boolean;
}

function playsActor(actor: WorkflowActor, roles: WorkflowRoles): boolean {
  switch (actor) {
    case "OWNER":
      return roles.isOwner && roles.ownerHasValidator;
    case "OWNER_WITHOUT_VALIDATOR":
      return roles.isOwner && !roles.ownerHasValidator;
    case "VALIDATOR":
      return roles.isValidator;
  }
}

/** Actions the viewer could take on a document in `status` (buttons). The server re-checks all. */
export function availableActions(status: DocumentStatusValue, roles: WorkflowRoles): WorkflowAction[] {
  return TRANSITIONS.filter((t) => t.from === status && playsActor(t.actor, roles)).map((t) => t.action);
}

/** The owner's way out of an editable document: send for validation, or close it without one. */
export type SubmitAction = Extract<WorkflowAction, "SEND" | "CLOSE">;

/** The submit action among the viewer's buttons, or null (at most one: they exclude each other). */
export function submitActionOf(actions: readonly WorkflowAction[]): SubmitAction | null {
  return actions.find((action): action is SubmitAction => action === "SEND" || action === "CLOSE") ?? null;
}

// ---------------------------------------------------------------------------
// HR status revert (WF-08)
// ---------------------------------------------------------------------------

/**
 * WF-08: HR may move a document back to any EARLIER status, with a reason. "Earlier" follows the
 * road a document travels: SZKIC -> ZWROCONY (sent and sent back) -> DO_WALIDACJI -> ZATWIERDZONY.
 * Never forward: HR does not send or approve someone's plan through a revert (Q-05).
 */
export const REVERT_TARGETS: Readonly<Record<DocumentStatusValue, readonly DocumentStatusValue[]>> = Object.freeze({
  SZKIC: [],
  ZWROCONY: ["SZKIC"],
  DO_WALIDACJI: ["ZWROCONY", "SZKIC"],
  ZATWIERDZONY: ["DO_WALIDACJI", "ZWROCONY", "SZKIC"],
});

/**
 * Statuses HR may revert a document in `from` to, nearest first. Without a validator (WF-09) the
 * document never waits for validation: nobody could act on it there, so DO_WALIDACJI is left out
 * and a self-closed document goes back to ZWROCONY or SZKIC, from where the owner closes it again.
 */
export function revertTargets(from: DocumentStatusValue, ownerHasValidator: boolean): readonly DocumentStatusValue[] {
  return ownerHasValidator ? REVERT_TARGETS[from] : REVERT_TARGETS[from].filter((to) => to !== "DO_WALIDACJI");
}

export function isRevertAllowed(from: DocumentStatusValue, to: DocumentStatusValue, ownerHasValidator: boolean): boolean {
  return revertTargets(from, ownerHasValidator).includes(to);
}

// ---------------------------------------------------------------------------
// Edit locks (WF-02, WF-05)
// ---------------------------------------------------------------------------

/** FULL: goals can be added and changed. PROGRESS_ONLY: only a goal's progress. NONE: view only. */
export type GoalEditScope = "FULL" | "PROGRESS_ONLY" | "NONE";

const EDIT_SCOPE: Readonly<Record<DocumentStatusValue, GoalEditScope>> = {
  SZKIC: "FULL",
  // [ZAŁ] A returned document counts as not sent: the owner corrects it.
  ZWROCONY: "FULL",
  DO_WALIDACJI: "NONE",
  ZATWIERDZONY: "PROGRESS_ONLY",
};

/** What the owner may edit; anything but an open cycle is view only. */
export function goalEditScope(status: DocumentStatusValue, isCycleOpen: boolean): GoalEditScope {
  return isCycleOpen ? EDIT_SCOPE[status] : "NONE";
}

/**
 * WF-04: while the document waits for validation, its validator (never the owner) may change the
 * employee's goals; each change marks the goal "Zmieniony przez N+1". Nothing else is editable.
 */
export function canValidatorEditGoals(status: DocumentStatusValue, isCycleOpen: boolean): boolean {
  return isCycleOpen && status === "DO_WALIDACJI";
}

/** Statuses in which the owner may still add and change goals. */
export const EDITABLE_DOCUMENT_STATUSES: readonly DocumentStatusValue[] = Object.freeze(
  DOCUMENT_STATUSES.filter((status) => EDIT_SCOPE[status] === "FULL"),
);

// ---------------------------------------------------------------------------
// Comment (WF-03, WF-06)
// ---------------------------------------------------------------------------

export const WORKFLOW_COMMENT_MAX_LENGTH = 2000;

/** Trimmed; blank or missing becomes null. NUL is refused (Postgres text cannot store it). */
export const workflowCommentSchema = z
  .string()
  .trim()
  .max(WORKFLOW_COMMENT_MAX_LENGTH, "COMMENT_TOO_LONG")
  .refine((value) => !value.includes("\u0000"), "INVALID_INPUT")
  .nullish()
  .transform((value) => (value ? value : null));
