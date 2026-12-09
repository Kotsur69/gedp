import { z } from "zod";

// GEDP document workflow (WF-01..03, WF-05, WF-06, WF-09, workflow v2 of plan v2): the ONE place
// that says which status changes exist, who may make them and what each status still lets each side
// edit. Pure and client-safe: the server (src/server/workflow.ts) enforces it, the UI only mirrors it.
//
// O1 (Mati, 9.12.2026): the status is the status of the PACKAGE - the performance goals only. The
// owner sends them, N+1 approves them, and only they lock. Development goals and Group goals are
// outside the package: editable by the owner in every status of an open cycle, and N+1's changes to
// development goals apply at once (no "Send to employee").
//
//   SZKIC / ZWROCONY / ZMIENIONY_PRZEZ_N1 ──(owner: SEND)──> DO_WALIDACJI ──(validator: APPROVE)──> ZATWIERDZONY
//   DO_WALIDACJI ──(validator: RETURN + comment)──> ZWROCONY
//   DO_WALIDACJI / ZATWIERDZONY ──(validator: SEND_TO_EMPLOYEE, optional comment)──> ZMIENIONY_PRZEZ_N1
//   SZKIC / ZWROCONY / ZMIENIONY_PRZEZ_N1 ──(owner without a validator: CLOSE)──> ZATWIERDZONY  (WF-09)
//
// Pending N+1 changes (v2-12, D2): N+1 edits performance goals in DO_WALIDACJI and ZATWIERDZONY;
// each edit marks the document (gedp_document.pending_manager_changes). A package N+1 changed always
// goes back to the owner: APPROVE is refused while changes are pending, SEND_TO_EMPLOYEE needs them.
// Every status change clears the mark; an HR revert keeps it only on the way back to DO_WALIDACJI.
// O2 (Mati, 9.12.2026): N+1 sends changes back at any weight total; the owner's re-send needs 100%.
//
// Whether the owner HAS a validator (N+1 or the HR-set substitute) is decided by the permission
// module (src/server/permissions.ts, hasValidator) against the live structure; this file only says
// that SEND needs one and CLOSE needs none. [ZAŁ] An HR-set substitute validator outranks
// "nobody above": with one, the normal SEND road applies (to be confirmed with HR).
// [ZAŁ] One-step N+1 validation until Q-02 answers. A second step (e.g. N+2) is one more status
// plus rows in TRANSITIONS; nothing else in this file has to change.
// [ZAŁ] Q-13: after approval the owner changes only performance goal progress, no new goals.

/** Mirrors the Prisma enum DocumentStatus (kept literal so client bundles never import Prisma). */
export const DOCUMENT_STATUSES = ["SZKIC", "DO_WALIDACJI", "ZWROCONY", "ZMIENIONY_PRZEZ_N1", "ZATWIERDZONY"] as const;
export type DocumentStatusValue = (typeof DOCUMENT_STATUSES)[number];

/** Narrows text read from the database (e.g. `status::text` in a raw query). */
export function isDocumentStatus(value: string): value is DocumentStatusValue {
  return (DOCUMENT_STATUSES as readonly string[]).includes(value);
}

export const WORKFLOW_ACTIONS = ["SEND", "APPROVE", "RETURN", "SEND_TO_EMPLOYEE", "CLOSE"] as const;
export type WorkflowAction = (typeof WORKFLOW_ACTIONS)[number];

/**
 * OWNER = the employee whose document it is, while someone validates it;
 * OWNER_WITHOUT_VALIDATOR = the same employee when nobody does (no manager, no HR-set substitute:
 * WF-09, Q-05), who closes the document alone; VALIDATOR = N+1 or the HR-set override (canValidate).
 */
export type WorkflowActor = "OWNER" | "OWNER_WITHOUT_VALIDATOR" | "VALIDATOR";

/** REQUIRED: the action must carry a comment (WF-03 return); OPTIONAL: it may; NONE: it may not. */
export type CommentRule = "REQUIRED" | "OPTIONAL" | "NONE";

/** What the transition needs of the document's pending N+1 changes (v2-12, D2). */
export type PendingChangesRule = "REQUIRED" | "FORBIDDEN" | "ANY";

export interface Transition {
  readonly action: WorkflowAction;
  readonly from: DocumentStatusValue;
  readonly to: DocumentStatusValue;
  readonly actor: WorkflowActor;
  readonly comment: CommentRule;
  /** The package conditions (WF-C4, closing-conditions.ts) must pass, re-checked inside the transaction. */
  readonly requiresPackageConditions: boolean;
  readonly pendingChanges: PendingChangesRule;
}

type TransitionRules = Partial<Pick<Transition, "comment" | "requiresPackageConditions" | "pendingChanges">>;

function transition(
  action: WorkflowAction,
  from: DocumentStatusValue,
  to: DocumentStatusValue,
  actor: WorkflowActor,
  rules: TransitionRules = {},
): Transition {
  return { action, from, to, actor, comment: "NONE", requiresPackageConditions: false, pendingChanges: "ANY", ...rules };
}

const OWNER_SUBMIT: TransitionRules = { requiresPackageConditions: true };
// O2 (Mati, 9.12.2026): no weight check - the owner reaches 100% before re-sending.
const CHANGES_TO_OWNER: TransitionRules = { comment: "OPTIONAL", pendingChanges: "REQUIRED" };

export const TRANSITIONS: readonly Transition[] = Object.freeze([
  transition("SEND", "SZKIC", "DO_WALIDACJI", "OWNER", OWNER_SUBMIT),
  transition("SEND", "ZWROCONY", "DO_WALIDACJI", "OWNER", OWNER_SUBMIT),
  transition("SEND", "ZMIENIONY_PRZEZ_N1", "DO_WALIDACJI", "OWNER", OWNER_SUBMIT),
  // D2: a package N+1 changed is never approved by N+1 - it goes back to the owner first.
  transition("APPROVE", "DO_WALIDACJI", "ZATWIERDZONY", "VALIDATOR", { pendingChanges: "FORBIDDEN" }),
  transition("RETURN", "DO_WALIDACJI", "ZWROCONY", "VALIDATOR", { comment: "REQUIRED" }),
  // v2-12: N+1's batched edits go to the owner in one step, also mid-year (D5).
  transition("SEND_TO_EMPLOYEE", "DO_WALIDACJI", "ZMIENIONY_PRZEZ_N1", "VALIDATOR", CHANGES_TO_OWNER),
  transition("SEND_TO_EMPLOYEE", "ZATWIERDZONY", "ZMIENIONY_PRZEZ_N1", "VALIDATOR", CHANGES_TO_OWNER),
  // WF-09 (Q-05, 2.12.2026): nobody above the owner, so no validation - the owner closes the plan.
  // From ZMIENIONY_PRZEZ_N1 too: the owner may have lost their last validator after N+1 sent changes.
  transition("CLOSE", "SZKIC", "ZATWIERDZONY", "OWNER_WITHOUT_VALIDATOR", OWNER_SUBMIT),
  transition("CLOSE", "ZWROCONY", "ZATWIERDZONY", "OWNER_WITHOUT_VALIDATOR", OWNER_SUBMIT),
  transition("CLOSE", "ZMIENIONY_PRZEZ_N1", "ZATWIERDZONY", "OWNER_WITHOUT_VALIDATOR", OWNER_SUBMIT),
]);

/** The transition `action` triggers from `from`, or null when it is not allowed from there. */
export function findTransition(action: WorkflowAction, from: DocumentStatusValue): Transition | null {
  return TRANSITIONS.find((t) => t.action === action && t.from === from) ?? null;
}

const commentRulesOf = (action: WorkflowAction): CommentRule[] =>
  TRANSITIONS.filter((t) => t.action === action).map((t) => t.comment);

export function isCommentRequired(action: WorkflowAction): boolean {
  return commentRulesOf(action).includes("REQUIRED");
}

/** The action may carry a comment (required or optional); one that takes none must not get one. */
export function acceptsComment(action: WorkflowAction): boolean {
  return commentRulesOf(action).some((rule) => rule !== "NONE");
}

/** Does `rule` let the transition run on a document with (or without) pending N+1 changes? */
export function pendingChangesAllow(rule: PendingChangesRule, hasPendingChanges: boolean): boolean {
  switch (rule) {
    case "REQUIRED":
      return hasPendingChanges;
    case "FORBIDDEN":
      return !hasPendingChanges;
    case "ANY":
      return true;
  }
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
export function availableActions(
  status: DocumentStatusValue,
  roles: WorkflowRoles,
  hasPendingChanges: boolean,
): WorkflowAction[] {
  return TRANSITIONS.filter(
    (t) => t.from === status && playsActor(t.actor, roles) && pendingChangesAllow(t.pendingChanges, hasPendingChanges),
  ).map((t) => t.action);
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
 * road a document travels: SZKIC -> ZWROCONY / ZMIENIONY_PRZEZ_N1 (sent and back with the owner)
 * -> DO_WALIDACJI -> ZATWIERDZONY. Never forward: HR does not send or approve someone's plan through
 * a revert (Q-05), and never INTO ZMIENIONY_PRZEZ_N1: HR does not make N+1's changes.
 */
export const REVERT_TARGETS: Readonly<Record<DocumentStatusValue, readonly DocumentStatusValue[]>> = Object.freeze({
  SZKIC: [],
  ZWROCONY: ["SZKIC"],
  ZMIENIONY_PRZEZ_N1: ["SZKIC"],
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

/**
 * D2 through an HR revert: back in DO_WALIDACJI, N+1's unsent changes stay pending (N+1 still may
 * not approve them); in a status the owner edits, the owner sees them anyway, so the mark goes.
 */
export function keepsPendingChangesAfterRevert(to: DocumentStatusValue): boolean {
  return to === "DO_WALIDACJI";
}

// ---------------------------------------------------------------------------
// Edit locks (WF-02, WF-05, O1)
// ---------------------------------------------------------------------------

/** The three parts of a document; only PERFORMANCE is in the package the status describes (O1). */
export type DocumentPart = "GROUP" | "PERFORMANCE" | "DEVELOPMENT";

/** FULL: goals can be added and changed. PROGRESS_ONLY: only a goal's progress. NONE: view only. */
export type GoalEditScope = "FULL" | "PROGRESS_ONLY" | "NONE";

/** What the owner may do with the package (performance goals) in each status of an open cycle. */
const PACKAGE_EDIT_SCOPE: Readonly<Record<DocumentStatusValue, GoalEditScope>> = {
  SZKIC: "FULL",
  // [ZAŁ] A returned document counts as not sent: the owner corrects it.
  ZWROCONY: "FULL",
  DO_WALIDACJI: "NONE",
  // v2-12: N+1's changes are back with the owner, who edits more or re-sends as is.
  ZMIENIONY_PRZEZ_N1: "FULL",
  ZATWIERDZONY: "PROGRESS_ONLY",
};

/** Statuses in which N+1 edits the package; their edits stay pending until SEND_TO_EMPLOYEE. */
const VALIDATOR_PACKAGE_STATUSES: readonly DocumentStatusValue[] = ["DO_WALIDACJI", "ZATWIERDZONY"];

/** What the owner may edit in `part`; anything but an open cycle is view only. */
export function editScope(part: DocumentPart, status: DocumentStatusValue, isCycleOpen: boolean): GoalEditScope {
  if (!isCycleOpen) return "NONE";
  return part === "PERFORMANCE" ? PACKAGE_EDIT_SCOPE[status] : "FULL";
}

/**
 * WF-04 / v2-12: may the document's validator (never the owner) change goals of `part` now?
 * Performance goals in DO_WALIDACJI and ZATWIERDZONY (marked "Zmieniony przez N+1" and pending);
 * development goals in every status (O1, applied at once); Group goals never (the owner's own
 * acknowledgements).
 */
export function canValidatorEdit(part: DocumentPart, status: DocumentStatusValue, isCycleOpen: boolean): boolean {
  if (!isCycleOpen) return false;
  switch (part) {
    case "PERFORMANCE":
      return VALIDATOR_PACKAGE_STATUSES.includes(status);
    case "DEVELOPMENT":
      return true;
    case "GROUP":
      return false;
  }
}

/**
 * D5: while N+1 has unsent changes, the owner keeps seeing the package as it was before them - the
 * last approved version of an approved document, and (Mati, 9.12.2026, v2-13) the version they sent
 * of a document in validation - until N+1 sends the changes (SEND_TO_EMPLOYEE) or returns it.
 */
export function ownerSeesVersionBeforeChanges(status: DocumentStatusValue, hasPendingChanges: boolean): boolean {
  return hasPendingChanges && VALIDATOR_PACKAGE_STATUSES.includes(status);
}

/** Statuses in which the owner may still add and change performance goals. */
export const PACKAGE_EDITABLE_STATUSES: readonly DocumentStatusValue[] = Object.freeze(
  DOCUMENT_STATUSES.filter((status) => PACKAGE_EDIT_SCOPE[status] === "FULL"),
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
