import "server-only";
import type { PrismaClient } from "@/generated/prisma/client";
import type { CycleStatus, DocumentStatus } from "@/generated/prisma/enums";
import type { DevelopmentGoalContext } from "@/domain/development-goal";
import type { TargetTypeOption } from "@/domain/performance-goal";
import { loadDevelopmentGoalContext, loadDevelopmentGoals, type DevelopmentGoalView } from "./development-goals";
import { loadGroupGoals, type GroupGoalView } from "./group-goals";
import { loadGoalFormContext, loadPerformanceGoals, type PerformanceGoalView } from "./performance-goals";
import { requireDocumentPermission, type Viewer } from "./permissions";
import { ratingSelect, toRatingView, type RatingView } from "./ratings";
import { loadStatusHistory, type StatusHistoryEntry } from "./workflow";

// v2-18: the whole GEDP document on one page (like eGEDP's "Document" screen, M4 minus "Roles &
// responsibilities", D16), for reading and printing. Read-only for everyone: changes stay in Goal
// Centre, the team view and the HR panel. Who may open it is the permission module's `view`:
// the owner, N+1, an HR-set substitute validator, every superior (N+2 and above) and HR. Anyone
// else gets NotFoundError, so a hand-typed id never reveals that the document exists.
// Each part comes from the same loader its own screen uses, so the page cannot drift from them:
// the owner sees their own version of the package while N+1's unsent changes wait (D5).

export type DocumentSheetDb = PrismaClient;

export interface DocumentSheetOwner {
  fullName: string;
  amei: string;
  position: string | null;
  department: string | null;
  /** Live N+1 (employee.managerId); null for someone at the top of the structure. */
  managerName: string | null;
}

export interface DocumentSheet {
  documentId: number;
  status: DocumentStatus;
  cycle: { id: number; year: number; status: CycleStatus };
  owner: DocumentSheetOwner;
  groupGoals: GroupGoalView[];
  /** Drafts and goals in the plan, oldest first. */
  performanceGoals: PerformanceGoalView[];
  /** Cancelled performance goals, shown apart in a collapsed list. */
  cancelledPerformanceGoals: PerformanceGoalView[];
  /** Every target type the goals use (also ones HR has since deactivated), for their names. */
  targetTypes: readonly TargetTypeOption[];
  developmentGoals: DevelopmentGoalView[];
  cancelledDevelopmentGoals: DevelopmentGoalView[];
  developmentContext: DevelopmentGoalContext;
  /** WF-06, oldest first. */
  history: StatusHistoryEntry[];
  /** v2-19: N+1's rating, null until saved; everyone who may open the page sees it (D11). */
  rating: RatingView | null;
}

const fullName = (person: { firstName: string; lastName: string }): string => `${person.firstName} ${person.lastName}`;

const isCancelled = (goal: { state: string }): boolean => goal.state === "ANULOWANY";

/** Splits a part into the goals that count and the cancelled ones (kept in their order). */
function splitCancelled<T extends { state: string }>(goals: readonly T[]): [T[], T[]] {
  return [goals.filter((goal) => !isCancelled(goal)), goals.filter(isCancelled)];
}

/** Everything the document page shows. Throws NotFoundError when the viewer may not see it. */
export async function loadDocumentSheet(db: DocumentSheetDb, viewer: Viewer, documentId: number): Promise<DocumentSheet> {
  // First: nothing else is read for a viewer who may not see the document. The part loaders below
  // check again on purpose - each reads with the viewer, which is what gives the owner D5.
  await requireDocumentPermission(db, viewer, documentId, "view");
  const { cycle, employee, rating } = await db.gedpDocument.findUniqueOrThrow({
    where: { id: documentId },
    select: {
      cycle: { select: { id: true, year: true, status: true } },
      employee: {
        select: {
          firstName: true,
          lastName: true,
          amei: true,
          position: true,
          department: true,
          manager: { select: { firstName: true, lastName: true } },
        },
      },
      rating: { select: ratingSelect },
    },
  });
  const [group, performance, development, developmentContext, history] = await Promise.all([
    loadGroupGoals(db, viewer, documentId, cycle.status),
    loadPerformanceGoals(db, viewer, documentId, cycle.status),
    loadDevelopmentGoals(db, viewer, documentId, cycle.status),
    loadDevelopmentGoalContext(db, cycle),
    loadStatusHistory(db, documentId),
  ]);
  const usedTypeIds = performance.goals.flatMap((goal) => (goal.targetTypeId === null ? [] : [goal.targetTypeId]));
  const { targetTypes } = await loadGoalFormContext(db, cycle.year, usedTypeIds);
  const [performanceGoals, cancelledPerformanceGoals] = splitCancelled(performance.goals);
  const [developmentGoals, cancelledDevelopmentGoals] = splitCancelled(development.goals);
  return {
    documentId,
    // Read with the performance goals (the package, O1), so status and goals belong together.
    status: performance.status,
    cycle,
    owner: {
      fullName: fullName(employee),
      amei: employee.amei,
      position: employee.position,
      department: employee.department,
      managerName: employee.manager ? fullName(employee.manager) : null,
    },
    groupGoals: group.goals,
    performanceGoals,
    cancelledPerformanceGoals,
    targetTypes,
    developmentGoals,
    cancelledDevelopmentGoals,
    developmentContext,
    history,
    rating: rating ? toRatingView(rating) : null,
  };
}

/** Id of the person's own document in the given cycle year (/document), or null before it exists. */
export async function findOwnDocumentId(
  db: Pick<PrismaClient, "gedpDocument">,
  employeeId: number,
  year: number,
): Promise<number | null> {
  const row = await db.gedpDocument.findFirst({ where: { employeeId, cycle: { year } }, select: { id: true } });
  return row?.id ?? null;
}
