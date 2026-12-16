import "server-only";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { CycleStatus, DocumentStatus } from "@/generated/prisma/enums";
import {
  acceptsComment,
  availableActions,
  canValidatorEdit,
  DOCUMENT_STATUSES,
  findTransition,
  isCommentRequired,
  isDocumentStatus,
  isOwnerActor,
  isRevertAllowed,
  keepsPendingChangesAfterRevert,
  pendingChangesAllow,
  submitActionOf,
  WORKFLOW_ACTIONS,
  workflowCommentSchema,
  type PendingChangesRule,
  type Transition,
  type WorkflowAction,
} from "@/domain/document-status";
import { REVISION_KIND_OF_ACTION } from "@/domain/document-revision";
import {
  checkPackageConditions,
  countUnfinishedDrafts,
  NO_UNFINISHED_DRAFTS,
  type ClosingDocument,
  type MissingCondition,
  type UnfinishedDrafts,
} from "@/domain/closing-conditions";
import { writeAudit } from "@/server/audit";
import { buildPackageSnapshot, summarizeChangesForOwner, writeRevision } from "@/server/document-revisions";
import { flushNotifications, type DispatchOptions, type OutboxDb } from "@/server/mail/outbox";
import { enqueueWorkflowMail, type WorkflowMailOptions } from "@/server/mail/workflow-mail";
import { isDemoHrTargetAllowed } from "@/server/demo-guard";
import {
  ForbiddenError,
  NotFoundError,
  ownDocumentsWithoutValidatorWhere,
  ownDocumentsWithValidatorWhere,
  requireActiveHrAdmin,
  requireDocumentPermission,
  validatableDocumentsWhere,
  type DocumentAccess,
  type Viewer,
} from "@/server/permissions";

// Document workflow on the server (WF-01..06, WF-08 HR revert, WF-09 self-close). The rules - which transitions exist,
// who makes them, what needs a comment - live in src/domain/document-status.ts, the closing
// conditions in src/domain/closing-conditions.ts; this module enforces them.
//
// Every status change runs in ONE transaction:
//   lock the document FOR UPDATE and its cycle FOR SHARE (a concurrent goal write or second click
//   waits) -> permission module (view, then edit-as-owner or validate) -> transition table ->
//   cycle open -> pending N+1 changes (v2-12: approve refused while pending, send-to-employee only
//   with them) -> package conditions (send / close: WF-C4 only, O1) -> status update that
//   re-asserts the "from" status, the pending mark and the actor in its WHERE and clears the mark
//   -> document_status_history row -> document_revision snapshot (v2-12) -> audit row -> WF-07
//   mail rows in the notification outbox (v2-10; N1-N4 of plan v2, card v2-14).
// Who validates is decided by the permission module (live N+1 or validatorOverride, canValidate),
// never by gedp_document.validatorId, which only records who last validated. The same module says
// whether the owner HAS a validator (hasValidator): SEND needs one, CLOSE (WF-09) needs none, and
// the update's WHERE re-asserts that against the live employee row.
// The WF-07 mails are written in that transaction and SENT only after it committed, off the user's
// request (src/server/mail/outbox.ts); a send failure never touches the committed status.

const MAX_INT4 = 2_147_483_647;
export const dbIdSchema = z.number().int().min(1).max(MAX_INT4);

export const transitionInputSchema = z
  .object({ documentId: dbIdSchema, action: z.enum(WORKFLOW_ACTIONS), comment: workflowCommentSchema })
  .strict();

export type WorkflowErrorCode =
  | "INVALID_INPUT"
  | "COMMENT_REQUIRED"
  | "COMMENT_TOO_LONG"
  | "ILLEGAL_TRANSITION"
  | "CYCLE_NOT_OPEN"
  | "CONDITIONS_NOT_MET"
  | "NOT_EDITABLE"
  | "GOAL_NOT_IN_PLAN"
  | "REASON_REQUIRED"
  | "STATUS_CHANGED"
  /** SEND, or an HR revert to DO_WALIDACJI, for an owner nobody validates (WF-09): close instead. */
  | "NO_VALIDATOR"
  /** CLOSE by an owner who has a validator (N+1 or HR-set substitute): send for validation. */
  | "VALIDATION_REQUIRED"
  /** v2-12 (D2): APPROVE while N+1's changes wait to go back to the owner - send them first. */
  | "PENDING_MANAGER_CHANGES"
  /** v2-12: SEND_TO_EMPLOYEE with no change of N+1 to send. */
  | "NO_PENDING_CHANGES";

const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const INPUT_ERROR_CODES: ReadonlySet<WorkflowErrorCode> = new Set<WorkflowErrorCode>([
  "INVALID_INPUT",
  "COMMENT_REQUIRED",
  "COMMENT_TOO_LONG",
  "REASON_REQUIRED",
]);

export class WorkflowError extends Error {
  /** 400 for a bad payload; 409 when the document's state does not allow the action. */
  readonly status: typeof HTTP_BAD_REQUEST | typeof HTTP_CONFLICT;

  constructor(
    readonly code: WorkflowErrorCode,
    /** CONDITIONS_NOT_MET only: what is still missing, for the list next to the send button. */
    readonly missing: readonly MissingCondition[] = [],
  ) {
    super(`Workflow: ${code}`);
    this.name = "WorkflowError";
    this.status = INPUT_ERROR_CODES.has(code) ? HTTP_BAD_REQUEST : HTTP_CONFLICT;
  }
}

/** Parses an untrusted payload; the comment schema's own messages become error codes. */
export function parseWorkflowInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const message = parsed.error.issues[0]?.message;
  throw new WorkflowError(message === "COMMENT_TOO_LONG" ? "COMMENT_TOO_LONG" : "INVALID_INPUT");
}

// ---------------------------------------------------------------------------
// Closing conditions (WF-C1..C5)
// ---------------------------------------------------------------------------

export type ClosingReader = Pick<
  Prisma.TransactionClient,
  "cycle" | "groupGoalTemplate" | "groupGoalAck" | "performanceGoal" | "developmentGoal"
>;

/** Everything checkClosingConditions needs, read from the database (pass `tx` inside a write). */
export async function loadClosingDocument(
  db: ClosingReader,
  documentId: number,
  cycleId: number,
): Promise<ClosingDocument> {
  const [cycle, templates, acks, performanceGoals, developmentGoals] = await Promise.all([
    db.cycle.findUniqueOrThrow({
      where: { id: cycleId },
      select: {
        minPerformanceGoals: true,
        requiredWeightSum: true,
        minDevelopmentGoals: true,
        maxPerformanceGoals: true,
        maxDevelopmentGoals: true,
        minGoalWeight: true,
      },
    }),
    db.groupGoalTemplate.findMany({ where: { cycleId }, select: { id: true, type: true } }),
    db.groupGoalAck.findMany({ where: { documentId }, select: { templateId: true, hsCommitment: true } }),
    db.performanceGoal.findMany({ where: { documentId }, select: { state: true, weight: true } }),
    db.developmentGoal.findMany({ where: { documentId }, select: { state: true } }),
  ]);
  const ackByTemplate = new Map(acks.map((ack) => [ack.templateId, ack]));
  return {
    groupGoals: templates.map((template) => {
      const ack = ackByTemplate.get(template.id);
      return { type: template.type, isAcknowledged: ack !== undefined, commitment: ack?.hsCommitment ?? null };
    }),
    performanceGoals,
    developmentGoals,
    cycle,
  };
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;
export type WorkflowWriter = Pick<PrismaClient, "$transaction">;

interface LockedRow {
  documentStatus: string;
  cycleStatus: string;
  cycleId: number;
  cycleYear: number;
  hasPendingChanges: boolean;
}

/**
 * Locks the document FOR UPDATE, its cycle FOR SHARE and its owner's employee row FOR SHARE. The
 * owner's row carries who validates them (managerId, validatorOverrideId, WF-09): holding it means
 * an HR edit or a structure import of that person waits for this status change, so the permission
 * read, the SEND / CLOSE rule and the revert target check all see the row the write is made under.
 * Lock order document -> employee; the employee and import writers never lock a document after an
 * employee row, so the order cannot deadlock against them.
 */
async function lockDocument(tx: Tx, documentId: number): Promise<LockedRow | undefined> {
  // documentId is a validated int4; $queryRaw binds it as a parameter.
  const [locked] = await tx.$queryRaw<LockedRow[]>`
    SELECT d.status::text AS "documentStatus", c.status::text AS "cycleStatus", c.id AS "cycleId",
           c.year AS "cycleYear", d.pending_manager_changes AS "hasPendingChanges"
    FROM gedp_document d JOIN cycle c ON c.id = d.cycle_id JOIN employee e ON e.id = d.employee_id
    WHERE d.id = ${documentId}
    FOR UPDATE OF d FOR SHARE OF c, e`;
  return locked;
}

/**
 * OWNER actors: the document's own employee (HR's general edit right does not send or close
 * someone's plan). SEND needs a validator, CLOSE needs none (WF-09); the wrong one is refused with
 * the code that says which road applies, so a page shown before a structure change re-renders.
 */
function assertActor(transition: Transition, viewer: Viewer, access: DocumentAccess): void {
  if (!isOwnerActor(transition.actor)) {
    if (!access.permissions.validate) throw new ForbiddenError("validate", `document ${access.documentId}`);
    return;
  }
  if (access.employeeId !== viewer.id || !access.permissions.edit) {
    throw new ForbiddenError("edit", `document ${access.documentId}: owner only`);
  }
  if (transition.actor === "OWNER" && !access.ownerHasValidator) throw new WorkflowError("NO_VALIDATOR");
  if (transition.actor === "OWNER_WITHOUT_VALIDATOR" && access.ownerHasValidator) {
    throw new WorkflowError("VALIDATION_REQUIRED");
  }
}

/** The same actor rule as assertActor, as a WHERE, so the update re-asserts it under the lock. */
function actorWhere(transition: Transition, viewer: Viewer): Prisma.GedpDocumentWhereInput {
  switch (transition.actor) {
    case "OWNER":
      return ownDocumentsWithValidatorWhere(viewer);
    case "OWNER_WITHOUT_VALIDATOR":
      return ownDocumentsWithoutValidatorWhere(viewer);
    case "VALIDATOR":
      return validatableDocumentsWhere(viewer);
  }
}

/** The pending mark the update's WHERE re-asserts (v2-12), mirroring pendingChangesAllow. */
function pendingWhere(rule: PendingChangesRule): Prisma.GedpDocumentWhereInput {
  switch (rule) {
    case "REQUIRED":
      return { pendingManagerChanges: true };
    case "FORBIDDEN":
      return { pendingManagerChanges: false };
    case "ANY":
      return {};
  }
}

/**
 * Status changes that queue no WF-07 mail. CLOSE (WF-09): the owner approved their own plan, so an
 * "approved" mail to them says nothing new, and there is no validator to tell.
 */
const SILENT_ACTIONS: ReadonlySet<WorkflowAction> = new Set<WorkflowAction>(["CLOSE"]);

export interface TransitionResult {
  documentId: number;
  from: DocumentStatus;
  to: DocumentStatus;
  historyId: number;
  changedAt: Date;
}

/** Runs work after the response; the server action passes Next's `after`. */
export type ScheduleTask = (task: () => Promise<unknown>) => void;

/** Outside a request (scripts, tests): start the task now and let it finish on its own. */
const runDetached: ScheduleTask = (task) => {
  void task();
};

/** Sends the mail rows a committed status change queued, after the response (never throws). */
export function scheduleFlush(db: OutboxDb, notificationIds: readonly bigint[], options: TransitionOptions): void {
  if (notificationIds.length === 0) return;
  (options.schedule ?? runDetached)(() => flushNotifications(db, notificationIds, options.dispatch));
}

export interface TransitionOptions {
  mail?: WorkflowMailOptions;
  dispatch?: DispatchOptions;
  /**
   * Request-scoped callers MUST pass Next's `after`: the default starts the flush detached, which a
   * serverless platform may freeze with the function (the mail then waits for the cron retry).
   */
  schedule?: ScheduleTask;
}

/**
 * "Wyślij do walidacji" / "Zatwierdź" / "Zwróć do poprawy". Throws WorkflowError (400 / 409),
 * NotFoundError (missing or invisible document) or ForbiddenError (wrong actor).
 * The WF-07 mail rows commit with the status change; their send is scheduled after the commit and
 * never throws, so a mail failure cannot undo or hide the change (the cron retries it).
 */
export async function transitionDocument(
  db: WorkflowWriter & OutboxDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  const { result, notificationIds } = await commitTransition(db, viewer, input, options.mail);
  scheduleFlush(db, notificationIds, options);
  return result;
}

async function commitTransition(db: WorkflowWriter, viewer: Viewer, input: unknown, mail: WorkflowMailOptions = {}) {
  const { documentId, action, comment } = parseWorkflowInput(transitionInputSchema, input);
  // Refused before any database call: a return without a reason, and a comment on an action that
  // takes none (it would land in the history the other side reads).
  if (isCommentRequired(action) && comment === null) throw new WorkflowError("COMMENT_REQUIRED");
  if (!acceptsComment(action) && comment !== null) throw new WorkflowError("INVALID_INPUT");

  return db.$transaction(async (tx) => {
    const locked = await lockDocument(tx, documentId);
    // Missing documents fall through to the permission check, which reports them as not found.
    const access = await requireDocumentPermission(tx, viewer, documentId, "view");
    if (!isDemoHrTargetAllowed(viewer, access.employeeId)) {
      throw new ForbiddenError("edit", `document ${documentId}: demo read-only for shared company documents`);
    }
    if (!locked || !isDocumentStatus(locked.documentStatus)) throw new NotFoundError(`document ${documentId}`);

    const transition = findTransition(action, locked.documentStatus);
    if (!transition) throw new WorkflowError("ILLEGAL_TRANSITION");
    assertActor(transition, viewer, access);
    if (locked.cycleStatus !== "OTWARTY") throw new WorkflowError("CYCLE_NOT_OPEN");
    if (!pendingChangesAllow(transition.pendingChanges, locked.hasPendingChanges)) {
      throw new WorkflowError(locked.hasPendingChanges ? "PENDING_MANAGER_CHANGES" : "NO_PENDING_CHANGES");
    }

    if (transition.requiresPackageConditions) {
      const closing = checkPackageConditions(await loadClosingDocument(tx, documentId, locked.cycleId));
      if (!closing.ok) throw new WorkflowError("CONDITIONS_NOT_MET", closing.missing);
    }

    const isValidatorAction = transition.actor === "VALIDATOR";
    const { entry, snapshot } = await recordTransition(tx, viewer, {
      documentId,
      transition,
      comment,
      hadPendingChanges: locked.hasPendingChanges,
    });
    // N4 / N3: SEND_TO_EMPLOYEE and a RETURN with pending changes hand N+1's changes to the owner.
    const changes =
      isValidatorAction && locked.hasPendingChanges ? await summarizeChangesForOwner(tx, documentId, snapshot) : null;
    const result: TransitionResult = {
      documentId,
      from: transition.from,
      to: transition.to,
      historyId: entry.id,
      changedAt: entry.createdAt,
    };
    const notificationIds = SILENT_ACTIONS.has(action)
      ? []
      : await enqueueWorkflowMail(
          tx,
          {
            documentId,
            historyId: entry.id,
            employeeId: access.employeeId,
            actorId: viewer.id,
            cause: "ACTION",
            from: transition.from,
            to: transition.to,
            cycleYear: locked.cycleYear,
            comment,
            changes,
          },
          mail,
        );
    return { result, notificationIds };
  });
}

interface RecordedTransition {
  documentId: number;
  transition: Transition;
  comment: string | null;
  /** The pending N+1 mark as the lock read it (audit `before`). */
  hadPendingChanges: boolean;
  /** Extra audit fields (v2-15: which team goal triggered the change). */
  auditContext?: Record<string, unknown>;
}

/**
 * The writes of a status change, once the caller has locked the document and checked every rule:
 * the status update (which re-asserts the "from" status, the pending mark and the actor in its WHERE
 * and clears the mark), the history row, the package revision and the audit row.
 */
async function recordTransition(tx: Tx, viewer: Viewer, input: RecordedTransition) {
  const { documentId, transition, comment, hadPendingChanges } = input;
  const isValidatorAction = transition.actor === "VALIDATOR";
  // Every status change hands the package on, so nothing of N+1 is pending afterwards: SEND_TO_EMPLOYEE
  // and RETURN carry the changes to the owner, APPROVE needs none, the owner's statuses have none.
  const updated = await tx.gedpDocument.updateMany({
    where: {
      AND: [
        { id: documentId, status: transition.from },
        pendingWhere(transition.pendingChanges),
        actorWhere(transition, viewer),
      ],
    },
    data: {
      status: transition.to,
      pendingManagerChanges: false,
      ...(isValidatorAction ? { validatorId: viewer.id } : {}),
    },
  });
  // Kept so a lost update can never pass silently: with the document and its owner's row locked,
  // the status and the structure cannot change between the permission read and this write.
  if (updated.count !== 1) {
    throw new ForbiddenError(isValidatorAction ? "validate" : "edit", `document ${documentId}`);
  }

  const entry = await tx.documentStatusHistory.create({
    data: { documentId, fromStatus: transition.from, toStatus: transition.to, authorId: viewer.id, comment },
    select: { id: true, createdAt: true },
  });
  const snapshot = await buildPackageSnapshot(tx, documentId);
  const revision = await writeRevision(
    tx,
    { documentId, kind: REVISION_KIND_OF_ACTION[transition.action], authorId: viewer.id },
    snapshot,
  );
  await writeAudit(tx, {
    actorId: viewer.id,
    entity: "gedp_document",
    entityId: documentId,
    action: `STATUS_${transition.action}`,
    before: { status: transition.from, pendingManagerChanges: hadPendingChanges },
    after: {
      status: transition.to,
      comment,
      historyId: entry.id,
      revisionVersion: revision.version,
      pendingManagerChanges: false,
      ...input.auditContext,
    },
  });
  return { entry, snapshot };
}

/**
 * v2-15 (D7): a team goal N+1 added to a package in DO_WALIDACJI or ZATWIERDZONY goes back to the
 * owner at once - the same SEND_TO_EMPLOYEE writes as "Wyślij zmiany do pracownika", inside the
 * caller's transaction. The caller holds the document lock (FOR UPDATE, cycle and owner FOR SHARE),
 * has checked the validate permission and the open cycle, and has marked the change pending
 * (beginPendingChanges); the update's WHERE re-asserts all of it. Queues no mail: the team goal's
 * own N5 mail tells the owner (one mail per person, plan v2 section 3).
 */
export async function handBackChangesToEmployee(
  tx: Tx,
  viewer: Viewer,
  input: {
    documentId: number;
    from: DocumentStatus;
    /** The pending mark as the caller's lock read it, before its own change (audit `before`). */
    hadPendingChanges: boolean;
    auditContext: Record<string, unknown>;
  },
): Promise<{ historyId: number }> {
  const transition = findTransition("SEND_TO_EMPLOYEE", input.from);
  if (!transition) throw new WorkflowError("ILLEGAL_TRANSITION");
  const { entry } = await recordTransition(tx, viewer, {
    documentId: input.documentId,
    transition,
    comment: null,
    hadPendingChanges: input.hadPendingChanges,
    auditContext: input.auditContext,
  });
  return { historyId: entry.id };
}

// ---------------------------------------------------------------------------
// HR status revert (WF-08)
// ---------------------------------------------------------------------------

export const AUDIT_ACTION_REVERT = "STATUS_REVERT";

/** `from` is the status HR saw: a document that moved since is refused (STATUS_CHANGED), not reverted blind. */
export const revertInputSchema = z
  .object({
    documentId: dbIdSchema,
    from: z.enum(DOCUMENT_STATUSES),
    to: z.enum(DOCUMENT_STATUSES),
    reason: workflowCommentSchema,
  })
  .strict();

/**
 * "Cofnij status" (WF-08): HR moves a document back to an earlier status with a required reason.
 * HR only, re-checked against the live row inside the transaction. Same transaction shape as
 * transitionDocument: lock -> HR -> visibility -> status still `from` -> cycle open -> update that
 * re-asserts `from` -> history row (reason as its comment) -> audit row -> N6 mail rows to the owner
 * and their validators (v2-14), sent after the commit like the WF-07 ones. Goals are not touched, and
 * validatorId keeps recording who last validated. No revision: the package itself does not change.
 * v2-12 (D2): N+1's unsent changes stay pending on the way back to DO_WALIDACJI (N+1 still may not
 * approve them); in a status the owner edits, the owner sees them anyway and the mark is cleared.
 * [ZAŁ] Only in an open cycle, like every other status change (a closed year stays as it was).
 */
export async function revertDocumentStatus(
  db: WorkflowWriter & OutboxDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  // Refused before reading the payload or the database: the session already says this is not HR.
  if (!viewer.isHrAdmin) throw new ForbiddenError("edit", "status revert: HR only");
  const { documentId, from, to, reason } = parseWorkflowInput(revertInputSchema, input);
  if (reason === null) throw new WorkflowError("REASON_REQUIRED");
  // The widest table first (no database needed); the owner's validator is checked under the lock.
  if (!isRevertAllowed(from, to, true)) throw new WorkflowError("ILLEGAL_TRANSITION");

  const { result, notificationIds } = await db.$transaction(async (tx) => {
    const locked = await lockDocument(tx, documentId);
    await requireActiveHrAdmin(tx, viewer);
    const access = await requireDocumentPermission(tx, viewer, documentId, "view");
    if (!isDemoHrTargetAllowed(viewer, access.employeeId)) {
      throw new ForbiddenError("edit", `document ${documentId}: demo read-only for shared company documents`);
    }
    if (!locked || !isDocumentStatus(locked.documentStatus)) throw new NotFoundError(`document ${documentId}`);
    if (locked.documentStatus !== from) throw new WorkflowError("STATUS_CHANGED");
    if (locked.cycleStatus !== "OTWARTY") throw new WorkflowError("CYCLE_NOT_OPEN");
    // WF-09: nobody would ever act on it in DO_WALIDACJI - it goes back to ZWROCONY or SZKIC instead.
    if (!isRevertAllowed(from, to, access.ownerHasValidator)) throw new WorkflowError("NO_VALIDATOR");

    const keepsPending = keepsPendingChangesAfterRevert(to);
    const updated = await tx.gedpDocument.updateMany({
      where: { id: documentId, status: from },
      data: { status: to, ...(keepsPending ? {} : { pendingManagerChanges: false }) },
    });
    // Cannot happen under the row lock; kept so a lost update can never pass silently.
    if (updated.count !== 1) throw new WorkflowError("STATUS_CHANGED");

    const entry = await tx.documentStatusHistory.create({
      data: { documentId, fromStatus: from, toStatus: to, authorId: viewer.id, comment: reason },
      select: { id: true, createdAt: true },
    });
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "gedp_document",
      entityId: documentId,
      action: AUDIT_ACTION_REVERT,
      before: { status: from, pendingManagerChanges: locked.hasPendingChanges },
      after: { status: to, reason, historyId: entry.id, pendingManagerChanges: keepsPending && locked.hasPendingChanges },
    });
    const notificationIds = await enqueueWorkflowMail(
      tx,
      {
        documentId,
        historyId: entry.id,
        employeeId: access.employeeId,
        actorId: viewer.id,
        cause: "HR_REVERT",
        from,
        to,
        cycleYear: locked.cycleYear,
        comment: reason,
        changes: null,
      },
      options.mail,
    );
    const reverted: TransitionResult = { documentId, from, to, historyId: entry.id, changedAt: entry.createdAt };
    return { result: reverted, notificationIds };
  });
  scheduleFlush(db, notificationIds, options);
  return result;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type WorkflowReader = Pick<PrismaClient, "employee" | "gedpDocument" | "documentStatusHistory"> & ClosingReader;

export interface StatusHistoryEntry {
  id: number;
  fromStatus: DocumentStatus | null;
  toStatus: DocumentStatus;
  authorName: string;
  comment: string | null;
  createdAt: Date;
}

export interface DocumentWorkflowView {
  documentId: number;
  status: DocumentStatus;
  isOwner: boolean;
  /** WF-09: someone (N+1 or HR-set substitute) validates the owner; false = the owner closes alone. */
  ownerHasValidator: boolean;
  /** Buttons for this viewer right now (empty in a read-only cycle). */
  actions: WorkflowAction[];
  /** Only when the viewer can send or close: unmet package conditions (WF-C4, O1), in slide order. */
  missing: MissingCondition[];
  /** Only when the viewer can send or close: performance drafts that it would lock unfinished (zero otherwise). */
  unfinishedDrafts: UnfinishedDrafts;
  /**
   * v2-12, validator only: N+1 changed performance goals that have not gone to the owner yet, so
   * "Zatwierdź" is off and "Wyślij zmiany do pracownika" on. Always false for anyone else: the
   * owner must not learn of N+1's unsent draft (D5).
   */
  hasPendingManagerChanges: boolean;
  /** WF-04 / v2-12: the viewer validates this document and may change its performance goals now. */
  canValidatorEditPerformanceGoals: boolean;
  /** O1: the viewer validates this document and may change its development goals now (applied at once). */
  canValidatorEditDevelopmentGoals: boolean;
  /** Oldest first. */
  history: StatusHistoryEntry[];
}

/** Status, buttons, missing conditions and history of a document the viewer may see. */
export async function loadDocumentWorkflow(
  db: WorkflowReader,
  viewer: Viewer,
  documentId: number,
  cycleStatus: CycleStatus,
): Promise<DocumentWorkflowView> {
  const access = await requireDocumentPermission(db, viewer, documentId, "view");
  const isOwner = access.employeeId === viewer.id;
  const isCycleOpen = cycleStatus === "OTWARTY";
  const actions = isCycleOpen
    ? availableActions(
        access.status,
        { isOwner, isValidator: access.permissions.validate, ownerHasValidator: access.ownerHasValidator },
        access.pendingManagerChanges,
      )
    : [];
  const [history, sendCheck] = await Promise.all([
    loadStatusHistory(db, documentId),
    submitActionOf(actions) !== null
      ? loadClosingDocument(db, documentId, access.cycleId).then((document) => ({
          missing: checkPackageConditions(document).missing,
          unfinishedDrafts: countUnfinishedDrafts(document),
        }))
      : Promise.resolve({ missing: [], unfinishedDrafts: NO_UNFINISHED_DRAFTS }),
  ]);
  return {
    documentId,
    status: access.status,
    isOwner,
    ownerHasValidator: access.ownerHasValidator,
    actions,
    missing: sendCheck.missing,
    unfinishedDrafts: sendCheck.unfinishedDrafts,
    hasPendingManagerChanges: access.permissions.validate && access.pendingManagerChanges,
    canValidatorEditPerformanceGoals:
      access.permissions.validate && canValidatorEdit("PERFORMANCE", access.status, isCycleOpen),
    canValidatorEditDevelopmentGoals:
      access.permissions.validate && canValidatorEdit("DEVELOPMENT", access.status, isCycleOpen),
    history,
  };
}

/**
 * WF-06: every status change of a document, oldest first, with its author's name. No access check:
 * callers run requireDocumentPermission first (loadDocumentWorkflow, the v2-18 document page).
 */
export async function loadStatusHistory(
  db: Pick<PrismaClient, "documentStatusHistory">,
  documentId: number,
): Promise<StatusHistoryEntry[]> {
  const rows = await db.documentStatusHistory.findMany({
    where: { documentId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      fromStatus: true,
      toStatus: true,
      comment: true,
      createdAt: true,
      author: { select: { firstName: true, lastName: true } },
    },
  });
  return rows.map(({ author, ...row }) => ({ ...row, authorName: `${author.firstName} ${author.lastName}` }));
}

export interface DocumentToValidate {
  documentId: number;
  employeeName: string;
  position: string | null;
  department: string | null;
  /** Last change of the document (the send, unless it was touched since). */
  updatedAt: Date;
}

/** Upper bound for one validator's inbox; N+1 teams are far smaller. */
const INBOX_LIMIT = 500;

/** "Dokumenty do walidacji": documents of the cycle waiting for this viewer, oldest first. */
export async function listDocumentsToValidate(
  db: Pick<PrismaClient, "gedpDocument">,
  viewer: Viewer,
  cycleId: number,
): Promise<DocumentToValidate[]> {
  const rows = await db.gedpDocument.findMany({
    where: validatableDocumentsWhere(viewer, { cycleId, status: "DO_WALIDACJI" }),
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: INBOX_LIMIT,
    select: {
      id: true,
      updatedAt: true,
      employee: { select: { firstName: true, lastName: true, position: true, department: true } },
    },
  });
  return rows.map(({ id, updatedAt, employee }) => ({
    documentId: id,
    employeeName: `${employee.firstName} ${employee.lastName}`,
    position: employee.position,
    department: employee.department,
    updatedAt,
  }));
}

export interface ValidationInboxSummary {
  count: number;
  /** Most recent change among the waiting documents; null when there are none. */
  lastUpdatedAt: Date | null;
}

/** Count for the "Dokumenty do walidacji" home task, for the cycle year picked in the header. */
export async function summarizeDocumentsToValidate(
  db: Pick<PrismaClient, "gedpDocument">,
  viewer: Viewer,
  cycleYear: number,
): Promise<ValidationInboxSummary> {
  const result = await db.gedpDocument.aggregate({
    where: validatableDocumentsWhere(viewer, { cycle: { year: cycleYear }, status: "DO_WALIDACJI" }),
    _count: { _all: true },
    _max: { updatedAt: true },
  });
  return { count: result._count._all, lastUpdatedAt: result._max.updatedAt };
}
