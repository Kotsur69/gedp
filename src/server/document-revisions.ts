import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import {
  applyHrCorrections,
  diffPackage,
  OWNER_VERSION_KINDS,
  PACKAGE_SNAPSHOT_VERSION,
  parsePackageSnapshot,
  summarizeDiff,
  type DiffSummary,
  type HrGoalCorrection,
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
//   document has pending changes, the owner's reads show the owner's version - the newest SENT or
//   APPROVED revision (v2-13: in validation too) - with the live progress laid over it
//   (performance-goal-view.ts loadPerformanceGoals), and the owner's progress updates keep going to
//   the live rows (goal-progress.ts), so none is lost when N+1 sends.
//   Simpler than a staging table: one source of truth, and N+1, N+2 and HR read the rows as they are.
// - writeHrCorrectionRevision (v2-17) runs inside every HR correction of a performance goal; every
//   base latestRevision returns has the HR corrections written after it applied (applyHrCorrections).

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

/** v2-17: also built from a goal writer's row (performance-goal-view.ts goalSelect is a superset). */
export function toPackageGoal(row: PackageGoalRow): PackageGoalSnapshot {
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

/** The HR corrections written after revision `afterVersion`, oldest first (v2-17). */
async function hrCorrectionsAfter(db: RevisionReader, documentId: number, afterVersion: number): Promise<HrGoalCorrection[]> {
  // A handful of rows per document: filtered and ordered here rather than in the query.
  const rows = await db.documentRevision.findMany({
    where: { documentId, kind: "HR_CORRECTION" },
    select: { version: true, snapshot: true },
  });
  return rows
    .filter((row) => row.version > afterVersion)
    .sort((a, b) => a.version - b.version)
    .flatMap((row) => {
      const { correction } = parsePackageSnapshot(row.snapshot);
      return correction ? [correction] : [];
    });
}

/**
 * The newest revision of one of `kinds`, its snapshot validated; null when there is none. v2-17: with
 * the HR corrections written after it applied to its goals, so every reader compares against what the
 * parties agreed as HR has corrected it - never against something HR has since overruled.
 */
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
  if (!row) return null;
  const snapshot = parsePackageSnapshot(row.snapshot);
  const corrections = await hrCorrectionsAfter(db, documentId, row.version);
  if (corrections.length === 0) return { ...row, snapshot };
  return { ...row, snapshot: { ...snapshot, performanceGoals: applyHrCorrections(snapshot.performanceGoals, corrections) } };
}

/**
 * v2-17: appends an HR_CORRECTION revision - the package after HR's change plus the corrected goal's
 * before / after. Inside the correction's transaction, which holds the document row FOR UPDATE.
 */
export async function writeHrCorrectionRevision(
  tx: RevisionWriter,
  input: { documentId: number; authorId: number; correction: HrGoalCorrection },
): Promise<void> {
  const live = await buildPackageSnapshot(tx, input.documentId);
  await writeRevision(
    tx,
    { documentId: input.documentId, kind: "HR_CORRECTION", authorId: input.authorId },
    { ...live, correction: input.correction },
  );
}

/**
 * D5: the owner's version (newest SENT / APPROVED revision) an owner is shown while N+1's changes are
 * unsent. beginPendingChanges guarantees it exists and matches the rows N+1 started from; a missing
 * one is a broken invariant, never a reason to show the owner N+1's draft, so it fails loudly.
 */
export async function requireOwnerVersion(db: RevisionReader, documentId: number): Promise<PackageSnapshot> {
  const version = await latestRevision(db, documentId, OWNER_VERSION_KINDS);
  if (!version) throw new Error(`D5: document ${documentId} has pending N+1 changes but no SENT or APPROVED revision`);
  return version.snapshot;
}

/**
 * N4 (v2-14): counts of what N+1 hands the owner with `current` (the package as it is handed back),
 * against the owner's version - the same base the owner's diff screen uses (diffChoice OWNER).
 * Null when there is no owner's version (a document sent before revisions existed): like that
 * screen, the mail then shows no counts rather than counting every goal as new.
 */
export async function summarizeChangesForOwner(
  db: RevisionReader,
  documentId: number,
  current: PackageSnapshot,
): Promise<DiffSummary | null> {
  const base = await latestRevision(db, documentId, OWNER_VERSION_KINDS);
  if (!base) {
    console.warn(`[revisions] document ${documentId}: N+1 changes handed back without an owner's version, no counts`);
    return null;
  }
  return summarizeDiff(diffPackage(base.snapshot.performanceGoals, current.performanceGoals));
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

/** The revision a baseline is written as, by the status N+1 edits in. */
const BASELINE: Partial<Record<DocumentStatusValue, { kind: RevisionKind; historyStatus: DocumentStatusValue }>> = {
  DO_WALIDACJI: { kind: "SENT", historyStatus: "DO_WALIDACJI" },
  ZATWIERDZONY: { kind: "APPROVED", historyStatus: "ZATWIERDZONY" },
};

/**
 * Call under the document lock before N+1 changes a performance goal (D2, D5). Until this first
 * change the owner sees the live rows, so those rows are the version D5 must keep showing. The
 * newest SENT / APPROVED revision (v2-17: with the later HR corrections laid over it) is that version
 * unless the rows changed since without a status change - a document sent or approved before v2-12
 * or imported (no revision at all), an HR correction made before v2-17, or a goals import after the
 * send / approval. Then the live rows are stored as a
 * new baseline (SENT in validation, APPROVED on an approved document), credited to whoever moved the
 * document into its status (status history), else the owner (a goals import writes no history).
 * Compared field by field (diffPackage): progress is left out, the owner moves it all year. Then the
 * document is marked as having pending changes.
 */
export async function beginPendingChanges(tx: PendingWriter, target: PendingTarget): Promise<void> {
  if (target.hasPendingChanges) return;
  const { documentId } = target;
  const baseline = target.status === null ? undefined : BASELINE[target.status];
  if (baseline) {
    const [version, live] = await Promise.all([
      latestRevision(tx, documentId, OWNER_VERSION_KINDS),
      buildPackageSnapshot(tx, documentId),
    ]);
    const isCurrent =
      version !== null &&
      diffPackage(version.snapshot.performanceGoals, live.performanceGoals).every((goal) => goal.kind === "UNCHANGED");
    if (!isCurrent) {
      // Ordered by id, the insert order under the row lock: a transaction that waited for the lock
      // may carry an earlier transaction timestamp than the one it waited for.
      const entered = await tx.documentStatusHistory.findFirst({
        where: { documentId, toStatus: baseline.historyStatus },
        orderBy: { id: "desc" },
        select: { authorId: true },
      });
      await writeRevision(tx, { documentId, kind: baseline.kind, authorId: entered?.authorId ?? target.employeeId }, live);
    }
  }
  const marked = await tx.gedpDocument.updateMany({ where: { id: documentId }, data: { pendingManagerChanges: true } });
  // Cannot happen under the caller's row lock; kept so a lost write can never pass silently.
  if (marked.count !== 1) throw new Error(`pending N+1 changes: document ${documentId} was not marked`);
}
