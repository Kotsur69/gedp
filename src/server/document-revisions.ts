import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import {
  diffPackage,
  PACKAGE_SNAPSHOT_VERSION,
  parsePackageSnapshot,
  type PackageGoalSnapshot,
  type PackageSnapshot,
  type RevisionKind,
} from "@/domain/document-revision";
import type { DocumentStatusValue } from "@/domain/document-status";
import { toIsoDate } from "@/server/goal-document";

// document_revision on the server (v2-12): snapshots of the package (performance goals, O1) and
// N+1's pending changes. Rules and layout: src/domain/document-revision.ts.
//
// - writeRevision runs inside every status transaction (src/server/workflow.ts), after the lock on
//   the document row: the version number is read and written under that lock, and the unique
//   (document_id, version) index refuses a second writer anyway. Append-only: the app role may
//   only SELECT and INSERT (migration 20261209090100).
// - beginPendingChanges runs inside every N+1 write to performance goals, BEFORE the goal changes.
//   D5 decision ("staged edits", the card's preferred design): N+1 writes the live rows; while the
//   approved document has pending changes, the owner's reads show the last APPROVED revision with
//   the live progress laid over it (performance-goals.ts loadPerformanceGoals), and the owner's
//   progress updates keep going to the live rows (goal-progress.ts), so none is lost when N+1 sends.
//   Simpler than a staging table: one source of truth, and N+1, N+2 and HR read the rows as they are.

type RevisionReader = Pick<Prisma.TransactionClient, "documentRevision">;
type SnapshotReader = Pick<Prisma.TransactionClient, "performanceGoal">;
type RevisionWriter = Pick<Prisma.TransactionClient, "performanceGoal" | "documentRevision">;
type PendingWriter = RevisionWriter & Pick<Prisma.TransactionClient, "documentStatusHistory" | "gedpDocument">;

const packageGoalSelect = {
  id: true,
  title: true,
  description: true,
  measures: true,
  startDate: true,
  dueDate: true,
  progress: true,
  targetTypeId: true,
  targetValue: true,
  weight: true,
  state: true,
  changedByManager: true,
  targetType: { select: { code: true } },
} satisfies Prisma.PerformanceGoalSelect;

type PackageGoalRow = Prisma.PerformanceGoalGetPayload<{ select: typeof packageGoalSelect }>;

function toPackageGoal(row: PackageGoalRow): PackageGoalSnapshot {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    measures: row.measures,
    startDate: toIsoDate(row.startDate),
    dueDate: toIsoDate(row.dueDate),
    progress: row.progress,
    targetTypeId: row.targetTypeId,
    targetTypeCode: row.targetType?.code ?? null,
    target: row.targetValue,
    weight: row.weight,
    state: row.state,
    changedByManager: row.changedByManager,
  };
}

/** The package as it is now: every performance goal of the document, cancelled ones included. */
export async function buildPackageSnapshot(db: SnapshotReader, documentId: number): Promise<PackageSnapshot> {
  const rows = await db.performanceGoal.findMany({ where: { documentId }, select: packageGoalSelect, orderBy: { id: "asc" } });
  return { version: PACKAGE_SNAPSHOT_VERSION, performanceGoals: rows.map(toPackageGoal) };
}

export interface RevisionInput {
  documentId: number;
  kind: RevisionKind;
  authorId: number;
}

/** Appends the next revision. Only inside a transaction that holds the document row FOR UPDATE. */
export async function writeRevision(
  tx: RevisionWriter,
  input: RevisionInput,
  snapshot?: PackageSnapshot,
): Promise<{ id: number; version: number }> {
  const { documentId, kind, authorId } = input;
  const last = await tx.documentRevision.findFirst({
    where: { documentId },
    orderBy: { version: "desc" },
    select: { version: true },
  });
  return tx.documentRevision.create({
    data: {
      documentId,
      version: (last?.version ?? 0) + 1,
      kind,
      authorId,
      snapshot: snapshot ?? (await buildPackageSnapshot(tx, documentId)),
    },
    select: { id: true, version: true },
  });
}

export interface RevisionRecord {
  id: number;
  version: number;
  kind: RevisionKind;
  authorId: number;
  createdAt: Date;
  snapshot: PackageSnapshot;
}

/** The newest revision of one of `kinds`, its snapshot validated; null when there is none. */
export async function latestRevision(
  db: RevisionReader,
  documentId: number,
  kinds: readonly RevisionKind[],
): Promise<RevisionRecord | null> {
  const row = await db.documentRevision.findFirst({
    where: { documentId, kind: { in: [...kinds] } },
    orderBy: { version: "desc" },
    select: { id: true, version: true, kind: true, authorId: true, createdAt: true, snapshot: true },
  });
  return row ? { ...row, snapshot: parsePackageSnapshot(row.snapshot) } : null;
}

/**
 * D5: the approved version an owner is shown while N+1's changes are unsent. beginPendingChanges
 * guarantees it exists; a missing one is a broken invariant, never a reason to show the owner N+1's
 * draft, so it fails loudly.
 */
export async function requireApprovedSnapshot(db: RevisionReader, documentId: number): Promise<PackageSnapshot> {
  const approved = await latestRevision(db, documentId, ["APPROVED"]);
  if (!approved) throw new Error(`D5: document ${documentId} has pending N+1 changes but no APPROVED revision`);
  return approved.snapshot;
}

/** Point 7 of v2-12: was this goal in any APPROVED revision? Then it is never hard-deleted. */
export async function wasGoalEverApproved(db: RevisionReader, documentId: number, goalId: number): Promise<boolean> {
  // A handful of revisions per document: parsed and checked here rather than by a JSONB query.
  const rows = await db.documentRevision.findMany({ where: { documentId, kind: "APPROVED" }, select: { snapshot: true } });
  return rows.some((row) => parsePackageSnapshot(row.snapshot).performanceGoals.some((goal) => goal.id === goalId));
}

export interface PendingTarget {
  documentId: number;
  employeeId: number;
  status: DocumentStatusValue | null;
  hasPendingChanges: boolean;
}

/**
 * Call under the document lock before N+1 changes a performance goal (D2, D5). Until this first
 * change the owner of an approved document sees its live rows, so those rows are the version D5 must
 * keep showing. The newest APPROVED revision is that version unless the rows changed since without a
 * status change - a document approved before v2-12 or imported as approved (no revision at all), or
 * an HR correction (HR-07) or a goals import after the approval. Then the live rows are stored as a
 * new APPROVED baseline, credited to whoever approved the document (status history), else the owner
 * (a goals import writes no history). Compared field by field (diffPackage): progress is left out,
 * the owner moves it all year. Then the document is marked as having pending changes.
 */
export async function beginPendingChanges(tx: PendingWriter, target: PendingTarget): Promise<void> {
  if (target.hasPendingChanges) return;
  const { documentId } = target;
  if (target.status === "ZATWIERDZONY") {
    const [approved, live] = await Promise.all([
      latestRevision(tx, documentId, ["APPROVED"]),
      buildPackageSnapshot(tx, documentId),
    ]);
    const isCurrent =
      approved !== null &&
      diffPackage(approved.snapshot.performanceGoals, live.performanceGoals).every((goal) => goal.kind === "UNCHANGED");
    if (!isCurrent) {
      // Ordered by id, the insert order under the row lock: a transaction that waited for the lock
      // may carry an earlier transaction timestamp than the one it waited for.
      const approval = await tx.documentStatusHistory.findFirst({
        where: { documentId, toStatus: "ZATWIERDZONY" },
        orderBy: { id: "desc" },
        select: { authorId: true },
      });
      await writeRevision(tx, { documentId, kind: "APPROVED", authorId: approval?.authorId ?? target.employeeId }, live);
    }
  }
  const marked = await tx.gedpDocument.updateMany({ where: { id: documentId }, data: { pendingManagerChanges: true } });
  // Cannot happen under the caller's row lock; kept so a lost write can never pass silently.
  if (marked.count !== 1) throw new Error(`pending N+1 changes: document ${documentId} was not marked`);
}
