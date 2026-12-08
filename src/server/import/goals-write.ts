import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { writeAuditMany, type AuditEntry } from "@/server/audit";
import type { DevelopmentGoalRecord, GoalsRecord, GroupGoalRecord, PerformanceGoalRecord } from "./goals-model";
import { ImportStaleError, type ApplyContext, type FieldChange, type ImportPlan, type PlannedChange } from "./pipeline";

// Write step of the goals and documents import (HR-11). Runs inside the pipeline's confirm
// transaction after every document row was locked and the plan was recomputed and its fingerprint
// checked, so every id in the plan is current. It writes ONLY the plan's created / changed records
// (rows outside HR's scope never reach a plan) and audits each one with before / after, the batch id
// and, for documents no longer in SZKIC, the override HR ticked.
// Updates are pinned to the planned document (`where: { id, documentId }`) and must hit exactly one
// row; anything else aborts the whole import.

type GoalsChange = PlannedChange<GoalsRecord>;
type Tx = Prisma.TransactionClient;

const AUDIT_CHUNK_SIZE = 1000;
const STATUS_DRAFT = "SZKIC";

const AUDIT_ENTITY: Readonly<Record<GoalsRecord["dataType"], string>> = {
  performanceGoals: "performance_goal",
  developmentGoals: "development_goal",
  groupGoals: "group_goal_ack",
};

const toDate = (isoDate: string | null): Date | null => (isoDate === null ? null : new Date(`${isoDate}T00:00:00.000Z`));

/** Field of a planned record -> its database column and value. */
const COLUMN_OF: Readonly<Record<string, (r: GoalsRecord) => readonly [string, unknown]>> = {
  title: (r) => ["title", (r as PerformanceGoalRecord).title],
  description: (r) => ["description", (r as PerformanceGoalRecord).description],
  measures: (r) => ["measures", (r as PerformanceGoalRecord).measures],
  targetType: (r) => ["targetTypeId", (r as PerformanceGoalRecord).targetTypeId],
  target: (r) => ["targetValue", (r as PerformanceGoalRecord).target],
  dueDate: (r) => ["dueDate", toDate((r as PerformanceGoalRecord).dueDate)],
  progress: (r) => ["progress", (r as PerformanceGoalRecord | DevelopmentGoalRecord).progress],
  weight: (r) => ["weight", (r as PerformanceGoalRecord).weight],
  state: (r) => ["state", (r as PerformanceGoalRecord | DevelopmentGoalRecord).state],
  competency: (r) => ["competencyId", (r as DevelopmentGoalRecord).competencyId],
  competencyCustom: (r) => ["competencyCustom", (r as DevelopmentGoalRecord).competencyCustom],
  developmentArea: (r) => ["developmentAreaId", (r as DevelopmentGoalRecord).developmentAreaId],
  actionTitle: (r) => ["actionTitle", (r as DevelopmentGoalRecord).actionTitle],
  actionDescription: (r) => ["actionDescription", (r as DevelopmentGoalRecord).actionDescription],
  // Both goal types store the start in start_date.
  startDate: (r) => ["startDate", toDate((r as PerformanceGoalRecord | DevelopmentGoalRecord).startDate)],
  endDate: (r) => ["endDate", toDate((r as DevelopmentGoalRecord).endDate)],
  hsCommitment: (r) => ["hsCommitment", (r as GroupGoalRecord).hsCommitment],
};

/** Only the changed columns of an update. A field without a column (e.g. un-acknowledging) is never planned. */
function changedColumns(change: GoalsChange): Record<string, unknown> {
  return Object.fromEntries(
    change.fields.map((f) => {
      const column = COLUMN_OF[f.field];
      if (!column) throw new ImportWriteError(`Field "${f.field}" cannot be updated by an import`);
      return column(change.after);
    }),
  );
}

function performanceColumns(r: PerformanceGoalRecord) {
  return {
    title: r.title,
    description: r.description,
    measures: r.measures,
    targetTypeId: r.targetTypeId,
    targetValue: r.target,
    startDate: toDate(r.startDate),
    dueDate: toDate(r.dueDate),
    progress: r.progress,
    weight: r.weight,
    state: r.state as "SZKIC" | "W_PLANIE",
  };
}

function developmentColumns(r: DevelopmentGoalRecord) {
  return {
    competencyId: r.competencyId,
    competencyCustom: r.competencyCustom,
    developmentAreaId: r.developmentAreaId,
    actionTitle: r.actionTitle,
    actionDescription: r.actionDescription,
    startDate: toDate(r.startDate),
    endDate: toDate(r.endDate),
    progress: r.progress,
    state: r.state as "SZKIC" | "W_PLANIE",
  };
}

class ImportWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportWriteError";
  }
}

function expectOne(count: number, what: string): void {
  if (count !== 1) throw new ImportWriteError(`Import plan is out of date: ${what} was not found`);
}

/**
 * A document created since the re-plan (the person opened the Goal Centre) hits the unique key:
 * the plan no longer matches the data, so the import is stale - HR previews the file again.
 */
async function createDocument(tx: Tx, employeeId: number, cycleId: number): Promise<{ id: number }> {
  try {
    return await tx.gedpDocument.create({ data: { employeeId, cycleId, status: STATUS_DRAFT }, select: { id: true } });
  } catch (error: unknown) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new ImportStaleError();
    throw error;
  }
}

/** Creates the missing documents (SZKIC + first history row + audit), once per person and cycle. */
async function ensureDocuments(tx: Tx, changes: readonly GoalsChange[], ctx: ApplyContext): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const { after } of changes) {
    const key = `${after.employeeId}:${after.cycleId}`;
    if (after.documentId !== null) ids.set(key, after.documentId);
    if (after.documentId !== null || ids.has(key)) continue;
    const created = await createDocument(tx, after.employeeId, after.cycleId);
    await tx.documentStatusHistory.create({
      data: { documentId: created.id, fromStatus: null, toStatus: STATUS_DRAFT, authorId: ctx.actorId },
    });
    await writeAuditMany(tx, [
      {
        actorId: ctx.actorId,
        entity: "gedp_document",
        entityId: created.id,
        action: "IMPORT_CREATE",
        after: { employeeId: after.employeeId, cycleId: after.cycleId, status: STATUS_DRAFT, importBatchId: ctx.batchId },
      },
    ]);
    ids.set(key, created.id);
  }
  return ids;
}

/** Inserts one new record; returns the id the audit row points at. */
async function create(tx: Tx, record: GoalsRecord, documentId: number): Promise<number> {
  switch (record.dataType) {
    case "performanceGoals":
      return (await tx.performanceGoal.create({ data: { documentId, ...performanceColumns(record) }, select: { id: true } })).id;
    case "developmentGoals":
      return (await tx.developmentGoal.create({ data: { documentId, ...developmentColumns(record) }, select: { id: true } })).id;
    case "groupGoals": {
      const data = { documentId, templateId: record.templateId, hsCommitment: record.hsCommitment };
      return (await tx.groupGoalAck.create({ data, select: { id: true } })).id;
    }
  }
}

/** Updates the changed columns of one record, pinned to its document; returns the audited id. */
async function update(tx: Tx, change: GoalsChange): Promise<number> {
  const { after } = change;
  const documentId = after.documentId as number;
  const data = changedColumns(change);
  switch (after.dataType) {
    case "performanceGoals": {
      const goalId = after.goalId as number;
      expectOne((await tx.performanceGoal.updateMany({ where: { id: goalId, documentId }, data })).count, `performance goal ${goalId}`);
      return goalId;
    }
    case "developmentGoals": {
      const goalId = after.goalId as number;
      expectOne((await tx.developmentGoal.updateMany({ where: { id: goalId, documentId }, data })).count, `development goal ${goalId}`);
      return goalId;
    }
    case "groupGoals": {
      const where = { documentId, templateId: after.templateId };
      expectOne((await tx.groupGoalAck.updateMany({ where, data })).count, `acknowledgement of template ${after.templateId}`);
      const ack = await tx.groupGoalAck.findUniqueOrThrow({ where: { documentId_templateId: where }, select: { id: true } });
      return ack.id;
    }
  }
}

const values = (fields: readonly FieldChange[], side: "before" | "after") => Object.fromEntries(fields.map((f) => [f.field, f[side]]));

function auditEntry(change: GoalsChange, entityId: number, documentId: number, ctx: ApplyContext): AuditEntry {
  const isNew = change.before === null;
  const { after } = change;
  const context = {
    documentId,
    importBatchId: ctx.batchId,
    // Which Group goal, like the form's audit (the diff fields alone do not say).
    ...(after.dataType === "groupGoals" ? { templateId: after.templateId, goalType: after.goalType } : {}),
    // HR ticked the override to change a document that is no longer a draft.
    ...(change.after.documentStatus === STATUS_DRAFT ? {} : { documentStatus: change.after.documentStatus, nonDraftOverride: true }),
  };
  return {
    actorId: ctx.actorId,
    entity: AUDIT_ENTITY[change.after.dataType],
    entityId,
    action: isNew ? "IMPORT_CREATE" : "IMPORT_UPDATE",
    before: isNew ? null : { documentId, ...values(change.fields, "before") },
    after: { ...values(change.fields, "after"), ...context },
  };
}

/** Applies a goals plan: missing documents, then each created / changed record, each audited. */
export async function applyGoals(tx: Tx, plan: ImportPlan<GoalsRecord>, ctx: ApplyContext): Promise<void> {
  const documentIds = await ensureDocuments(tx, [...plan.created, ...plan.changed], ctx);
  const entries: AuditEntry[] = [];
  for (const change of plan.created) {
    const documentId = documentIds.get(`${change.after.employeeId}:${change.after.cycleId}`) as number;
    entries.push(auditEntry(change, await create(tx, change.after, documentId), documentId, ctx));
  }
  for (const change of plan.changed) {
    entries.push(auditEntry(change, await update(tx, change), change.after.documentId as number, ctx));
  }
  for (let start = 0; start < entries.length; start += AUDIT_CHUNK_SIZE) {
    await writeAuditMany(tx, entries.slice(start, start + AUDIT_CHUNK_SIZE));
  }
}
