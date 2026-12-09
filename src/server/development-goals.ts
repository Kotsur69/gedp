import "server-only";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { CycleStatus, DocumentStatus } from "@/generated/prisma/enums";
import {
  developmentGoalCounters,
  developmentGoalIssues,
  developmentGoalSchema,
  type DevelopmentGoalContext,
  type DevelopmentGoalCounters,
  type DevelopmentGoalField,
  type DevelopmentGoalData,
  type DevelopmentGoalFieldIssue,
  type DevelopmentGoalInputErrorCode,
  type DevelopmentGoalState,
  type GoalSaveMode,
} from "@/domain/development-goal";
import {
  GOAL_SAVE_REQUESTS,
  issueFields,
  isPlanFull,
  progressFromPercent,
  progressToPercent,
  type CycleGoalLimits,
  type GoalDraftReason,
  type GoalSaveRequest,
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
  MANAGER_CREATE_AUDIT_ACTION,
  MANAGER_UPDATE_AUDIT_ACTION,
  toIsoDate,
  wasDocumentSent,
  type LockedGoalDocument,
  type ValidatorLockedGoalDocument,
} from "@/server/goal-document";
import { editScope } from "@/domain/document-status";
import { enqueueDevelopmentGoalMail } from "@/server/mail/development-goal-mail";
import type { OutboxDb } from "@/server/mail/outbox";
import { ForbiddenError, NotFoundError, requireDocumentPermission, type Viewer } from "@/server/permissions";
import { scheduleFlush, type TransitionOptions } from "@/server/workflow";

// Goal Centre, Part 3: server operations on development goals (G3-01..05, G3-10..16, G3-20, G3-21).
// Only the fields common to both candidate models (Q-04) - see src/domain/development-goal.ts.
//
// Same pattern as Part 2 (performance-goals.ts): shared zod schema -> transaction that locks the
// document row -> permission module (edit + owner only) -> cycle open -> write -> audit row in the
// same transaction.
//
// O1 (Mati, 9.12.2026): development goals are OUTSIDE the package the status describes. The owner
// edits them in every status of an open cycle (no lock after sending or approval), and N+1's changes
// apply at once - no pending mark, no "Send to employee", no revision.
//
// - create / update: DRAFT keeps the goal SZKIC, PLAN validates every field and sets W_PLANIE, and
//   AUTO (v2-08, the form's single "Zapisz i zamknij") picks PLAN when that would pass, else DRAFT.
//   v2-05: a goal entering the plan is refused once the plan holds the cycle's maximum
//   (GOALS_MAX_REACHED), read from the cycle row the document lock holds FOR SHARE.
// - delete: only while the document has never been sent; afterwards "Anuluj cel" (ANULOWANY).
// - the catalogue (competency, development area) is read from the document's own cycle inside the
//   transaction; only active entries are accepted (G3-20). v2-07: the competency may instead be
//   typed by hand (competencyCustom) - never both, also enforced by a CHECK in the database.
// - WF-04 (updateDevelopmentGoalAsValidator): the validator may change a goal in every status of an
//   open cycle (O1); the goal keeps its state, gets changedByManager = true and the audit row keeps
//   the previous and the new values.
// - v2-16 (createDevelopmentGoalAsValidator): the validator (N+1 or the WF-09 override, so N+2 for
//   their own N+1 too) adds a goal in every status of an open cycle, under the owner's rules (AUTO,
//   v2-05 maximum, 50 per document). Applied at once (O1): changedByManager = true, audited as
//   CREATE_BY_MANAGER, one mail to the employee (mail/development-goal-mail.ts) - no pending change.
// - HR-07 (correctDevelopmentGoalAsHr): an active HR admin corrects any goal of any document (any
//   status, any cycle) with a required reason; same content-only path, without the N+1 flag.

const MAX_INT4 = 2_147_483_647;
/** [ZAŁ] Upper bound per document (Q-03); counts cancelled goals too. Same as Part 2. */
export const MAX_DEVELOPMENT_GOALS_PER_DOCUMENT = 50;
const dbIdSchema = z.number().int().min(1).max(MAX_INT4);
const saveModeSchema = z.enum(GOAL_SAVE_REQUESTS);

export const createDevelopmentGoalInputSchema = z
  .object({ documentId: dbIdSchema, mode: saveModeSchema, goal: z.unknown() })
  .strict();
export const updateDevelopmentGoalInputSchema = z
  .object({ goalId: dbIdSchema, mode: saveModeSchema, goal: z.unknown() })
  .strict();
export const developmentGoalIdInputSchema = z.object({ goalId: dbIdSchema }).strict();
/** WF-04: no save mode - the validator changes a goal's content, never its state. */
export const validatorUpdateDevelopmentGoalInputSchema = z.object({ goalId: dbIdSchema, goal: z.unknown() }).strict();
/** HR-07: content only, like WF-04, plus the required reason (checked by parseHrCorrectionReason). */
export const hrCorrectDevelopmentGoalInputSchema = z
  .object({ goalId: dbIdSchema, goal: z.unknown(), reason: z.unknown() })
  .strict();

/** Rule violations that are not about the payload. */
export type DevelopmentGoalStateErrorCode =
  | "NOT_EDITABLE"
  | "GOAL_CANCELLED"
  | "DOCUMENT_ALREADY_SENT"
  | "DOCUMENT_NOT_SENT"
  | "TOO_MANY_GOALS"
  | "GOALS_MAX_REACHED";

export type DevelopmentGoalErrorCode =
  | DevelopmentGoalInputErrorCode
  | DevelopmentGoalStateErrorCode
  | HrCorrectionReasonErrorCode;

const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_SERVER_ERROR = 500;

const STATE_ERROR_CODES: ReadonlySet<DevelopmentGoalErrorCode> = new Set<DevelopmentGoalStateErrorCode>([
  "NOT_EDITABLE",
  "GOAL_CANCELLED",
  "DOCUMENT_ALREADY_SENT",
  "DOCUMENT_NOT_SENT",
  "TOO_MANY_GOALS",
  "GOALS_MAX_REACHED",
]);

export class DevelopmentGoalError extends Error {
  /** 400 for an invalid payload; 409 when the goal or document does not allow the action. */
  readonly status: typeof HTTP_BAD_REQUEST | typeof HTTP_CONFLICT;

  constructor(
    readonly code: DevelopmentGoalErrorCode,
    /** Field-level issues of an invalid payload, shown next to the inputs. */
    readonly issues: readonly DevelopmentGoalFieldIssue[] = [],
  ) {
    super(`Development goal: ${code}`);
    this.name = "DevelopmentGoalError";
    this.status = STATE_ERROR_CODES.has(code) ? HTTP_CONFLICT : HTTP_BAD_REQUEST;
  }
}

/** HTTP status for anything a development-goal operation throws (route handlers, actions). */
export function developmentGoalHttpStatus(error: unknown): number {
  if (error instanceof DevelopmentGoalError || error instanceof NotFoundError || error instanceof ForbiddenError) {
    return error.status;
  }
  return HTTP_SERVER_ERROR;
}

function parseEnvelope<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new DevelopmentGoalError("INVALID_INPUT");
  return parsed.data;
}

function parseGoal(mode: GoalSaveMode, goal: unknown, context?: DevelopmentGoalContext): DevelopmentGoalData {
  const parsed = developmentGoalSchema(mode, context).safeParse(goal);
  if (parsed.success) return parsed.data;
  const issues = developmentGoalIssues(parsed.error);
  throw new DevelopmentGoalError(issues[0]?.code ?? "INVALID_INPUT", issues);
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface DevelopmentGoalView extends DevelopmentGoalData {
  id: number;
  documentId: number;
  state: DevelopmentGoalState;
  changedByManager: boolean;
}

const goalSelect = {
  id: true,
  documentId: true,
  competencyId: true,
  competencyCustom: true,
  developmentAreaId: true,
  actionTitle: true,
  actionDescription: true,
  startDate: true,
  endDate: true,
  progress: true,
  state: true,
  changedByManager: true,
} satisfies Prisma.DevelopmentGoalSelect;

type GoalRow = Prisma.DevelopmentGoalGetPayload<{ select: typeof goalSelect }>;

function toView(row: GoalRow): DevelopmentGoalView {
  return {
    ...row,
    startDate: toIsoDate(row.startDate),
    endDate: toIsoDate(row.endDate),
    progress: progressFromPercent(row.progress),
  };
}

/** Audited fields. Always built here, so two snapshots have the same key order and compare as JSON. */
function snapshot(goal: DevelopmentGoalData & { state: DevelopmentGoalState }) {
  return {
    competencyId: goal.competencyId,
    competencyCustom: goal.competencyCustom,
    developmentAreaId: goal.developmentAreaId,
    actionTitle: goal.actionTitle,
    actionDescription: goal.actionDescription,
    startDate: goal.startDate,
    endDate: goal.endDate,
    progress: goal.progress,
    state: goal.state,
  };
}

const auditRecord = (goal: DevelopmentGoalView) => ({ documentId: goal.documentId, ...snapshot(goal) });
const stateFor = (mode: GoalSaveMode): DevelopmentGoalState => (mode === "PLAN" ? "W_PLANIE" : "SZKIC");

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type CatalogReader = Pick<PrismaClient, "competency" | "developmentArea" | "cycle">;

const catalogSelect = { id: true, namePl: true, nameEn: true, isActive: true } as const;

type Catalog = Pick<DevelopmentGoalContext, "competencies" | "developmentAreas">;

async function loadCatalog(db: Pick<CatalogReader, "competency" | "developmentArea">, cycleId: number): Promise<Catalog> {
  const [competencies, developmentAreas] = await Promise.all([
    db.competency.findMany({ where: { cycleId }, select: catalogSelect, orderBy: { id: "asc" } }),
    db.developmentArea.findMany({ where: { cycleId }, select: catalogSelect, orderBy: { id: "asc" } }),
  ]);
  return { competencies, developmentAreas };
}

/**
 * Competencies and development areas of one cycle (G3-20), active and inactive: the form offers
 * only the active ones, and an inactive one still names the competency of an older goal. Plus the
 * cycle's v2-05 maximum of goals in the plan.
 */
export async function loadDevelopmentGoalContext(
  db: CatalogReader,
  cycle: { id: number; year: number },
): Promise<DevelopmentGoalContext> {
  const [catalog, limits] = await Promise.all([
    loadCatalog(db, cycle.id),
    db.cycle.findUniqueOrThrow({ where: { id: cycle.id }, select: { maxDevelopmentGoals: true } }),
  ]);
  return { cycleYear: cycle.year, ...catalog, maxGoalsInPlan: limits.maxDevelopmentGoals };
}

export type DevelopmentGoalReader = Pick<
  PrismaClient,
  "developmentGoal" | "employee" | "gedpDocument" | "documentStatusHistory"
>;

export interface DevelopmentGoalsForDocument {
  documentId: number;
  status: DocumentStatus;
  /** The viewer may add, edit, delete or cancel goals right now. */
  canChange: boolean;
  /** Progress-only editing; never the case since O1 (development goals stay fully editable). */
  canUpdateProgress: boolean;
  /** Sent at least once: goals can be cancelled, no longer deleted. */
  wasSent: boolean;
  goals: DevelopmentGoalView[];
  counters: DevelopmentGoalCounters;
}

/** Development goals of a document the viewer may see (NotFoundError otherwise). */
export async function loadDevelopmentGoals(
  db: DevelopmentGoalReader,
  viewer: Viewer,
  documentId: number,
  cycleStatus: CycleStatus,
): Promise<DevelopmentGoalsForDocument> {
  const access = await requireDocumentPermission(db, viewer, documentId, "view");
  const [rows, wasSent] = await Promise.all([
    db.developmentGoal.findMany({ where: { documentId }, select: goalSelect, orderBy: { id: "asc" } }),
    wasDocumentSent(db, documentId),
  ]);
  const goals = rows.map(toView);
  const isOwner = access.employeeId === viewer.id;
  const scope = editScope("DEVELOPMENT", access.status, cycleStatus === "OTWARTY");
  return {
    documentId,
    status: access.status,
    canChange: isOwner && scope === "FULL",
    canUpdateProgress: isOwner && scope === "PROGRESS_ONLY",
    wasSent,
    goals,
    counters: developmentGoalCounters(goals),
  };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;
export type DevelopmentGoalWriter = Pick<PrismaClient, "$transaction">;
/** v2-16: the validator's create also flushes its mail after the commit. */
export type ValidatorDevelopmentGoalWriter = DevelopmentGoalWriter & OutboxDb;

async function lockEditableDocument(tx: Tx, viewer: Viewer, documentId: number): Promise<LockedGoalDocument> {
  const document = await lockOwnGoalDocument(tx, viewer, documentId, "DEVELOPMENT");
  if (!document.isEditable) throw new DevelopmentGoalError("NOT_EDITABLE");
  return document;
}

/** WF-04: validator lock + permission (goal-document.ts), then an open cycle (any status, O1). */
async function lockValidatedDocument(tx: Tx, viewer: Viewer, documentId: number): Promise<ValidatorLockedGoalDocument> {
  const document = await lockValidatorGoalDocument(tx, viewer, documentId, "DEVELOPMENT");
  if (!document.isEditable) throw new DevelopmentGoalError("NOT_EDITABLE");
  return document;
}

type DocumentLocker<D> = (tx: Tx, viewer: Viewer, documentId: number) => Promise<D>;

/**
 * Locks the goal's document (owner or WF-04 validator locker), then re-reads the goal under that
 * lock (missing = not found).
 */
async function lockGoal<D>(
  tx: Tx,
  viewer: Viewer,
  goalId: number,
  lockDocument: DocumentLocker<D>,
): Promise<{ document: D; row: GoalRow }> {
  const owner = await tx.developmentGoal.findUnique({ where: { id: goalId }, select: { documentId: true } });
  if (!owner) throw new NotFoundError(`development goal ${goalId}`);
  const document = await lockDocument(tx, viewer, owner.documentId);
  // Pinned to the locked document: a goal deleted since the first read is not found.
  const row = await tx.developmentGoal.findFirst({
    where: { id: goalId, documentId: owner.documentId },
    select: goalSelect,
  });
  if (!row) throw new NotFoundError(`development goal ${goalId}`);
  return { document, row };
}

const lockEditableGoal = (tx: Tx, viewer: Viewer, goalId: number) => lockGoal(tx, viewer, goalId, lockEditableDocument);

type DocumentInCycle = Pick<LockedGoalDocument, "cycleId" | "cycleYear" | "limits">;

/** Inside a write: the catalogue of the document's cycle and the limits read with the lock. */
async function contextFor(tx: Tx, document: DocumentInCycle): Promise<DevelopmentGoalContext> {
  const catalog = await loadCatalog(tx, document.cycleId);
  return { cycleYear: document.cycleYear, ...catalog, maxGoalsInPlan: document.limits.maxDevelopmentGoals };
}

/** v2-05: the plan has room for one more goal (the cycle's maximum not reached). */
async function planHasRoom(tx: Tx, documentId: number, limits: CycleGoalLimits): Promise<boolean> {
  if (limits.maxDevelopmentGoals === null) return true;
  const inPlan = await tx.developmentGoal.count({ where: { documentId, state: "W_PLANIE" } });
  return !isPlanFull(inPlan, limits.maxDevelopmentGoals);
}

/** v2-05: an explicit PLAN for a goal not yet in the plan is refused once the plan holds the maximum. */
async function assertPlanHasRoom(tx: Tx, documentId: number, limits: CycleGoalLimits): Promise<void> {
  if (!(await planHasRoom(tx, documentId, limits))) throw new DevelopmentGoalError("GOALS_MAX_REACHED");
}

/** The save mode chosen for a write, and why AUTO kept a draft (null when it did not). */
interface ResolvedSave {
  mode: GoalSaveMode;
  draftReason: GoalDraftReason<DevelopmentGoalField> | null;
}

/** A goal already in the plan stays there: it is saved (and validated) as PLAN. */
const KEEP_IN_PLAN: ResolvedSave = { mode: "PLAN", draftReason: null };

/** create / update result: the stored goal plus why AUTO kept it a draft (v2-08). */
export type SavedDevelopmentGoal = DevelopmentGoalView & { draftReason: GoalDraftReason<DevelopmentGoalField> | null };

/**
 * The save mode for a goal not yet in the plan. AUTO (v2-08): PLAN when every plan rule passes and
 * the plan has room - read under the document lock, so two saves cannot both take the last place.
 */
async function resolveSaveMode(
  tx: Tx,
  request: GoalSaveRequest,
  goal: unknown,
  context: DevelopmentGoalContext,
  document: { documentId: number; limits: CycleGoalLimits },
): Promise<ResolvedSave> {
  if (request !== "AUTO") return { mode: request, draftReason: null };
  const check = developmentGoalSchema("PLAN", context).safeParse(goal);
  const isPlanFull = !(await planHasRoom(tx, document.documentId, document.limits));
  if (check.success && !isPlanFull) return KEEP_IN_PLAN;
  const fields = check.success ? [] : issueFields(developmentGoalIssues(check.error));
  return { mode: "DRAFT", draftReason: { fields, isPlanFull } };
}

/** Payload errors only (no catalogue, no cycle): AUTO is checked as leniently as a draft. */
const precheckMode = (request: GoalSaveRequest): GoalSaveMode => (request === "AUTO" ? "DRAFT" : request);

function goalColumns(data: DevelopmentGoalData, state: DevelopmentGoalState, previousPercent?: number) {
  return {
    competencyId: data.competencyId,
    competencyCustom: data.competencyCustom,
    developmentAreaId: data.developmentAreaId,
    actionTitle: data.actionTitle,
    actionDescription: data.actionDescription,
    startDate: fromIsoDate(data.startDate),
    endDate: fromIsoDate(data.endDate),
    progress: progressToPercent(data.progress, previousPercent),
    state,
  };
}

interface CreateWriter<D extends DocumentInCycle> {
  lockDocument: DocumentLocker<D>;
  auditAction: string;
  /** v2-16: N+1's goal is "Zmieniony przez N+1" from the start. */
  marksChangedByManager: boolean;
}

const OWNER_CREATE: CreateWriter<LockedGoalDocument> = {
  lockDocument: lockEditableDocument,
  auditAction: "CREATE",
  marksChangedByManager: false,
};

const VALIDATOR_CREATE: CreateWriter<ValidatorLockedGoalDocument> = {
  lockDocument: lockValidatedDocument,
  auditAction: MANAGER_CREATE_AUDIT_ACTION,
  marksChangedByManager: true,
};

/** Inside a write: lock, the owner's rules (maximum per document, AUTO, v2-05), insert, audit. */
async function insertGoal<D extends DocumentInCycle>(
  tx: Tx,
  viewer: Viewer,
  input: z.output<typeof createDevelopmentGoalInputSchema>,
  writer: CreateWriter<D>,
): Promise<{ document: D; created: SavedDevelopmentGoal }> {
  const { documentId, mode: request, goal } = input;
  const document = await writer.lockDocument(tx, viewer, documentId);
  if ((await tx.developmentGoal.count({ where: { documentId } })) >= MAX_DEVELOPMENT_GOALS_PER_DOCUMENT) {
    throw new DevelopmentGoalError("TOO_MANY_GOALS");
  }
  const context = await contextFor(tx, document);
  const { mode, draftReason } = await resolveSaveMode(tx, request, goal, context, { documentId, limits: document.limits });
  const data = parseGoal(mode, goal, context);
  if (mode === "PLAN") await assertPlanHasRoom(tx, documentId, document.limits);
  const created = toView(
    await tx.developmentGoal.create({
      data: {
        documentId,
        ...goalColumns(data, stateFor(mode)),
        ...(writer.marksChangedByManager ? { changedByManager: true } : {}),
      },
      select: goalSelect,
    }),
  );
  await writeAudit(tx, {
    actorId: viewer.id,
    entity: "development_goal",
    entityId: created.id,
    action: writer.auditAction,
    after: {
      ...auditRecord(created),
      ...(writer.marksChangedByManager ? { changedByManager: created.changedByManager } : {}),
    },
  });
  return { document, created: { ...created, draftReason } };
}

/** Parses the create envelope and refuses payload errors before any database call. */
function parseCreateInput(input: unknown): z.output<typeof createDevelopmentGoalInputSchema> {
  const parsed = parseEnvelope(createDevelopmentGoalInputSchema, input);
  // Malformed date, end before start, unknown keys: refused here; the cycle's rules follow under the lock.
  parseGoal(precheckMode(parsed.mode), parsed.goal);
  return parsed;
}

/** New goal: "Zapisz i zamknij" (AUTO), or an explicit DRAFT / PLAN. */
export async function createDevelopmentGoal(
  db: DevelopmentGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<SavedDevelopmentGoal> {
  const parsed = parseCreateInput(input);
  return db.$transaction(async (tx) => (await insertGoal(tx, viewer, parsed, OWNER_CREATE)).created);
}

/**
 * v2-16: N+1 adds a development goal to a report's plan in any status of an open cycle. Same rules
 * as the owner's create; applied at once (O1) with "Zmieniony przez N+1", audited with N+1 as the
 * actor, and one mail to the employee committed with the goal and sent after the commit
 * (options.schedule: Next's `after` in a request).
 */
export async function createDevelopmentGoalAsValidator(
  db: ValidatorDevelopmentGoalWriter,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<SavedDevelopmentGoal> {
  const parsed = parseCreateInput(input);
  const { created, notificationIds } = await db.$transaction(async (tx) => {
    const { document, created } = await insertGoal(tx, viewer, parsed, VALIDATOR_CREATE);
    // Invariant, only narrows the type: lockValidatedDocument already refused a document without a
    // status (isEditable is false for it), so this never runs; if it did, the goal rolls back.
    if (document.status === null) throw new Error(`document ${document.documentId}: validator lock without a status`);
    const notificationIds = await enqueueDevelopmentGoalMail(
      tx,
      {
        goalId: created.id,
        employeeId: document.employeeId,
        actorId: viewer.id,
        cycleYear: document.cycleYear,
        status: document.status,
        isInPlan: created.state === "W_PLANIE",
      },
      options.mail,
    );
    return { created, notificationIds };
  });
  scheduleFlush(db, notificationIds, options);
  return created;
}

/**
 * Edits a goal (full replace: the form always sends every field). A goal already in the plan stays
 * there: its "Zapisz i zamknij" is validated like "Dodaj do planu".
 */
export async function updateDevelopmentGoal(
  db: DevelopmentGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<SavedDevelopmentGoal> {
  const { goalId, mode: request, goal } = parseEnvelope(updateDevelopmentGoalInputSchema, input);
  parseGoal(precheckMode(request), goal);

  return db.$transaction(async (tx) => {
    const { document, row } = await lockEditableGoal(tx, viewer, goalId);
    const before = toView(row);
    if (before.state === "ANULOWANY") throw new DevelopmentGoalError("GOAL_CANCELLED");

    const context = await contextFor(tx, document);
    const { mode: saveMode, draftReason } =
      before.state === "W_PLANIE"
        ? KEEP_IN_PLAN
        : await resolveSaveMode(tx, request, goal, context, { documentId: row.documentId, limits: document.limits });
    const data = parseGoal(saveMode, goal, context);
    // A goal already in the plan keeps its place; only a draft entering the plan needs room.
    if (saveMode === "PLAN" && before.state !== "W_PLANIE") await assertPlanHasRoom(tx, row.documentId, document.limits);
    const state = stateFor(saveMode);
    // Unchanged goal: no write and no audit row, so repeated saves cannot grow audit_log.
    if (JSON.stringify(snapshot({ ...data, state })) === JSON.stringify(snapshot(before))) return { ...before, draftReason };

    const updated = toView(
      await tx.developmentGoal.update({
        where: { id: goalId },
        data: goalColumns(data, state, row.progress),
        select: goalSelect,
      }),
    );
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "development_goal",
      entityId: goalId,
      action: "UPDATE",
      before: auditRecord(before),
      after: auditRecord(updated),
    });
    return { ...updated, draftReason };
  });
}

/**
 * WF-04: the validator changes a goal in any status of an open cycle (full replace; O1: applied at
 * once, nothing pending). The state never changes: a goal in the plan is validated like "Dodaj do
 * planu", a draft like "Zapisz i zamknij". Marks the goal "Zmieniony przez N+1" and audits before / after.
 */
export async function updateDevelopmentGoalAsValidator(
  db: DevelopmentGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<DevelopmentGoalView> {
  const { goalId, goal } = parseEnvelope(validatorUpdateDevelopmentGoalInputSchema, input);
  return updateGoalContent(db, viewer, goalId, goal, {
    lockDocument: lockValidatedDocument,
    auditAction: MANAGER_UPDATE_AUDIT_ACTION,
    marksChangedByManager: true,
  });
}

/**
 * HR-07: HR corrects a goal of any document, whatever its status or cycle, with a required reason.
 * Content only, like WF-04; "Zmieniony przez N+1" is left as it is. The audit row keeps
 * before / after and the reason.
 */
export async function correctDevelopmentGoalAsHr(
  db: DevelopmentGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<DevelopmentGoalView> {
  const { goalId, goal, reason } = parseEnvelope(hrCorrectDevelopmentGoalInputSchema, input);
  const parsedReason = parseHrCorrectionReason(reason);
  if (!parsedReason.ok) throw new DevelopmentGoalError(parsedReason.code);
  return updateGoalContent(db, viewer, goalId, goal, {
    lockDocument: lockHrGoalDocument,
    auditAction: HR_CORRECTION_AUDIT_ACTION,
    marksChangedByManager: false,
    reason: parsedReason.reason,
  });
}

interface ContentEditor {
  lockDocument: DocumentLocker<DocumentInCycle>;
  auditAction: string;
  /** WF-04 sets "Zmieniony przez N+1"; HR-07 leaves the flag as it is. */
  marksChangedByManager: boolean;
  /** HR-07: stored in the audit row's `after`. */
  reason?: string;
}

/** Content-only full replace shared by WF-04 and HR-07: the goal's state never changes. */
async function updateGoalContent(
  db: DevelopmentGoalWriter,
  viewer: Viewer,
  goalId: number,
  goal: unknown,
  editor: ContentEditor,
): Promise<DevelopmentGoalView> {
  // The lenient mode refuses malformed payloads before any database call; PLAN rules follow below.
  parseGoal("DRAFT", goal);

  return db.$transaction(async (tx) => {
    const { document, row } = await lockGoal(tx, viewer, goalId, editor.lockDocument);
    const before = toView(row);
    if (before.state === "ANULOWANY") throw new DevelopmentGoalError("GOAL_CANCELLED");

    const saveMode: GoalSaveMode = before.state === "W_PLANIE" ? "PLAN" : "DRAFT";
    const data = parseGoal(saveMode, goal, await contextFor(tx, document));
    // Unchanged goal: no write, no flag and no audit row.
    if (JSON.stringify(snapshot({ ...data, state: before.state })) === JSON.stringify(snapshot(before))) return before;

    const updated = toView(
      await tx.developmentGoal.update({
        where: { id: goalId },
        data: {
          ...goalColumns(data, before.state, row.progress),
          ...(editor.marksChangedByManager ? { changedByManager: true } : {}),
        },
        select: goalSelect,
      }),
    );
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "development_goal",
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

/** Deletes a goal - only while the document has never been sent (as G2-25). */
export async function deleteDevelopmentGoal(db: DevelopmentGoalWriter, viewer: Viewer, input: unknown): Promise<void> {
  const { goalId } = parseEnvelope(developmentGoalIdInputSchema, input);
  await db.$transaction(async (tx) => {
    const { document, row } = await lockEditableGoal(tx, viewer, goalId);
    if (document.wasSent) throw new DevelopmentGoalError("DOCUMENT_ALREADY_SENT");

    await tx.developmentGoal.delete({ where: { id: goalId } });
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "development_goal",
      entityId: goalId,
      action: "DELETE",
      before: auditRecord(toView(row)),
    });
  });
}

/** "Anuluj cel" (G3-21): after the document has been sent the goal stays, as ANULOWANY. */
export async function cancelDevelopmentGoal(
  db: DevelopmentGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<DevelopmentGoalView> {
  const { goalId } = parseEnvelope(developmentGoalIdInputSchema, input);
  return db.$transaction(async (tx) => {
    const { document, row } = await lockEditableGoal(tx, viewer, goalId);
    if (!document.wasSent) throw new DevelopmentGoalError("DOCUMENT_NOT_SENT");
    if (row.state === "ANULOWANY") throw new DevelopmentGoalError("GOAL_CANCELLED");

    const cancelled = toView(
      await tx.developmentGoal.update({ where: { id: goalId }, data: { state: "ANULOWANY" }, select: goalSelect }),
    );
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "development_goal",
      entityId: goalId,
      action: "CANCEL",
      before: auditRecord(toView(row)),
      after: auditRecord(cancelled),
    });
    return cancelled;
  });
}
