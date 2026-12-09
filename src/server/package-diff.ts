import "server-only";
import type { PrismaClient } from "@/generated/prisma/client";
import {
  diffChoice,
  diffPackage,
  summarizeDiff,
  type ChangedGoal,
  type DiffPerspective,
  type DiffSummary,
  type PackageGoalSnapshot,
} from "@/domain/document-revision";
import { buildPackageSnapshot, latestRevision } from "@/server/document-revisions";
import { requireDocumentPermission, type Viewer } from "@/server/permissions";

// The diff each side of workflow v2 is shown (card v2-13; rules in src/domain/document-revision.ts
// diffChoice): the owner sees what N+1 sent back, N+1 sees their own unsent changes or what the
// owner changed after a hand-back. Read-only; the base is a stored revision, the current side the
// live rows (the owner only ever gets a diff when the live rows are theirs to see, D5).

export type PackageDiffReader = Pick<PrismaClient, "employee" | "gedpDocument" | "documentRevision" | "performanceGoal">;

export interface PackageDiffView {
  perspective: DiffPerspective;
  /** When the base revision was written (the send, approval or hand-back the goals are compared with). */
  baseCreatedAt: Date;
  /** Changed goals only: current goals in their order, then removed ones. */
  goals: ChangedGoal[];
  summary: DiffSummary;
}

function titledChanges(base: readonly PackageGoalSnapshot[], current: readonly PackageGoalSnapshot[]): ChangedGoal[] {
  const titles = new Map([...base, ...current].map((goal) => [goal.id, goal.title]));
  return diffPackage(base, current).flatMap((diff) =>
    diff.kind === "UNCHANGED" ? [] : [{ ...diff, kind: diff.kind, title: titles.get(diff.goalId) ?? "" }],
  );
}

/** The diff the viewer is shown on this document now, or null (none applies, or no base revision yet). */
export async function loadPackageDiff(
  db: PackageDiffReader,
  viewer: Viewer,
  documentId: number,
): Promise<PackageDiffView | null> {
  const access = await requireDocumentPermission(db, viewer, documentId, "view");
  const choice = diffChoice({
    status: access.status,
    isOwner: access.employeeId === viewer.id,
    isValidator: access.permissions.validate,
    hasPendingChanges: access.pendingManagerChanges,
  });
  if (!choice) return null;
  const [base, current] = await Promise.all([
    latestRevision(db, documentId, choice.baseKinds),
    buildPackageSnapshot(db, documentId),
  ]);
  // No base: a document sent before revisions existed, or never handed back - nothing to compare.
  if (!base) return null;
  const goals = titledChanges(base.snapshot.performanceGoals, current.performanceGoals);
  return { perspective: choice.perspective, baseCreatedAt: base.createdAt, goals, summary: summarizeDiff(goals) };
}
