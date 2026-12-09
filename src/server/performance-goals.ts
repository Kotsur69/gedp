import "server-only";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  DEFAULT_TARGET_TYPE_CODE,
  GOAL_SAVE_REQUESTS,
  issueFields,
  goalIssues,
  isPlanFull,
  performanceGoalSchema,
  progressToPercent,
  type GoalField,
  type GoalFieldIssue,
  type GoalInputErrorCode,
  type GoalSaveMode,
  type GoalDraftReason,
  type GoalSaveRequest,
  type CycleGoalLimits,
  type PerformanceGoalContext,
  type PerformanceGoalData,
  type PerformanceGoalState,
  type TargetTypeOption,
} from "@/domain/performance-goal";
import {
  HR_CORRECTION_AUDIT_ACTION,
  parseHrCorrectionReason,
  type HrCorrectionReasonErrorCode,
} from "@/domain/hr-correction";
import { writeAudit } from "@/server/audit";
import {
  fromIsoDate,
  lockHrGoalDocument,
  lockOwnGoalDocument,
  lockValidatorGoalDocument,
  MANAGER_UPDATE_AUDIT_ACTION,
  type LockedGoalDocument,
  type ValidatorLockedGoalDocument,
} from "@/server/goal-document";
import { ownerSeesVersionBeforeChanges } from "@/domain/document-status";
import { beginPendingChanges, requireOwnerVersion, wasGoalEverApproved } from "@/server/document-revisions";
import {
  auditRecord,
  goalSelect,
  goalSnapshot,
  targetTypeOptionSelect,
  targetTypeOrder,
  toView,
  type GoalRow,
  type PerformanceGoalView,
} from "@/server/performance-goal-view";
import { ForbiddenError, NotFoundError, type Viewer } from "@/server/permissions";

// Goal Centre, Part 2: server operations on performance goals (G2-10..26).
//
// Every write: shared zod schema (src/domain/performance-goal.ts) -> transaction that locks the
// document row -> permission module (edit + owner only) -> cycle open and document not sent ->
// write -> audit row in the same transaction.
//
// - create / update: DRAFT keeps the goal SZKIC (partial data), PLAN validates every field and sets
//   W_PLANIE ("Dodaj do planu"). v2-05: PLAN refuses a weight below the cycle's minimum
//   (WEIGHT_BELOW_MIN), and a goal entering the plan is refused once the plan holds the cycle's
//   maximum (GOALS_MAX_REACHED). Both read the cycle row the document lock holds FOR SHARE.
//   AUTO (v2-08, the form's single "Zapisz i zamknij") picks PLAN when that would pass, else DRAFT.
// - delete: only while the document has never been sent (G2-25). Once sent, N+1 has seen the plan,
//   so a goal can only be cancelled. v2-12: a goal that was in any APPROVED revision (e.g. of a
//   self-closed document HR reverted) is never hard-deleted - deleting it cancels it.
// - cancel ("Anuluj cel"): only after the document has been sent; the goal stays as ANULOWANY.
//
// Who: owner only, like Part 1. HR's general "edit" right does not extend to writing someone's
// goals. When: cycle OTWARTY and the package with the owner (SZKIC, ZWROCONY, ZMIENIONY_PRZEZ_N1).
// Both are re-asserted inside the transaction with the document row locked FOR UPDATE.
//
// WF-04 / v2-12 (the *AsValidator writers): while the document is DO_WALIDACJI or ZATWIERDZONY, its
// validator (the permission module's `validate`) may add a goal, change a goal's content or cancel
// a goal. Each such goal gets changedByManager = true ("Zmieniony przez N+1", counted in the section
// and top-bar counters), the audit row keeps the previous and the new values, and the document is
// marked as having pending changes (document-revisions.ts beginPendingChanges, D2): N+1 can no longer
// approve it and sends the changes to the owner instead. O2: N+1's edits need no 100% weight total.
// The flag stays after approve / return, so the employee sees which goals N+1 changed.
// D5: while a document has pending changes, its owner reads their last SENT / APPROVED revision.
//
// HR-07 (correctPerformanceGoalAsHr): an active HR admin corrects the content of any goal of any
// document (any status, any cycle) with a required reason, kept in the audit row. Same content-only
// path as WF-04, without the "Zmieniony przez N+1" flag.

const MAX_INT4 = 2_147_483_647;
/** [ZAŁ] Upper bound per document (Q-03 asks HR for the real maximum); counts cancelled goals too. */
export const MAX_GOALS_PER_DOCUMENT = 50;
const dbIdSchema = z.number().int().min(1).max(MAX_INT4);
const saveModeSchema = z.enum(GOAL_SAVE_REQUESTS);

export const createGoalInputSchema = z
  .object({ documentId: dbIdSchema, mode: saveModeSchema, goal: z.unknown() })
  .strict();
export const updateGoalInputSchema = z.object({ goalId: dbIdSchema, mode: saveModeSchema, goal: z.unknown() }).strict();
export const goalIdInputSchema = z.object({ goalId: dbIdSchema }).strict();
/** WF-04: no save mode - the validator changes a goal's content, never its state. */
export const validatorUpdateGoalInputSchema = z.object({ goalId: dbIdSchema, goal: z.unknown() }).strict();
/** HR-07: content only, like WF-04, plus the required reason (checked by parseHrCorrectionReason). */
export const hrCorrectGoalInputSchema = z
  .object({ goalId: dbIdSchema, goal: z.unknown(), reason: z.unknown() })
  .strict();

/** Rule violations that are not about the payload. */
export type GoalStateErrorCode =
  | "NOT_EDITABLE"
  | "GOAL_CANCELLED"
  | "DOCUMENT_ALREADY_SENT"
  | "DOCUMENT_NOT_SENT"
  | "TOO_MANY_GOALS"
  | "GOALS_MAX_REACHED"
  | "DEFAULT_TARGET_TYPE_MISSING"
  | "NOTHING_TO_COPY";

export type PerformanceGoalErrorCode = GoalInputErrorCode | GoalStateErrorCode | HrCorrectionReasonErrorCode;

export const HTTP_BAD_REQUEST = 400;
export const HTTP_CONFLICT = 409;
const HTTP_SERVER_ERROR = 500;

const STATE_ERROR_CODES: ReadonlySet<PerformanceGoalErrorCode> = new Set<GoalStateErrorCode>([
  "NOT_EDITABLE",
  "GOAL_CANCELLED",
  "DOCUMENT_ALREADY_SENT",
  "DOCUMENT_NOT_SENT",
  "TOO_MANY_GOALS",
  "GOALS_MAX_REACHED",
  "DEFAULT_TARGET_TYPE_MISSING",
  "NOTHING_TO_COPY",
]);

export class PerformanceGoalError extends Error {
  /** 400 for an invalid payload (G2-24); 409 when the goal or document does not allow the action. */
  readonly status: typeof HTTP_BAD_REQUEST | typeof HTTP_CONFLICT;

  constructor(
    readonly code: PerformanceGoalErrorCode,
    /** Field-level issues of an invalid payload, shown next to the inputs. */
    readonly issues: readonly GoalFieldIssue[] = [],
  ) {
    super(`Performance goal: ${code}`);
    this.name = "PerformanceGoalError";
    this.status = STATE_ERROR_CODES.has(code) ? HTTP_CONFLICT : HTTP_BAD_REQUEST;
  }
}

/** HTTP status for anything a performance-goal operation throws (route handlers, actions). */
export function performanceGoalHttpStatus(error: unknown): number {
  if (error instanceof PerformanceGoalError || error instanceof NotFoundError || error instanceof ForbiddenError) {
    return error.status;
  }
  return HTTP_SERVER_ERROR;
}

function parseEnvelope<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new PerformanceGoalError("INVALID_INPUT");
  return parsed.data;
}

/** The shared schema as a PerformanceGoalError with field issues (also v2-15 team goals, team-goals.ts). */
export function parseGoal(mode: GoalSaveMode, goal: unknown, context?: PerformanceGoalContext): PerformanceGoalData {
  const parsed = performanceGoalSchema(mode, context).safeParse(goal);
  if (parsed.success) return parsed.data;
  const issues = goalIssues(parsed.error);
  throw new PerformanceGoalError(issues[0]?.code ?? "INVALID_INPUT", issues);
}

// The read side (view, row, audited fields, the owner's D5 read path, form context) lives in
// performance-goal-view.ts; re-exported here so pages and actions keep one import.
export {
  auditRecord,
  goalSelect,
  loadGoalFormContext,
  loadPerformanceGoals,
  toView,
  type GoalRow,
  type PerformanceGoalReader,
  type PerformanceGoalsForDocument,
  type PerformanceGoalView,
} from "@/server/performance-goal-view";

const stateFor = (mode: GoalSaveMode): PerformanceGoalState => (mode === "PLAN" ? "W_PLANIE" : "SZKIC");

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export type Tx = Prisma.TransactionClient;
export type PerformanceGoalWriter = Pick<PrismaClient, "$transaction">;

/** Lock + owner check (goal-document.ts), then an open cycle and the package with the owner. */
async function lockEditableDocument(tx: Tx, viewer: Viewer, documentId: number): Promise<LockedGoalDocument> {
  const document = await lockOwnGoalDocument(tx, viewer, documentId, "PERFORMANCE");
  if (!document.isEditable) throw new PerformanceGoalError("NOT_EDITABLE");
  return document;
}

/** WF-04 / v2-12: validator lock + permission (goal-document.ts), then an open cycle and DO_WALIDACJI or ZATWIERDZONY. */
async function lockValidatedDocument(tx: Tx, viewer: Viewer, documentId: number): Promise<ValidatorLockedGoalDocument> {
  const document = await lockValidatorGoalDocument(tx, viewer, documentId, "PERFORMANCE");
  if (!document.isEditable) throw new PerformanceGoalError("NOT_EDITABLE");
  return document;
}

type DocumentLocker<D> = (tx: Tx, viewer: Viewer, documentId: number) => Promise<D>;

/**
 * Locks the goal's document (lockEditableDocument for the owner, lockValidatedDocument for WF-04),
 * then re-reads the goal under that lock. A goal that does not exist is reported exactly like an
 * invisible one: NotFoundError.
 */
async function lockGoal<D>(
  tx: Tx,
  viewer: Viewer,
  goalId: number,
  lockDocument: DocumentLocker<D>,
): Promise<{ document: D; row: GoalRow }> {
  const owner = await tx.performanceGoal.findUnique({ where: { id: goalId }, select: { documentId: true } });
  if (!owner) throw new NotFoundError(`performance goal ${goalId}`);
  const document = await lockDocument(tx, viewer, owner.documentId);
  // Pinned to the locked document: a goal deleted (or ever moved) since the first read is not found.
  const row = await tx.performanceGoal.findFirst({
    where: { id: goalId, documentId: owner.documentId },
    select: goalSelect,
  });
  if (!row) throw new NotFoundError(`performance goal ${goalId}`);
  return { document, row };
}

const lockOwnPackage = (tx: Tx, viewer: Viewer, documentId: number) =>
  lockOwnGoalDocument(tx, viewer, documentId, "PERFORMANCE");

/**
 * The owner's goal lock (update, delete, cancel). D5: while N+1 has unsent changes, a goal missing
 * from the owner's version (last sent / approved) does not exist for the owner. It is reported as
 * not found BEFORE the editability check, so its id cannot be told apart from another document's
 * goal (a NOT_EDITABLE answer would reveal that N+1 added it).
 */
async function lockEditableGoal(tx: Tx, viewer: Viewer, goalId: number): Promise<{ document: LockedGoalDocument; row: GoalRow }> {
  const { document, row } = await lockGoal(tx, viewer, goalId, lockOwnPackage);
  if (document.status !== null && ownerSeesVersionBeforeChanges(document.status, document.hasPendingChanges)) {
    const version = await requireOwnerVersion(tx, document.documentId);
    if (!version.performanceGoals.some((goal) => goal.id === goalId)) throw new NotFoundError(`performance goal ${goalId}`);
  }
  if (!document.isEditable) throw new PerformanceGoalError("NOT_EDITABLE");
  return { document, row };
}

/**
 * Active target types of the document's cycle (HR-05), plus the default "Tekst" and `keepTypeId`
 * even if HR has deactivated them: a goal keeps its type, and a goal without one can always fall
 * back to the default. A type id from another cycle is never offered, so it fails validation.
 */
export async function loadTargetTypes(tx: Tx, cycleId: number, keepTypeId: number | null): Promise<TargetTypeOption[]> {
  const kept: Prisma.TargetTypeWhereInput[] = [{ isActive: true }, { code: DEFAULT_TARGET_TYPE_CODE }];
  if (keepTypeId !== null) kept.push({ id: keepTypeId });
  return tx.targetType.findMany({
    where: { cycleId, OR: kept },
    select: targetTypeOptionSelect,
    orderBy: targetTypeOrder,
  });
}

/**
 * The schema context inside a write: the locked cycle's year and limits, the cycle's target types.
 * `before`: the stored goal; one already in the plan keeps its weight without a new minimum check.
 */
export function writeContext(
  document: { cycleYear: number; limits: CycleGoalLimits },
  targetTypes: readonly TargetTypeOption[],
  before?: Pick<PerformanceGoalView, "state" | "weight">,
): PerformanceGoalContext {
  return {
    cycleYear: document.cycleYear,
    targetTypes,
    minGoalWeight: document.limits.minGoalWeight,
    maxGoalsInPlan: document.limits.maxPerformanceGoals,
    unchangedPlanWeight: before?.state === "W_PLANIE" ? before.weight : null,
  };
}

/** v2-05: the plan has room for one more goal (the cycle's maximum not reached). */
async function planHasRoom(tx: Tx, documentId: number, limits: CycleGoalLimits): Promise<boolean> {
  if (limits.maxPerformanceGoals === null) return true;
  const inPlan = await tx.performanceGoal.count({ where: { documentId, state: "W_PLANIE" } });
  return !isPlanFull(inPlan, limits.maxPerformanceGoals);
}

/** v2-05: an explicit PLAN for a goal not yet in the plan is refused once the plan holds the maximum. */
async function assertPlanHasRoom(tx: Tx, documentId: number, limits: CycleGoalLimits): Promise<void> {
  if (!(await planHasRoom(tx, documentId, limits))) throw new PerformanceGoalError("GOALS_MAX_REACHED");
}

/** The save mode chosen for a write, and why AUTO kept a draft (null when it did not). */
interface ResolvedSave {
  mode: GoalSaveMode;
  draftReason: GoalDraftReason<GoalField> | null;
}

/** A goal already in the plan stays there: it is saved (and validated) as PLAN. */
const KEEP_IN_PLAN: ResolvedSave = { mode: "PLAN", draftReason: null };

/** create / update result: the stored goal plus why AUTO kept it a draft (v2-08). */
export type SavedPerformanceGoal = PerformanceGoalView & { draftReason: GoalDraftReason<GoalField> | null };

/**
 * The save mode for a goal not yet in the plan. AUTO (v2-08): PLAN when every plan rule passes
 * (weight minimum included) and the plan has room - read under the document lock, so two saves
 * cannot both take the last place.
 */
async function resolveSaveMode(
  tx: Tx,
  request: GoalSaveRequest,
  goal: unknown,
  context: PerformanceGoalContext,
  document: { documentId: number; limits: CycleGoalLimits },
): Promise<ResolvedSave> {
  if (request !== "AUTO") return { mode: request, draftReason: null };
  const check = performanceGoalSchema("PLAN", context).safeParse(goal);
  const isPlanFull = !(await planHasRoom(tx, document.documentId, document.limits));
  if (check.success && !isPlanFull) return KEEP_IN_PLAN;
  const fields = check.success ? [] : issueFields(goalIssues(check.error));
  return { mode: "DRAFT", draftReason: { fields, isPlanFull } };
}

/** Payload errors only (no cycle, no target types): AUTO is checked as leniently as a draft. */
const precheckMode = (request: GoalSaveRequest): GoalSaveMode => (request === "AUTO" ? "DRAFT" : request);

export function parseWithTypes(mode: GoalSaveMode, goal: unknown, context: PerformanceGoalContext): PerformanceGoalData {
  const data = parseGoal(mode, goal, context);
  // The schema falls back to "Tekst"; no type here means the target_type seed is missing.
  if (data.targetTypeId === null) throw new PerformanceGoalError("DEFAULT_TARGET_TYPE_MISSING");
  return data;
}

export function goalColumns(data: PerformanceGoalData, mode: GoalSaveMode, previousPercent?: number) {
  return {
    title: data.title,
    description: data.description,
    measures: data.measures,
    startDate: fromIsoDate(data.startDate),
    dueDate: fromIsoDate(data.dueDate),
    progress: progressToPercent(data.progress, previousPercent),
    targetTypeId: data.targetTypeId,
    targetValue: data.target,
    weight: data.weight,
    state: stateFor(mode),
  };
}

/** v2-12: audit actions of the validator's goal writes (WF-04 update keeps UPDATE_BY_MANAGER). */
export const MANAGER_CREATE_AUDIT_ACTION = "CREATE_BY_MANAGER";
export const MANAGER_CANCEL_AUDIT_ACTION = "CANCEL_BY_MANAGER";

type LockedDocumentInCycle = { documentId: number; cycleId: number; cycleYear: number; limits: CycleGoalLimits };

/** Who writes and what the write does besides the goal: the owner's plain write or N+1's pending change. */
interface GoalWriter<D extends LockedDocumentInCycle> {
  lockDocument: DocumentLocker<D>;
  /** Runs under the lock, before the goal changes (N+1: mark the change pending, D2/D5). */
  beforeChange: (tx: Tx, document: D) => Promise<void>;
  /** "Zmieniony przez N+1" on the goal (N+1 only). */
  marksChangedByManager: boolean;
}

const noBeforeChange = async (): Promise<void> => {};

/** N+1's audit rows also record the "Zmieniony przez N+1" flag (as WF-04 always did); the owner's do not. */
const managerFlag = (isManager: boolean, goal: { changedByManager: boolean }) =>
  isManager ? { changedByManager: goal.changedByManager } : {};

const OWNER_WRITER: GoalWriter<LockedGoalDocument> = {
  lockDocument: lockEditableDocument,
  beforeChange: noBeforeChange,
  marksChangedByManager: false,
};

const VALIDATOR_WRITER: GoalWriter<ValidatorLockedGoalDocument> = {
  lockDocument: lockValidatedDocument,
  beforeChange: (tx, document) => beginPendingChanges(tx, document),
  marksChangedByManager: true,
};

async function createGoal<D extends LockedDocumentInCycle>(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  input: unknown,
  writer: GoalWriter<D>,
  auditAction: string,
): Promise<SavedPerformanceGoal> {
  const { documentId, mode: request, goal } = parseEnvelope(createGoalInputSchema, input);
  // Payload errors (weight 0 or 12.5, malformed date...) are refused before any database call.
  parseGoal(precheckMode(request), goal);

  return db.$transaction(async (tx) => {
    const document = await writer.lockDocument(tx, viewer, documentId);
    if ((await tx.performanceGoal.count({ where: { documentId } })) >= MAX_GOALS_PER_DOCUMENT) {
      throw new PerformanceGoalError("TOO_MANY_GOALS");
    }
    const context = writeContext(document, await loadTargetTypes(tx, document.cycleId, null));
    const { mode, draftReason } = await resolveSaveMode(tx, request, goal, context, { documentId, limits: document.limits });
    const data = parseWithTypes(mode, goal, context);
    if (mode === "PLAN") await assertPlanHasRoom(tx, documentId, document.limits);
    await writer.beforeChange(tx, document);
    const row = await tx.performanceGoal.create({
      data: {
        documentId,
        ...goalColumns(data, mode),
        ...(writer.marksChangedByManager ? { changedByManager: true } : {}),
      },
      select: goalSelect,
    });
    const created = toView(row);
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "performance_goal",
      entityId: created.id,
      action: auditAction,
      after: { ...auditRecord(created), ...managerFlag(writer.marksChangedByManager, created) },
    });
    return { ...created, draftReason };
  });
}

/** New goal: "Zapisz i zamknij" (AUTO), or an explicit DRAFT / PLAN. */
export async function createPerformanceGoal(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<SavedPerformanceGoal> {
  return createGoal(db, viewer, input, OWNER_WRITER, "CREATE");
}

/**
 * v2-12: N+1 adds a goal to a document in DO_WALIDACJI or ZATWIERDZONY. Same rules as the owner's
 * create (v2-05 maximum and minimum weight, AUTO / DRAFT / PLAN) except the weight total (O2); the
 * goal is "Zmieniony przez N+1" and the document gets pending changes.
 */
export async function createPerformanceGoalAsValidator(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<SavedPerformanceGoal> {
  return createGoal(db, viewer, input, VALIDATOR_WRITER, MANAGER_CREATE_AUDIT_ACTION);
}

/**
 * Edits a goal (full replace: the form always sends every field). The save mode sets the state
 * (DRAFT -> SZKIC, PLAN -> W_PLANIE, AUTO -> whichever passes), except that a goal already in the
 * plan stays there: its save is validated like PLAN, so it never silently drops out of the plan.
 */
export async function updatePerformanceGoal(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<SavedPerformanceGoal> {
  const { goalId, mode: request, goal } = parseEnvelope(updateGoalInputSchema, input);
  parseGoal(precheckMode(request), goal);

  return db.$transaction(async (tx) => {
    const { document, row } = await lockEditableGoal(tx, viewer, goalId);
    const before = toView(row);
    if (before.state === "ANULOWANY") throw new PerformanceGoalError("GOAL_CANCELLED");

    const targetTypes = await loadTargetTypes(tx, document.cycleId, before.targetTypeId);
    const context = writeContext(document, targetTypes, before);
    const { mode: saveMode, draftReason } =
      before.state === "W_PLANIE"
        ? KEEP_IN_PLAN
        : await resolveSaveMode(tx, request, goal, context, { documentId: row.documentId, limits: document.limits });
    const data = parseWithTypes(saveMode, goal, context);
    // A goal already in the plan keeps its place; only a draft entering the plan needs room.
    if (saveMode === "PLAN" && before.state !== "W_PLANIE") await assertPlanHasRoom(tx, row.documentId, document.limits);
    // Unchanged goal: no write and no audit row, so repeated saves cannot grow audit_log.
    const unchanged =
      JSON.stringify(goalSnapshot({ ...data, state: stateFor(saveMode) })) === JSON.stringify(goalSnapshot(before));
    if (unchanged) return { ...before, draftReason };

    const updated = toView(
      await tx.performanceGoal.update({
        where: { id: goalId },
        data: goalColumns(data, saveMode, row.progress),
        select: goalSelect,
      }),
    );
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "performance_goal",
      entityId: goalId,
      action: "UPDATE",
      before: auditRecord(before),
      after: auditRecord(updated),
    });
    return { ...updated, draftReason };
  });
}

/**
 * WF-04 / v2-12: the validator changes a goal while the document is DO_WALIDACJI or ZATWIERDZONY
 * (full replace, like the owner's form). The state never changes: a goal in the plan is validated
 * like "Dodaj do planu", a draft like "Zapisz i zamknij". Marks the goal "Zmieniony przez N+1", the
 * document as having pending changes, and audits before / after.
 */
export async function updatePerformanceGoalAsValidator(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<PerformanceGoalView> {
  const { goalId, goal } = parseEnvelope(validatorUpdateGoalInputSchema, input);
  return updateGoalContent(db, viewer, goalId, goal, {
    lockDocument: lockValidatedDocument,
    auditAction: MANAGER_UPDATE_AUDIT_ACTION,
    marksChangedByManager: true,
    beforeChange: (tx, document) => beginPendingChanges(tx, document),
  });
}

/**
 * HR-07: HR corrects a goal of any document, whatever its status or cycle, with a required reason.
 * Content only, like WF-04: the state stays, a goal in the plan is validated like "Dodaj do planu".
 * "Zmieniony przez N+1" is left as it is (HR is not N+1); the audit row keeps before / after and
 * the reason.
 */
export async function correctPerformanceGoalAsHr(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<PerformanceGoalView> {
  const { goalId, goal, reason } = parseEnvelope(hrCorrectGoalInputSchema, input);
  const parsedReason = parseHrCorrectionReason(reason);
  if (!parsedReason.ok) throw new PerformanceGoalError(parsedReason.code);
  return updateGoalContent(db, viewer, goalId, goal, {
    lockDocument: lockHrGoalDocument,
    auditAction: HR_CORRECTION_AUDIT_ACTION,
    marksChangedByManager: false,
    beforeChange: noBeforeChange,
    reason: parsedReason.reason,
  });
}

interface ContentEditor<D extends { cycleId: number; cycleYear: number; limits: CycleGoalLimits }> {
  lockDocument: DocumentLocker<D>;
  auditAction: string;
  /** WF-04 sets "Zmieniony przez N+1"; HR-07 leaves the flag as it is. */
  marksChangedByManager: boolean;
  /** Under the lock, only when the goal really changes (WF-04: pending changes, v2-12). */
  beforeChange: (tx: Tx, document: D) => Promise<void>;
  /** HR-07: stored in the audit row's `after`. */
  reason?: string;
}

/** Content-only full replace shared by WF-04 and HR-07: the goal's state never changes. */
async function updateGoalContent<D extends { cycleId: number; cycleYear: number; limits: CycleGoalLimits }>(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  goalId: number,
  goal: unknown,
  editor: ContentEditor<D>,
): Promise<PerformanceGoalView> {
  // The lenient mode refuses malformed payloads before any database call; PLAN rules follow below.
  parseGoal("DRAFT", goal);

  return db.$transaction(async (tx) => {
    const { document, row } = await lockGoal(tx, viewer, goalId, editor.lockDocument);
    const before = toView(row);
    if (before.state === "ANULOWANY") throw new PerformanceGoalError("GOAL_CANCELLED");

    const saveMode: GoalSaveMode = before.state === "W_PLANIE" ? "PLAN" : "DRAFT";
    const targetTypes = await loadTargetTypes(tx, document.cycleId, before.targetTypeId);
    const data = parseWithTypes(saveMode, goal, writeContext(document, targetTypes, before));
    // Unchanged goal: no write, no flag, no pending change and no audit row.
    if (JSON.stringify(goalSnapshot({ ...data, state: before.state })) === JSON.stringify(goalSnapshot(before))) return before;

    await editor.beforeChange(tx, document);
    const updated = toView(
      await tx.performanceGoal.update({
        where: { id: goalId },
        data: {
          ...goalColumns(data, saveMode, row.progress),
          ...(editor.marksChangedByManager ? { changedByManager: true } : {}),
        },
        select: goalSelect,
      }),
    );
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "performance_goal",
      entityId: goalId,
      action: editor.auditAction,
      before: { ...auditRecord(before), changedByManager: before.changedByManager },
      after: {
        ...auditRecord(updated),
        changedByManager: updated.changedByManager,
        ...(editor.reason === undefined ? {} : { reason: editor.reason }),
      },
    });
    return updated;
  });
}

/** What a delete did: removed the goal, or (v2-12 point 7) cancelled one that was ever approved. */
export type DeleteOutcome = { outcome: "DELETED" } | { outcome: "CANCELLED"; goal: PerformanceGoalView };

/** ANULOWANY + audit, shared by the owner's and N+1's cancel and the delete of an approved goal. */
async function writeCancel(
  tx: Tx,
  viewer: Viewer,
  row: GoalRow,
  options: { auditAction: string; marksChangedByManager: boolean },
): Promise<PerformanceGoalView> {
  if (row.state === "ANULOWANY") throw new PerformanceGoalError("GOAL_CANCELLED");
  // Taken before the write: the audit must show the goal as it was, whatever the client returns.
  const before = toView(row);
  const cancelled = toView(
    await tx.performanceGoal.update({
      where: { id: row.id },
      data: { state: "ANULOWANY", ...(options.marksChangedByManager ? { changedByManager: true } : {}) },
      select: goalSelect,
    }),
  );
  await writeAudit(tx, {
    actorId: viewer.id,
    entity: "performance_goal",
    entityId: row.id,
    action: options.auditAction,
    before: { ...auditRecord(before), ...managerFlag(options.marksChangedByManager, before) },
    after: { ...auditRecord(cancelled), ...managerFlag(options.marksChangedByManager, cancelled) },
  });
  return cancelled;
}

/**
 * Deletes a goal - only while the document has never been sent (G2-25). v2-12: a goal that was in
 * any APPROVED revision is never hard-deleted; the delete cancels it instead (also before a re-send,
 * e.g. a self-closed document HR reverted, which never went to validation).
 */
export async function deletePerformanceGoal(db: PerformanceGoalWriter, viewer: Viewer, input: unknown): Promise<DeleteOutcome> {
  const { goalId } = parseEnvelope(goalIdInputSchema, input);
  return db.$transaction(async (tx): Promise<DeleteOutcome> => {
    const { document, row } = await lockEditableGoal(tx, viewer, goalId);
    if (await wasGoalEverApproved(tx, document.documentId, goalId)) {
      const goal = await writeCancel(tx, viewer, row, { auditAction: "CANCEL", marksChangedByManager: false });
      return { outcome: "CANCELLED", goal };
    }
    if (document.wasSent) throw new PerformanceGoalError("DOCUMENT_ALREADY_SENT");

    await tx.performanceGoal.delete({ where: { id: goalId } });
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "performance_goal",
      entityId: goalId,
      action: "DELETE",
      before: auditRecord(toView(row)),
    });
    return { outcome: "DELETED" };
  });
}

/** "Anuluj cel": after the document has been sent the goal stays, as ANULOWANY (G2-25). */
export async function cancelPerformanceGoal(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<PerformanceGoalView> {
  const { goalId } = parseEnvelope(goalIdInputSchema, input);
  return db.$transaction(async (tx) => {
    const { document, row } = await lockEditableGoal(tx, viewer, goalId);
    if (!document.wasSent) throw new PerformanceGoalError("DOCUMENT_NOT_SENT");
    return writeCancel(tx, viewer, row, { auditAction: "CANCEL", marksChangedByManager: false });
  });
}

/**
 * v2-12: N+1 cancels a goal of a document in DO_WALIDACJI or ZATWIERDZONY. Never a hard delete: the
 * owner has seen the goal (it was sent) or N+1 added it, and either way the cancel is part of the
 * changes the owner gets. "Zmieniony przez N+1", pending changes, audit.
 */
export async function cancelPerformanceGoalAsValidator(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<PerformanceGoalView> {
  const { goalId } = parseEnvelope(goalIdInputSchema, input);
  return db.$transaction(async (tx) => {
    const { document, row } = await lockGoal(tx, viewer, goalId, lockValidatedDocument);
    if (row.state === "ANULOWANY") throw new PerformanceGoalError("GOAL_CANCELLED");
    await beginPendingChanges(tx, document);
    return writeCancel(tx, viewer, row, { auditAction: MANAGER_CANCEL_AUDIT_ACTION, marksChangedByManager: true });
  });
}
