import "server-only";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { moveToYear, parseIsoDate, toIsoDate } from "@/domain/calendar-date";
import { ownerSeesApprovedVersion } from "@/domain/document-status";
import { DEFAULT_TARGET_TYPE_CODE } from "@/domain/performance-goal";
import { writeAudit } from "@/server/audit";
import { requireApprovedSnapshot } from "@/server/document-revisions";
import { fromIsoDate, lockOwnGoalDocument, toIsoDate as dbDateToIso } from "@/server/goal-document";
import {
  auditRecord,
  goalSelect,
  MAX_GOALS_PER_DOCUMENT,
  PerformanceGoalError,
  toView,
  type PerformanceGoalView,
  type PerformanceGoalWriter,
} from "@/server/performance-goals";
import type { Viewer } from "@/server/permissions";

// G2-06: "kopiuj" next to "+" copies the person's performance goals of the previous cycle year
// into the current document as drafts. Same guarantees as every goal write (performance-goals.ts):
// document locked, owner only, cycle open and document not with the validator, one audit row per
// created goal, all in one transaction.
//
// What a copy keeps and resets [ZAŁ - eGEDP does not show the copied goal]:
// - kept: title, description, measures, target, weight, target type (the type with the same code in
//   the new cycle; falls back to "Tekst" when that cycle lacks it or HR has deactivated it; a target
//   is valid text for "Tekst", so the draft stays valid);
// - reset: state SZKIC, progress "Do rozpoczęcia", the N+1 marker;
// - due date: same day and month in the new year (29 Feb -> 28 Feb), so it lies inside the cycle.
// Cancelled goals are not copied. Copying twice creates the goals twice: the window says how many
// goals will be added before the person confirms.
// D5 (v2-12): the copy takes the goals the person sees. If last year's document is approved and N+1
// left unsent changes in it (e.g. the cycle closed meanwhile), that is its last APPROVED revision.

const MAX_INT4 = 2_147_483_647;
export const copyGoalsInputSchema = z.object({ documentId: z.number().int().min(1).max(MAX_INT4) }).strict();

/** What a copy takes from one of last year's goals (dates as stored: @db.Date at UTC midnight). */
interface CopySource {
  title: string;
  description: string | null;
  measures: string | null;
  startDate: Date | null;
  dueDate: Date | null;
  targetTypeCode: string | null;
  targetValue: string | null;
  weight: number | null;
}

type SourceReader = Pick<Prisma.TransactionClient, "gedpDocument" | "performanceGoal" | "documentRevision">;

/** The viewer's not-cancelled goals of the year before `cycleYear`, as the viewer sees them (D5). */
async function previousYearSources(db: SourceReader, employeeId: number, cycleYear: number): Promise<CopySource[]> {
  const previous = await db.gedpDocument.findFirst({
    where: { employeeId, cycle: { year: cycleYear - 1 } },
    select: { id: true, status: true, pendingManagerChanges: true },
  });
  if (!previous) return [];
  if (ownerSeesApprovedVersion(previous.status, previous.pendingManagerChanges)) {
    const approved = await requireApprovedSnapshot(db, previous.id);
    return approved.performanceGoals
      .filter((goal) => goal.state !== "ANULOWANY")
      .map((goal) => ({
        title: goal.title,
        description: goal.description,
        measures: goal.measures,
        startDate: fromIsoDate(goal.startDate),
        dueDate: fromIsoDate(goal.dueDate),
        targetTypeCode: goal.targetTypeCode,
        targetValue: goal.target,
        weight: goal.weight,
      }));
  }
  const rows = await db.performanceGoal.findMany({
    where: { documentId: previous.id, state: { not: "ANULOWANY" } },
    select: goalSelect,
    orderBy: { id: "asc" },
  });
  return rows.map((row) => ({
    title: row.title,
    description: row.description,
    measures: row.measures,
    startDate: row.startDate,
    dueDate: row.dueDate,
    targetTypeCode: row.targetType?.code ?? null,
    targetValue: row.targetValue,
    weight: row.weight,
  }));
}

export interface CopyableGoals {
  previousYear: number;
  count: number;
}

/** How many of the viewer's goals from the year before `cycleYear` a copy would add. */
export async function countCopyableGoals(
  db: Pick<PrismaClient, "gedpDocument" | "performanceGoal" | "documentRevision">,
  viewer: Viewer,
  cycleYear: number,
): Promise<CopyableGoals> {
  const sources = await previousYearSources(db, viewer.id, cycleYear);
  return { previousYear: cycleYear - 1, count: sources.length };
}

/**
 * A goal date (start or due) moved into `cycleYear`; null stays null. Both ends of the range move
 * the same way, so the order survives (29 Feb clamps to 28 Feb, never past the other end).
 */
export function copiedGoalDate(date: Date | null, cycleYear: number): Date | null {
  const iso = dbDateToIso(date);
  const day = iso === null ? null : parseIsoDate(iso);
  return day === null ? null : fromIsoDate(toIsoDate(moveToYear(day, cycleYear)));
}

/** Copies last year's goals into `documentId`; returns the created drafts in their original order. */
export async function copyPerformanceGoalsFromPreviousYear(
  db: PerformanceGoalWriter,
  viewer: Viewer,
  input: unknown,
): Promise<PerformanceGoalView[]> {
  const parsed = copyGoalsInputSchema.safeParse(input);
  if (!parsed.success) throw new PerformanceGoalError("INVALID_INPUT");
  const { documentId } = parsed.data;

  return db.$transaction(async (tx) => {
    const document = await lockOwnGoalDocument(tx, viewer, documentId, "PERFORMANCE");
    if (!document.isEditable) throw new PerformanceGoalError("NOT_EDITABLE");

    const sources = await previousYearSources(tx, viewer.id, document.cycleYear);
    if (sources.length === 0) throw new PerformanceGoalError("NOTHING_TO_COPY");
    const existing = await tx.performanceGoal.count({ where: { documentId } });
    if (existing + sources.length > MAX_GOALS_PER_DOCUMENT) throw new PerformanceGoalError("TOO_MANY_GOALS");

    // HR-05: each cycle has its own target type list, so a source type is matched by code in the
    // new cycle; a code that is missing or inactive there falls back to the default "Tekst".
    const types = await tx.targetType.findMany({
      where: { cycleId: document.cycleId, OR: [{ isActive: true }, { code: DEFAULT_TARGET_TYPE_CODE }] },
      select: { id: true, code: true, isActive: true },
    });
    const fallbackTypeId = types.find((type) => type.code === DEFAULT_TARGET_TYPE_CODE)?.id;
    if (fallbackTypeId === undefined) throw new PerformanceGoalError("DEFAULT_TARGET_TYPE_MISSING");
    const activeTypeIdByCode = new Map(types.filter((type) => type.isActive).map((type) => [type.code, type.id]));

    const created: PerformanceGoalView[] = [];
    for (const source of sources) {
      const ownTypeId = source.targetTypeCode === null ? undefined : activeTypeIdByCode.get(source.targetTypeCode);
      const row = await tx.performanceGoal.create({
        data: {
          documentId,
          title: source.title,
          description: source.description,
          measures: source.measures,
          startDate: copiedGoalDate(source.startDate, document.cycleYear),
          dueDate: copiedGoalDate(source.dueDate, document.cycleYear),
          progress: 0,
          targetTypeId: ownTypeId ?? fallbackTypeId,
          targetValue: source.targetValue,
          weight: source.weight,
          state: "SZKIC",
        },
        select: goalSelect,
      });
      const goal = toView(row);
      await writeAudit(tx, {
        actorId: viewer.id,
        entity: "performance_goal",
        entityId: goal.id,
        action: "COPY",
        after: auditRecord(goal),
      });
      created.push(goal);
    }
    return created;
  });
}
