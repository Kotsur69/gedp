import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  HR_CORRECTION_AUDIT_ACTION,
  HR_CREATE_AUDIT_ACTION,
  type HrCorrectionReasonErrorCode,
} from "@/domain/hr-correction";
import {
  isRatingValue,
  ratingFieldsShape,
  ratingIssues,
  refineRating,
  type RatingData,
  type RatingFieldIssue,
  type RatingInputErrorCode,
  type RatingValue,
} from "@/domain/rating";
import { writeAudit } from "@/server/audit";
import { lockDocumentRow, lockHrGoalDocument } from "@/server/goal-document";
import { flushHrCorrection, notifyHrCorrection, startHrCorrection } from "@/server/hr-correction";
import type { OutboxDb } from "@/server/mail/outbox";
import { enqueueRatingMail } from "@/server/mail/rating-mail";
import { NotFoundError, requireDocumentPermission, type Viewer } from "@/server/permissions";
import { scheduleFlush, type TransitionOptions } from "@/server/workflow";

// Ratings (card v2-19; plan v2 D10-D12): one rating per document - performance 1-5 and potential
// 1-5, a comment each, or "No rating". Rules and scales: src/domain/rating.ts.
//
// - Who writes: the validator (permissions.ts `validate`: the live N+1 or the WF-09 override, never
//   the owner, N+2 or HR as such), at any time and in any document status of an OPEN cycle (D12; a
//   closed cycle is read-only like everywhere else). Every save that changes something is audited
//   (entity "rating", before / after) and queues the N8 mail to the employee (mail/rating-mail.ts).
// - HR corrects through the HR panel (HR-07 pattern, hr-correction.ts): required reason, active HR
//   re-checked on the live row, never their own document, any cycle; audited as CREATE_BY_HR /
//   UPDATE_BY_HR with the reason, N7 mail to the owner and their N+1. HR keeps the rater (ratedBy).
// - Who reads: everyone with `view` on the document (owner, validator, every superior, HR); the
//   owner sees the rating as soon as it is saved (D11). Anyone else gets NotFoundError.
// - A save that changes nothing writes nothing: no audit row, no mail.
// The document lock (goal-document.ts lockDocumentRow) is taken first, so a concurrent status change,
// cycle close or manager change waits for the save and the permission read holds for the write.

export const RATING_ENTITY = "rating";
export const RATING_CREATE_AUDIT_ACTION = "CREATE";
export const RATING_UPDATE_AUDIT_ACTION = "UPDATE";

const MAX_INT4 = 2_147_483_647;
const documentIdSchema = z.number().int().min(1).max(MAX_INT4);

const validatorInputSchema = z
  .object({ documentId: documentIdSchema, ...ratingFieldsShape })
  .strict()
  .transform((input, ctx) => ({ documentId: input.documentId, rating: refineRating(input, ctx) }));

const hrInputSchema = z
  .object({ documentId: documentIdSchema, reason: z.unknown(), ...ratingFieldsShape })
  .strict()
  .transform((input, ctx) => ({ documentId: input.documentId, reason: input.reason, rating: refineRating(input, ctx) }));

export type RatingErrorCode = RatingInputErrorCode | "CYCLE_NOT_OPEN" | HrCorrectionReasonErrorCode;

export class RatingError extends Error {
  constructor(
    readonly code: RatingErrorCode,
    /** Field-level issues of an invalid payload, shown next to the inputs. */
    readonly issues: readonly RatingFieldIssue[] = [],
  ) {
    super(`Rating: ${code}`);
    this.name = "RatingError";
  }
}

function parseInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = ratingIssues(parsed.error);
  throw new RatingError(issues[0]?.code ?? "INVALID_INPUT", issues);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export const ratingSelect = {
  performanceRating: true,
  performanceComment: true,
  potentialRating: true,
  potentialComment: true,
  noRating: true,
  updatedAt: true,
  ratedBy: { select: { firstName: true, lastName: true } },
} satisfies Prisma.RatingSelect;

type RatingRow = Prisma.RatingGetPayload<{ select: typeof ratingSelect }>;
type RatingDataRow = Omit<RatingRow, "updatedAt" | "ratedBy">;

export interface RatingView extends RatingData {
  /** The validator who last saved it. */
  ratedByName: string;
  updatedAt: Date;
}

/** A stored value outside 1-5 means the CHECK was bypassed: fail loudly rather than show it. */
function storedValue(value: number | null, field: string): RatingValue | null {
  if (value === null) return null;
  if (!isRatingValue(value)) throw new Error(`rating.${field} holds ${value}, outside 1-5`);
  return value;
}

function toData(row: RatingDataRow): RatingData {
  return {
    performanceRating: storedValue(row.performanceRating, "performance_rating"),
    performanceComment: row.performanceComment,
    potentialRating: storedValue(row.potentialRating, "potential_rating"),
    potentialComment: row.potentialComment,
    noRating: row.noRating,
  };
}

/** A row loaded with ratingSelect, for the pages (document page, team list, review page). */
export function toRatingView(row: RatingRow): RatingView {
  return { ...toData(row), ratedByName: `${row.ratedBy.firstName} ${row.ratedBy.lastName}`, updatedAt: row.updatedAt };
}

export interface RatingPanel {
  rating: RatingView | null;
  /** The validator in an open cycle (D12): the "Oceń" button. */
  canRate: boolean;
}

/** The rating of a document for anyone with `view`; NotFoundError for everyone else. */
export async function loadRating(
  db: Pick<PrismaClient, "employee" | "gedpDocument">,
  viewer: Viewer,
  documentId: number,
): Promise<RatingPanel> {
  const access = await requireDocumentPermission(db, viewer, documentId, "view");
  const row = await db.gedpDocument.findUniqueOrThrow({
    where: { id: documentId },
    select: { cycle: { select: { status: true } }, rating: { select: ratingSelect } },
  });
  return {
    rating: row.rating ? toRatingView(row.rating) : null,
    canRate: access.permissions.validate && row.cycle.status === "OTWARTY",
  };
}

/** One year of the "My information > Ratings" page (v2-20). */
export interface OwnRating {
  documentId: number;
  cycleYear: number;
  rating: RatingView;
}

/**
 * v2-20: every rating of the signed-in person's own documents, newest cycle year first. Scoped by
 * the viewer's id alone (no id comes from the URL), so nobody else's rating can be reached; the
 * owner may always see their own rating (D11), in any cycle status.
 */
export async function loadOwnRatings(db: Pick<PrismaClient, "rating">, viewer: Viewer): Promise<OwnRating[]> {
  // Prisma drops an undefined filter value, which would widen this to every rating: refuse instead.
  if (!Number.isSafeInteger(viewer.id)) throw new Error(`loadOwnRatings: invalid viewer id ${String(viewer.id)}`);
  const rows = await db.rating.findMany({
    where: { document: { employeeId: viewer.id } },
    select: { ...ratingSelect, document: { select: { id: true, cycle: { select: { year: true } } } } },
    orderBy: { document: { cycle: { year: "desc" } } },
  });
  return rows.map(({ document, ...row }) => ({
    documentId: document.id,
    cycleYear: document.cycle.year,
    rating: toRatingView(row),
  }));
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;
export type RatingDb = Pick<PrismaClient, "$transaction"> & OutboxDb;

/** What a save did: false = the rating was already exactly this (nothing written, no mail). */
export interface RatingSaveResult {
  changed: boolean;
}

const sameRating = (a: RatingData, b: RatingData): boolean =>
  a.performanceRating === b.performanceRating &&
  a.performanceComment === b.performanceComment &&
  a.potentialRating === b.potentialRating &&
  a.potentialComment === b.potentialComment &&
  a.noRating === b.noRating;

interface WriteRequest {
  documentId: number;
  actorId: number;
  rating: RatingData;
  /** Validator saves become the rater; an HR correction keeps the existing one. */
  isHrCorrection: boolean;
  /** HR's reason, stored in the audit row next to the new values. */
  reason?: string;
}

function auditAction(isHrCorrection: boolean, isUpdate: boolean): string {
  if (isHrCorrection) return isUpdate ? HR_CORRECTION_AUDIT_ACTION : HR_CREATE_AUDIT_ACTION;
  return isUpdate ? RATING_UPDATE_AUDIT_ACTION : RATING_CREATE_AUDIT_ACTION;
}

/** Under the document lock: insert or update, then the audit row. False = nothing changed. */
async function writeRating(tx: Tx, request: WriteRequest): Promise<boolean> {
  const { documentId, actorId, rating, isHrCorrection } = request;
  const existing = await tx.rating.findUnique({
    where: { documentId },
    select: { id: true, performanceRating: true, performanceComment: true, potentialRating: true, potentialComment: true, noRating: true },
  });
  const before = existing ? toData(existing) : null;
  if (before && sameRating(before, rating)) return false;

  const saved = existing
    ? await tx.rating.update({
        where: { documentId },
        // The adapter pins the session to UTC (db-adapter.ts), so a client-side instant is stored as is.
        data: { ...rating, ...(isHrCorrection ? {} : { ratedById: actorId }), updatedAt: new Date() },
        select: { id: true },
      })
    : await tx.rating.create({ data: { documentId, ...rating, ratedById: actorId }, select: { id: true } });

  await writeAudit(tx, {
    actorId,
    entity: RATING_ENTITY,
    entityId: saved.id,
    action: auditAction(isHrCorrection, existing !== null),
    // documentId in both snapshots: the audit viewer finds the person through it (audit-log.ts).
    before: before ? { documentId, ...before } : undefined,
    after: { documentId, ...rating, ...(request.reason === undefined ? {} : { reason: request.reason }) },
  });
  return true;
}

/**
 * N+1 (or the WF-09 override) saves the rating: `{ documentId, performanceRating, performanceComment,
 * potentialRating, potentialComment, noRating }`. Throws RatingError (payload, closed cycle),
 * NotFoundError (missing or invisible document) or ForbiddenError (visible, but not the validator).
 */
export async function saveRatingAsValidator(
  db: RatingDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<RatingSaveResult> {
  const { documentId, rating } = parseInput(validatorInputSchema, input);
  const saveId = randomUUID();
  const { changed, notificationIds } = await db.$transaction(async (tx) => {
    const locked = await lockDocumentRow(tx, documentId);
    // Missing documents fall through to the permission check, which reports them as not found.
    const access = await requireDocumentPermission(tx, viewer, documentId, "validate");
    if (!locked) throw new NotFoundError(`document ${documentId}`);
    if (locked.cycleStatus !== "OTWARTY") throw new RatingError("CYCLE_NOT_OPEN");
    if (!(await writeRating(tx, { documentId, actorId: viewer.id, rating, isHrCorrection: false }))) {
      return { changed: false, notificationIds: [] };
    }
    const ids = await enqueueRatingMail(
      tx,
      { saveId, documentId, employeeId: access.employeeId, actorId: viewer.id, cycleYear: locked.cycleYear },
      options.mail,
    );
    return { changed: true, notificationIds: ids };
  });
  scheduleFlush(db, notificationIds, options);
  return { changed };
}

/**
 * HR-07 for ratings: the same fields plus the required `reason`. Any cycle and status; never the HR
 * admin's own document. Throws RatingError (payload, reason), NotFoundError or ForbiddenError.
 */
export async function correctRatingAsHr(
  db: RatingDb,
  viewer: Viewer,
  input: unknown,
  options: TransitionOptions = {},
): Promise<RatingSaveResult> {
  const { documentId, reason, rating } = parseInput(hrInputSchema, input);
  const save = startHrCorrection(reason, (code) => new RatingError(code));
  const changed = await db.$transaction(async (tx) => {
    const document = await lockHrGoalDocument(tx, viewer, documentId);
    const written = await writeRating(tx, { documentId, actorId: viewer.id, rating, isHrCorrection: true, reason: save.reason });
    if (written) await notifyHrCorrection(tx, viewer, document, save, "RATING", options);
    return written;
  });
  flushHrCorrection(db, save, options);
  return { changed };
}
