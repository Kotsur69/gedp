import "server-only";
import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import type { DocumentStatus } from "@/generated/prisma/enums";
import { editScope, isDocumentStatus, type DocumentStatusValue } from "@/domain/document-status";
import { isPlanFull, type CycleGoalLimits } from "@/domain/performance-goal";
import {
  teamGoalInputSchema,
  type TeamGoalDelivery,
  type TeamGoalRefusal,
  type TeamGoalRefusalReason,
} from "@/domain/team-goal";
import { writeAudit } from "@/server/audit";
import { beginPendingChanges } from "@/server/document-revisions";
import type { OutboxDb } from "@/server/mail/outbox";
import { enqueueTeamGoalMail, type TeamGoalMailRecipient } from "@/server/mail/team-goal-mail";
import {
  goalColumns,
  loadTargetTypes,
  MAX_GOALS_PER_DOCUMENT,
  parseGoal,
  parseWithTypes,
  writeContext,
  type Tx,
} from "@/server/performance-goals";
import { auditRecord, goalSelect, toView } from "@/server/performance-goal-view";
import {
  accessSubjectSelect,
  decidePermissions,
  ForbiddenError,
  NotFoundError,
  permissionsFromRow,
  type Viewer,
} from "@/server/permissions";
import { handBackChangesToEmployee, scheduleFlush, type TransitionOptions } from "@/server/workflow";

// "Nowy cel zespołowy" (card v2-15, plan v2 D7, NEXT-02 / G2-07): N+1 assigns one performance goal to
// the people they validate (permission module: N+1 or the HR-set override, never anyone further down)
// and, with "Me too", to themselves. ONE transaction, all or nothing:
//
//   envelope + goal payload (PLAN rules without the cycle) -> recipients in the viewer's validate scope
//   -> open cycle -> missing SZKIC documents created (ensureOwnDocument pattern, authored by N+1) ->
//   every target document locked FOR UPDATE in id order, its cycle and owner FOR SHARE (as
//   goal-document.ts) -> permission and open cycle re-checked under the lock -> goal checked against
//   the cycle (target types, minimum weight) -> v2-05 limits per person -> writes -> one audit row
//   per goal -> N5 mails.
//
// Decisions (stated to Mati with the card):
// - Data model: every goal of one assignment shares performance_goal.cascade_group_id (a set value
//   is the cascade icon). With "Me too", N+1's own goal is the source and every copy points at it
//   (cascaded_from_id); without it there is no source row - a hidden source in N+1's document would
//   distort N+1's counters - and the group alone ties the copies together. Copies are independent
//   rows: changing one never touches the others.
// - Delivery: a package with the employee (SZKIC, ZWROCONY, ZMIENIONY_PRZEZ_N1, or new) gets the goal
//   straight into the plan. A package in DO_WALIDACJI or ZATWIERDZONY gets it as N+1's pending change
//   and the same save sends it to the employee (SEND_TO_EMPLOYEE), so the mail, the employee's screen
//   and the weight notice agree at once and N+1 does not have to open every document to send it.
//   Any other unsent change of N+1 in that package goes with it, as with the button.
// - Weights (Łukasz, 8.12.2026): no weight-total check here; the employee's send (WF-C4) needs the
//   exact sum. The goal's own weight follows the PLAN rules, the cycle minimum included.
// - Limits (v2-05): a person whose plan or document is full, who is inactive, or - for "Me too" - an
//   N+1 whose own plan is not editable, refuses the whole save with every such person and the reason.

export const TEAM_GOAL_AUDIT_ACTION = "CREATE_TEAM_GOAL";

/**
 * Prisma's interactive default is 5 s. A person whose plan goes back costs about fifteen statements
 * (baseline revision, goal, audit, status, history, revision, audit), so a whole team needs more:
 * 50 such people took 0.3 s on local Postgres (9.12.2026, team-goals.test.ts), several seconds at a
 * remote database's round trip. Locks are held meanwhile, as in every other writer.
 */
const TEAM_GOAL_TX_TIMEOUT_MS = 60_000;

export type TeamGoalErrorCode = "INVALID_INPUT" | "CYCLE_NOT_OPEN" | "RECIPIENTS_REFUSED";

const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;

export class TeamGoalError extends Error {
  readonly status: typeof HTTP_BAD_REQUEST | typeof HTTP_CONFLICT;

  constructor(
    readonly code: TeamGoalErrorCode,
    /** RECIPIENTS_REFUSED only: every person who cannot get the goal, with the reason. */
    readonly refusals: readonly TeamGoalRefusal[] = [],
  ) {
    super(`Team goal: ${code}`);
    this.name = "TeamGoalError";
    this.status = code === "INVALID_INPUT" ? HTTP_BAD_REQUEST : HTTP_CONFLICT;
  }
}

export interface TeamGoalCopy {
  employeeId: number;
  documentId: number;
  goalId: number;
  delivery: TeamGoalDelivery;
  /** The person's plan weight total with the goal in it (may exceed the required sum, D7). */
  weightTotal: number;
}

export interface TeamGoalAssignment {
  cascadeGroupId: string;
  /** N+1's own goal ("Me too"), the copies' source; null without it. */
  ownGoalId: number | null;
  copies: TeamGoalCopy[];
}

export type TeamGoalWriter = Pick<PrismaClient, "$transaction"> & OutboxDb;

function parseInput(viewer: Viewer, input: unknown) {
  const parsed = teamGoalInputSchema.safeParse(input);
  // The viewer never ticks themselves as a recipient: their own copy is "Me too".
  if (!parsed.success || parsed.data.recipientIds.includes(viewer.id)) throw new TeamGoalError("INVALID_INPUT");
  return parsed.data;
}

/**
 * Every recipient must be someone the viewer validates. Someone the viewer cannot even see is "not
 * found" (never reveal that an id exists); someone they only see - an indirect report (N+2 view),
 * or anyone for HR - is forbidden. Checked before any document is created for them.
 */
async function assertValidates(tx: Tx, viewer: Viewer, recipientIds: readonly number[]): Promise<void> {
  const rows = await tx.employee.findMany({ where: { id: { in: [...recipientIds] } }, select: accessSubjectSelect(viewer) });
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const id of recipientIds) {
    const row = byId.get(id);
    const permissions = row ? permissionsFromRow(viewer, row) : null;
    if (!permissions?.view) throw new NotFoundError(`employee ${id}`);
    if (!permissions.validate) throw new ForbiddenError("validate", `employee ${id}: team goal`);
  }
}

/**
 * The SZKIC document of every target person who has none yet, with its first history row and an
 * audit row, as ensureOwnDocument does on first open - authored by N+1. In employee id order with ON
 * CONFLICT DO NOTHING: a person opening Goal Centre at the same moment (or a second assignment) makes
 * this wait for that insert instead of failing, and two assignments insert in the same order.
 */
async function createMissingDocuments(tx: Tx, viewer: Viewer, cycleId: number, employeeIds: readonly number[]): Promise<void> {
  const existing = await tx.gedpDocument.findMany({
    where: { cycleId, employeeId: { in: [...employeeIds] } },
    select: { employeeId: true },
  });
  const has = new Set(existing.map((row) => row.employeeId));
  const missing = employeeIds.filter((id) => !has.has(id)).toSorted((a, b) => a - b);
  if (missing.length === 0) return;
  const created = await tx.gedpDocument.createManyAndReturn({
    data: missing.map((employeeId) => ({ employeeId, cycleId, status: "SZKIC" as const })),
    skipDuplicates: true,
    select: { id: true, employeeId: true },
  });
  for (const document of created) {
    await tx.documentStatusHistory.create({
      data: { documentId: document.id, fromStatus: null, toStatus: "SZKIC", authorId: viewer.id },
    });
    await writeAudit(tx, {
      actorId: viewer.id,
      entity: "gedp_document",
      entityId: document.id,
      action: "CREATE",
      after: { employeeId: document.employeeId, cycleId, status: "SZKIC", trigger: TEAM_GOAL_AUDIT_ACTION },
    });
  }
}

interface LockedTarget extends CycleGoalLimits {
  documentId: number;
  employeeId: number;
  documentStatus: string;
  hasPendingChanges: boolean;
  cycleStatus: string;
  cycleYear: number;
  requiredWeightSum: number;
  managerId: number | null;
  validatorOverrideId: number | null;
  isActive: boolean;
  isWhiteCollar: boolean;
  email: string;
}

/**
 * Locks every target document FOR UPDATE and its cycle and owner FOR SHARE, in document id order -
 * the same document -> cycle -> employee order as every other writer, and a fixed order across the
 * set, so two assignments over the same people queue instead of deadlocking.
 */
async function lockTargets(tx: Tx, cycleId: number, employeeIds: readonly number[]): Promise<LockedTarget[]> {
  const documents = await tx.gedpDocument.findMany({
    where: { cycleId, employeeId: { in: [...employeeIds] } },
    select: { id: true },
  });
  if (documents.length !== employeeIds.length) throw new Error("team goal: a target document is missing after creation");
  // Int4 ids read from the database, bound as parameters by Prisma.join.
  return tx.$queryRaw<LockedTarget[]>`
    SELECT d.id AS "documentId", d.employee_id AS "employeeId", d.status::text AS "documentStatus",
      d.pending_manager_changes AS "hasPendingChanges", c.status::text AS "cycleStatus", c.year AS "cycleYear",
      c.max_performance_goals AS "maxPerformanceGoals", c.max_development_goals AS "maxDevelopmentGoals",
      c.min_goal_weight AS "minGoalWeight", c.required_weight_sum AS "requiredWeightSum",
      e.manager_id AS "managerId", e.validator_override_id AS "validatorOverrideId",
      e.is_active AS "isActive", e.is_white_collar AS "isWhiteCollar", e.email AS "email"
    FROM gedp_document d JOIN cycle c ON c.id = d.cycle_id JOIN employee e ON e.id = d.employee_id
    WHERE d.id IN (${Prisma.join(documents.map((document) => document.id))})
    ORDER BY d.id
    FOR UPDATE OF d FOR SHARE OF c, e`;
}

interface PlanTotals {
  goals: number;
  inPlan: number;
  weightInPlan: number;
}

const NO_GOALS: PlanTotals = { goals: 0, inPlan: 0, weightInPlan: 0 };

/** Per target document: all goals (technical maximum) and those in the plan, with their weight. */
async function planTotals(tx: Tx, documentIds: readonly number[]): Promise<(documentId: number) => PlanTotals> {
  const rows = await tx.performanceGoal.groupBy({
    by: ["documentId", "state"],
    where: { documentId: { in: [...documentIds] } },
    _count: { _all: true },
    _sum: { weight: true },
  });
  const totals = new Map<number, PlanTotals>();
  for (const row of rows) {
    const total = totals.get(row.documentId) ?? NO_GOALS;
    const isInPlan = row.state === "W_PLANIE";
    totals.set(row.documentId, {
      goals: total.goals + row._count._all,
      inPlan: total.inPlan + (isInPlan ? row._count._all : 0),
      weightInPlan: total.weightInPlan + (isInPlan ? (row._sum.weight ?? 0) : 0),
    });
  }
  return (documentId) => totals.get(documentId) ?? NO_GOALS;
}

interface PlannedTarget {
  target: LockedTarget;
  status: DocumentStatusValue;
  delivery: TeamGoalDelivery;
  weightInPlan: number;
}

/** How the package takes the goal; null when it cannot (only N+1's own package, when not editable). */
function deliveryFor(status: DocumentStatusValue, isSelf: boolean): TeamGoalDelivery | null {
  if (editScope("PERFORMANCE", status, true) === "FULL") return "ADDED_TO_PLAN";
  // N+1 never changes their own package as its validator; a report's package in validation or approved.
  return isSelf ? null : "SENT_TO_EMPLOYEE";
}

function refusalOf(target: LockedTarget, delivery: TeamGoalDelivery | null, totals: PlanTotals): TeamGoalRefusalReason | null {
  if (!target.isActive || !target.isWhiteCollar) return "INACTIVE";
  if (delivery === null) return "NOT_EDITABLE";
  if (totals.goals >= MAX_GOALS_PER_DOCUMENT) return "TOO_MANY_GOALS";
  if (isPlanFull(totals.inPlan, target.maxPerformanceGoals)) return "GOALS_MAX_REACHED";
  return null;
}

/** v2-05 and the person's state, per target; every refusal is collected, never the first only. */
function planTargets(viewer: Viewer, targets: readonly LockedTarget[], totalsOf: (documentId: number) => PlanTotals) {
  const planned: PlannedTarget[] = [];
  const refusals: TeamGoalRefusal[] = [];
  for (const target of targets) {
    const status = isDocumentStatus(target.documentStatus) ? target.documentStatus : null;
    if (status === null) throw new Error(`team goal: document ${target.documentId} has an unknown status`);
    const delivery = deliveryFor(status, target.employeeId === viewer.id);
    const totals = totalsOf(target.documentId);
    const reason = refusalOf(target, delivery, totals);
    // refusalOf answers NOT_EDITABLE whenever there is no delivery; the check only narrows the type.
    if (reason === null && delivery !== null) {
      planned.push({ target, status, delivery, weightInPlan: totals.weightInPlan });
    } else {
      refusals.push({ employeeId: target.employeeId, reason: reason ?? "NOT_EDITABLE" });
    }
  }
  return { planned, refusals };
}

/** Under the locks: the cycle is still open and the viewer still validates every recipient. */
function assertStillAllowed(viewer: Viewer, targets: readonly LockedTarget[]): LockedTarget {
  const [first] = targets;
  if (!first || first.cycleStatus !== "OTWARTY") throw new TeamGoalError("CYCLE_NOT_OPEN");
  for (const target of targets) {
    if (target.employeeId === viewer.id) continue;
    const subject = { employeeId: target.employeeId, managerId: target.managerId, validatorOverrideId: target.validatorOverrideId };
    if (!decidePermissions(viewer, subject, false).validate) {
      throw new ForbiddenError("validate", `employee ${target.employeeId}: team goal`);
    }
  }
  return first;
}

/**
 * "Nowy cel zespołowy": one goal, the same weight, for every ticked person the viewer validates
 * (and the viewer with "Me too"). Throws PerformanceGoalError for the goal's fields (400, the form
 * shows them), TeamGoalError (INVALID_INPUT 400; CYCLE_NOT_OPEN, RECIPIENTS_REFUSED 409), and
 * NotFoundError / ForbiddenError for a recipient outside the viewer's validate scope. The N5 mails
 * commit with the goals and are sent after the commit (options.schedule: Next's `after`).
 */
export async function assignTeamGoal(
  db: TeamGoalWriter,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<TeamGoalAssignment> {
  const { cycleId, recipientIds, includeSelf, goal } = parseInput(viewer, input);
  // Payload errors are refused before any database call; the cycle's rules follow under the lock.
  parseGoal("PLAN", goal);
  const targetIds = includeSelf ? [...recipientIds, viewer.id] : [...recipientIds];

  const { assignment, notificationIds } = await db.$transaction(async (tx) => {
    await assertValidates(tx, viewer, recipientIds);
    const cycle = await tx.cycle.findUnique({ where: { id: cycleId }, select: { status: true } });
    if (cycle?.status !== "OTWARTY") throw new TeamGoalError("CYCLE_NOT_OPEN");
    await createMissingDocuments(tx, viewer, cycleId, targetIds);
    const targets = await lockTargets(tx, cycleId, targetIds);
    const first = assertStillAllowed(viewer, targets);

    const limits: CycleGoalLimits = {
      maxPerformanceGoals: first.maxPerformanceGoals,
      maxDevelopmentGoals: first.maxDevelopmentGoals,
      minGoalWeight: first.minGoalWeight,
    };
    const context = writeContext({ cycleYear: first.cycleYear, limits }, await loadTargetTypes(tx, cycleId, null));
    const columns = goalColumns(parseWithTypes("PLAN", goal, context), "PLAN");

    const { planned, refusals } = planTargets(viewer, targets, await planTotals(tx, targets.map((t) => t.documentId)));
    if (refusals.length > 0) throw new TeamGoalError("RECIPIENTS_REFUSED", refusals);

    const written = await writeGoals(tx, viewer, planned, columns);
    const manager = await tx.employee.findUniqueOrThrow({ where: { id: viewer.id }, select: { firstName: true, lastName: true } });
    const mailIds = await enqueueTeamGoalMail(
      tx,
      {
        cascadeGroupId: written.assignment.cascadeGroupId,
        managerName: `${manager.firstName} ${manager.lastName}`,
        cycleYear: first.cycleYear,
        requiredWeightSum: first.requiredWeightSum,
        recipients: written.mail,
      },
      options.mail,
    );
    return { assignment: written.assignment, notificationIds: mailIds };
  }, { timeout: TEAM_GOAL_TX_TIMEOUT_MS });
  scheduleFlush(db, notificationIds, options);
  return assignment;
}

type GoalColumns = ReturnType<typeof goalColumns>;

/** N+1's own goal first (the copies' source), then one copy per recipient; every goal is audited. */
async function writeGoals(tx: Tx, viewer: Viewer, planned: readonly PlannedTarget[], columns: GoalColumns) {
  const cascadeGroupId = randomUUID();
  const own = planned.find((item) => item.target.employeeId === viewer.id);
  const ownGoalId = own ? await writeOne(tx, viewer, own, { ...columns, cascadeGroupId, cascadedFromId: null }, false) : null;

  const copies: TeamGoalCopy[] = [];
  const mail: TeamGoalMailRecipient[] = [];
  for (const item of planned) {
    if (item === own) continue;
    const { target, delivery } = item;
    const isSentBack = delivery === "SENT_TO_EMPLOYEE";
    if (isSentBack) {
      await beginPendingChanges(tx, {
        documentId: target.documentId,
        employeeId: target.employeeId,
        status: item.status,
        hasPendingChanges: target.hasPendingChanges,
      });
    }
    const goalId = await writeOne(tx, viewer, item, { ...columns, cascadeGroupId, cascadedFromId: ownGoalId }, true);
    if (isSentBack) {
      await handBackChangesToEmployee(tx, viewer, {
        documentId: target.documentId,
        from: item.status,
        hadPendingChanges: target.hasPendingChanges,
        auditContext: { trigger: TEAM_GOAL_AUDIT_ACTION, cascadeGroupId },
      });
    }
    const status: DocumentStatus = isSentBack ? "ZMIENIONY_PRZEZ_N1" : item.status;
    const weightTotal = item.weightInPlan + (columns.weight ?? 0);
    copies.push({ employeeId: target.employeeId, documentId: target.documentId, goalId, delivery, weightTotal });
    mail.push({ employeeId: target.employeeId, email: target.email, delivery, status, weightTotal });
  }
  return { assignment: { cascadeGroupId, ownGoalId, copies }, mail };
}

async function writeOne(
  tx: Tx,
  viewer: Viewer,
  item: PlannedTarget,
  columns: GoalColumns & { cascadeGroupId: string; cascadedFromId: number | null },
  isCopy: boolean,
): Promise<number> {
  const row = await tx.performanceGoal.create({
    data: { documentId: item.target.documentId, ...columns, changedByManager: isCopy },
    select: goalSelect,
  });
  const view = toView(row);
  await writeAudit(tx, {
    actorId: viewer.id,
    entity: "performance_goal",
    entityId: view.id,
    action: TEAM_GOAL_AUDIT_ACTION,
    after: {
      ...auditRecord(view),
      changedByManager: view.changedByManager,
      cascadeGroupId: columns.cascadeGroupId,
      cascadedFromId: columns.cascadedFromId,
      employeeId: item.target.employeeId,
      delivery: item.delivery,
    },
  });
  return view.id;
}
