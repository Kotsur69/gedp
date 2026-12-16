import "server-only";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { isDemoMode } from "@/server/demo-config";
import {
  getMailer,
  MAIL_SEND_TIMEOUT_MS,
  MailRejectedError,
  MailTimeoutError,
  parseMailMessage,
  withTimeout,
  type Mailer,
} from "./mailer";

// Transactional notification outbox (v2-10, plan v2 section 3). Delivery must not be lost:
//   1. enqueueNotifications(tx, ...) writes the composed mail INSIDE the action's transaction, so the
//      row exists exactly when the action committed - a crash after the commit loses nothing.
//   2. flushNotifications(db, ids) sends those rows right after the commit, off the user's request.
//   3. retryDueNotifications(db) sends whatever is still due; the cron route /api/cron/outbox calls it
//      in batches through drainDueNotifications (v2-10a).
// Claiming is one UPDATE over a FOR UPDATE SKIP LOCKED CTE that also pushes next_attempt_at to
// the end of a lease, so two dispatchers never hold the same row, and a dispatcher that died
// mid-send only delays the row by the lease. Delivery is at least once: a send that succeeded right
// before a crash is sent again after the lease. Every result is fenced on the claim's attempt
// number, so a dispatcher whose lease ran out cannot overwrite a newer claim. A row is claimed at
// most MAX_SEND_ATTEMPTS times: one whose last claim died mid-send is reaped as FAILED.
// Every instant (due check, lease end, retry time, sent_at) is the database's clock (v2-10c): an app
// instance whose clock runs ahead could otherwise see a live lease as over and send twice.
// Failed rows are visible with SQL only for now (README "Notification outbox").

/**
 * Claims per row before it is marked FAILED for good. With the backoff below the last attempt comes
 * about 8.5 hours after the first, so an SMTP outage of a working day does not lose the mail.
 */
export const MAX_SEND_ATTEMPTS = 10;
/** Delay after the first failed attempt; doubles with every attempt (1, 2, 4 ... 256 min, max 6 h). */
export const RETRY_BASE_DELAY_MS = 60_000;
export const RETRY_MAX_DELAY_MS = 6 * 60 * 60_000;
/**
 * A claimed row is hidden from other dispatchers this long. Far above one send (MAIL_SEND_TIMEOUT_MS):
 * a timed-out pooled send may still complete, and a shorter lease would invite a duplicate.
 */
export const CLAIM_LEASE_MS = 5 * 60_000;
/** Rows one dispatch claims at most (the cron calls again for the rest). */
export const DISPATCH_BATCH_SIZE = 50;
/**
 * Sends in flight per dispatch. The SMTP pool holds about 5 connections; time spent queued for one
 * counts against MAIL_SEND_TIMEOUT_MS, so more would time out sends that later go through anyway.
 */
export const SEND_CONCURRENCY = 5;
/** last_error_code of a row whose final claim never reported back (the process died mid-send). */
export const LEASE_EXHAUSTED = "LeaseExhausted";
const MAX_ERROR_CODE_LENGTH = 100;
const MAX_DEDUPE_KEY_LENGTH = 200;
// Mirrors notification_outbox_kind_check: "wf07.toValidate", safe to log.
const KIND = /^[a-z0-9]+(\.[a-zA-Z0-9]+)*$/;

export interface OutboxMessage {
  kind: string;
  /** The employee the mail is for; null for an address outside the employee table. */
  recipientEmployeeId: number | null;
  to: string;
  subject: string;
  text: string;
  /** Same key twice = the same notification: the second enqueue is a no-op. */
  dedupeKey: string | null;
}

export type OutboxWriter = Pick<Prisma.TransactionClient, "notificationOutbox">;

export class OutboxMessageError extends Error {
  constructor(field: string) {
    super(`invalid outbox message: ${field}`);
    this.name = "OutboxMessageError";
  }
}

function toRow(message: OutboxMessage): Prisma.NotificationOutboxCreateManyInput {
  if (!KIND.test(message.kind)) throw new OutboxMessageError("kind");
  if (message.dedupeKey !== null && (message.dedupeKey === "" || message.dedupeKey.length > MAX_DEDUPE_KEY_LENGTH)) {
    throw new OutboxMessageError("dedupeKey");
  }
  // The transport's own rules (one address, single-line subject, size limits), checked before the
  // row exists: a message no transport would take must fail the action, not rot in the outbox.
  const mail = parseMailMessage({ to: message.to, subject: message.subject, text: message.text });
  return {
    kind: message.kind,
    recipientEmployeeId: message.recipientEmployeeId,
    toAddress: mail.to,
    subject: mail.subject,
    bodyText: mail.text,
    dedupeKey: message.dedupeKey,
  };
}

/**
 * Writes the messages with the caller's transaction client, so they commit or roll back with the
 * action. Returns the ids of the rows written (a duplicate dedupeKey writes nothing). Throws on an
 * invalid message, which rolls the action back.
 */
export async function enqueueNotifications(tx: OutboxWriter, messages: readonly OutboxMessage[]): Promise<bigint[]> {
  if (messages.length === 0 || isDemoMode()) return [];
  const data = messages.map(toRow);
  // ON CONFLICT DO NOTHING: a failing INSERT would abort the caller's whole transaction.
  const rows = await tx.notificationOutbox.createManyAndReturn({ data, skipDuplicates: true, select: { id: true } });
  return rows.map((row) => row.id);
}

/** One message; null when its dedupeKey was already queued. */
export async function enqueueNotification(tx: OutboxWriter, message: OutboxMessage): Promise<bigint | null> {
  const [id] = await enqueueNotifications(tx, [message]);
  return id ?? null;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export type OutboxDb = Pick<PrismaClient, "$queryRaw" | "$executeRaw">;

export interface DispatchOptions {
  mailer?: () => Mailer;
  timeoutMs?: number;
  /**
   * Tests only. Without it every due check, lease end, retry time and sent_at comes from the
   * database clock, so app instances whose clocks disagree still agree on every lease. With it
   * those instants are this clock's (and the drain's time budget runs on it too).
   */
  now?: () => Date;
  limit?: number;
}

export interface DispatchSummary {
  claimed: number;
  sent: number;
  /** Failed this time, back to PENDING with a later next_attempt_at. */
  retrying: number;
  /** Failed for good (attempts used up, or the server refused the recipient). */
  failed: number;
  /** Result written nowhere: the lease ran out and a newer claim owns the row (it may be sent twice). */
  fenced: number;
}

interface ClaimedRow {
  id: bigint;
  kind: string;
  toAddress: string;
  subject: string;
  bodyText: string;
  /** The attempt number this claim holds; every result is fenced on it. */
  attempts: number;
}

/** Delay before the next attempt after `attempts` failed claims (1-based), capped. */
export function retryDelayMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(RETRY_BASE_DELAY_MS * 2 ** exponent, RETRY_MAX_DELAY_MS);
}

/**
 * Error name and code only (e.g. "MailTimeoutError", "Error:EAUTH"): the raw message of an SMTP or
 * database error may echo addresses or the server's reply. Restricted to a safe character set.
 */
export function mailErrorCode(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const raw = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const code = typeof raw === "string" || typeof raw === "number" ? `:${raw}` : "";
  return `${name}${code}`.replace(/[^\w.:-]/g, "_").slice(0, MAX_ERROR_CODE_LENGTH);
}

/**
 * "Now" inside one statement. In production the database clock: statement_timestamp(), not
 * clock_timestamp(), because it is one value for the whole statement and STABLE, so the due check
 * can still use notification_outbox_due_idx (a volatile function is never an index condition).
 * A test clock is bound as an ISO string cast to timestamptz, so no session time zone can shift it.
 */
type SqlNow = Prisma.Sql;

function sqlNow(clock: (() => Date) | undefined): SqlNow {
  return clock === undefined ? Prisma.sql`statement_timestamp()` : Prisma.sql`${clock().toISOString()}::timestamptz`;
}

/** `now` plus a delay, in SQL. */
const sqlAfter = (now: SqlNow, delayMs: number) => Prisma.sql`(${now} + make_interval(secs => ${delayMs / 1000}::float8))`;

async function claimDue(db: OutboxDb, now: SqlNow, ids: readonly bigint[] | null, limit: number): Promise<ClaimedRow[]> {
  // A flush names fresh rows: never claimed (attempts = 0) means no lease to respect, and it must not
  // depend on the statement running after the transaction that set next_attempt_at.
  const due =
    ids === null
      ? Prisma.sql`next_attempt_at <= ${now}`
      : Prisma.sql`id IN (${Prisma.join(ids)}) AND (attempts = 0 OR next_attempt_at <= ${now})`;
  // MATERIALIZED: the locking SELECT runs once, so the planner cannot rescan it and lock more than
  // LIMIT rows. No aggregate next to FOR UPDATE (Postgres refuses the combination).
  return db.$queryRaw<ClaimedRow[]>`
    WITH due AS MATERIALIZED (
      SELECT id FROM notification_outbox
      WHERE status = 'PENDING' AND attempts < ${MAX_SEND_ATTEMPTS} AND ${due}
      ORDER BY next_attempt_at, id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE notification_outbox o
    SET attempts = o.attempts + 1, next_attempt_at = ${sqlAfter(now, CLAIM_LEASE_MS)}
    FROM due
    WHERE o.id = due.id
    RETURNING o.id, o.kind, o.to_address AS "toAddress", o.subject, o.body_text AS "bodyText", o.attempts`;
}

/**
 * Rows whose last allowed claim never reported a result (the process died mid-send) and whose
 * lease ran out: claiming them again would exceed MAX_SEND_ATTEMPTS, so they are FAILED.
 */
async function reapExhausted(db: OutboxDb, now: SqlNow): Promise<void> {
  const reaped = await db.$queryRaw<{ id: bigint; kind: string }[]>`
    UPDATE notification_outbox SET status = 'FAILED', last_error_code = ${LEASE_EXHAUSTED}
    WHERE status = 'PENDING' AND attempts >= ${MAX_SEND_ATTEMPTS} AND next_attempt_at <= ${now}
    RETURNING id, kind`;
  for (const row of reaped) console.error(`[mail] outbox row ${row.id} (${row.kind}) failed for good`);
}

type Outcome = "sent" | "retrying" | "failed" | "fenced";

/** A timed-out pooled send may still go through: wait out the lease before trying again. */
function nextDelayMs(row: ClaimedRow, error: unknown): number {
  const delay = retryDelayMs(row.attempts);
  return error instanceof MailTimeoutError ? Math.max(delay, CLAIM_LEASE_MS) : delay;
}

/** 0 rows written: a newer claim owns the row. Id and kind only in the log, as everywhere here. */
function fenced(row: ClaimedRow): Outcome {
  console.error(`[mail] outbox row ${row.id} (${row.kind}): result of attempt ${row.attempts} fenced off by a newer claim`);
  return "fenced";
}

/**
 * Writes the result of one claim, fenced on (PENDING, the claim's attempt number), at the time the
 * send finished. Raw SQL with SQL-side instants: Prisma's pg adapter writes a DateTime into
 * timestamptz as UTC wall-clock text without an offset, which a non-UTC session would shift.
 */
async function recordResult(db: OutboxDb, row: ClaimedRow, error: unknown, now: SqlNow): Promise<Outcome> {
  const fence = Prisma.sql`id = ${row.id} AND status = 'PENDING' AND attempts = ${row.attempts}`;
  if (error === undefined) {
    const count = await db.$executeRaw`
      UPDATE notification_outbox SET status = 'SENT', sent_at = ${now}, last_error_code = NULL
      WHERE ${fence}`;
    return count === 1 ? "sent" : fenced(row);
  }
  const lastErrorCode = mailErrorCode(error);
  const isFinal = error instanceof MailRejectedError || row.attempts >= MAX_SEND_ATTEMPTS;
  if (isFinal) {
    const count = await db.$executeRaw`
      UPDATE notification_outbox SET status = 'FAILED', last_error_code = ${lastErrorCode} WHERE ${fence}`;
    if (count !== 1) return fenced(row);
    console.error(`[mail] outbox row ${row.id} (${row.kind}) failed for good`);
    return "failed";
  }
  const count = await db.$executeRaw`
    UPDATE notification_outbox
    SET next_attempt_at = ${sqlAfter(now, nextDelayMs(row, error))}, last_error_code = ${lastErrorCode}
    WHERE ${fence}`;
  return count === 1 ? "retrying" : fenced(row);
}

/** Resolves with the send's error, or undefined when the transport accepted the message. */
async function sendRow(mailer: Mailer, row: ClaimedRow, timeoutMs: number): Promise<unknown> {
  try {
    await withTimeout(mailer.send({ to: row.toAddress, subject: row.subject, text: row.bodyText }), timeoutMs);
    return undefined;
  } catch (error: unknown) {
    return error ?? new Error("send failed");
  }
}

/** Runs `work` over `items` with at most `limit` in flight; settles every item like allSettled. */
async function settleBounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await work(items[index]) };
      } catch (reason: unknown) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function dispatch(db: OutboxDb, ids: readonly bigint[] | null, options: DispatchOptions): Promise<DispatchSummary> {
  const summary: DispatchSummary = { claimed: 0, sent: 0, retrying: 0, failed: 0, fenced: 0 };
  if (isDemoMode() || (ids !== null && ids.length === 0)) return summary;
  // Before claiming: a configuration error must not burn an attempt of every row.
  const mailer = (options.mailer ?? getMailer)();
  // One "now" for the reap and the claim; each result reads the clock again when its send ended.
  const now = sqlNow(options.now);
  if (ids === null) await reapExhausted(db, now);
  const claimed = await claimDue(db, now, ids, options.limit ?? DISPATCH_BATCH_SIZE);
  const timeoutMs = options.timeoutMs ?? MAIL_SEND_TIMEOUT_MS;
  const results = await settleBounded(claimed, SEND_CONCURRENCY, async (row) => {
    const error = await sendRow(mailer, row, timeoutMs);
    return recordResult(db, row, error, sqlNow(options.now));
  });
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      summary[result.value] += 1;
    } else {
      // The row keeps its lease and is retried when it runs out.
      console.error(`[mail] outbox row ${claimed[index].id}: recording the result failed: ${mailErrorCode(result.reason)}`);
    }
  }
  return { ...summary, claimed: claimed.length };
}

/**
 * Sends the given rows right after the action committed (only those still PENDING and due).
 * Never throws: whatever is left is retried by retryDueNotifications.
 */
export async function flushNotifications(
  db: OutboxDb,
  ids: readonly bigint[],
  options: DispatchOptions = {},
): Promise<DispatchSummary | null> {
  try {
    return await dispatch(db, ids, options);
  } catch (error: unknown) {
    console.error(`[mail] outbox flush of ${ids.length} row(s) failed: ${mailErrorCode(error)}`);
    return null;
  }
}

/** One batch of due rows, oldest first; for the cron route. Throws on a configuration or database error. */
export async function retryDueNotifications(db: OutboxDb, options: DispatchOptions = {}): Promise<DispatchSummary> {
  return dispatch(db, null, options);
}

// ---------------------------------------------------------------------------
// Cron run (v2-10a): batches until the queue is empty, a cap, or the time budget
// ---------------------------------------------------------------------------

/** Batches one cron run claims at most; whatever is left waits for the next run. */
export const MAX_BATCHES_PER_RUN = 10;
/** Kept free at the end of a run: database round trips, the reap, a slow cold start. */
const RUN_SAFETY_MARGIN_MS = 30_000;

/** Longest one batch can take: every send waits out its timeout, SEND_CONCURRENCY at a time. */
export function worstCaseBatchMs(limit: number = DISPATCH_BATCH_SIZE, timeoutMs: number = MAIL_SEND_TIMEOUT_MS): number {
  return Math.ceil(limit / SEND_CONCURRENCY) * timeoutMs;
}

/**
 * Shortest run that still fits one worst-case batch plus the margin. A route's maxDuration must be
 * at least this (route tests check it), or every run is refused with a RangeError.
 */
export function minRunDurationMs(limit: number = DISPATCH_BATCH_SIZE, timeoutMs: number = MAIL_SEND_TIMEOUT_MS): number {
  return worstCaseBatchMs(limit, timeoutMs) + RUN_SAFETY_MARGIN_MS;
}

export interface DrainOptions extends DispatchOptions {
  /** The platform stops the run after this long (the route's maxDuration). */
  maxDurationMs: number;
  maxBatches?: number;
}

export interface DrainSummary extends DispatchSummary {
  batches: number;
}

const isPositiveInteger = (value: number): boolean => Number.isInteger(value) && value > 0;

/**
 * Calls retryDueNotifications while a batch came back full, at most maxBatches times, and starts
 * a batch only when even its worst case ends inside maxDurationMs. A run cut short leaves the
 * rest PENDING for the next one; a run killed anyway only delays its claimed rows by the lease.
 * Throws RangeError on options that cannot make progress (no batch fits, a limit or cap below 1),
 * and passes on configuration or database errors after logging what the run had done.
 */
export async function drainDueNotifications(db: OutboxDb, options: DrainOptions): Promise<DrainSummary> {
  const { maxDurationMs, maxBatches = MAX_BATCHES_PER_RUN, ...dispatchOptions } = options;
  const limit = dispatchOptions.limit ?? DISPATCH_BATCH_SIZE;
  if (!isPositiveInteger(limit) || !isPositiveInteger(maxBatches)) {
    throw new RangeError("outbox batch limit and batch cap must be positive integers");
  }
  const lastStartMs = maxDurationMs - minRunDurationMs(limit, dispatchOptions.timeoutMs);
  // Negated, so NaN is refused too.
  if (!(lastStartMs >= 0)) throw new RangeError("maxDurationMs is too short for one outbox batch");
  const clock = dispatchOptions.now ?? (() => new Date());
  const startedAt = clock().getTime();
  let total: DrainSummary = { claimed: 0, sent: 0, retrying: 0, failed: 0, fenced: 0, batches: 0 };
  while (total.batches < maxBatches && clock().getTime() - startedAt <= lastStartMs) {
    let batch: DispatchSummary;
    try {
      batch = await retryDueNotifications(db, dispatchOptions);
    } catch (error: unknown) {
      // The caller sees only the error; what the earlier batches sent is logged here (counts only).
      console.error(`[mail] outbox run stopped after ${total.batches} batch(es), ${total.sent} sent: ${mailErrorCode(error)}`);
      throw error;
    }
    total = {
      claimed: total.claimed + batch.claimed,
      sent: total.sent + batch.sent,
      retrying: total.retrying + batch.retrying,
      failed: total.failed + batch.failed,
      fenced: total.fenced + batch.fenced,
      batches: total.batches + 1,
    };
    // A short batch means nothing else is due (failed rows moved to a later next_attempt_at).
    if (batch.claimed < limit) break;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Retention: SENT and FAILED rows hold names and return comments (WF-07), so they do not stay forever
// ---------------------------------------------------------------------------

/**
 * Days a finished row is kept: SENT counted from sent_at, FAILED from created_at (a row fails within
 * about 8.5 hours of being queued). Interim value set by Mati on 2026-12-08 until Q-12 (HR / data
 * protection officer) decides the retention period. PENDING rows are never purged.
 */
export const OUTBOX_RETENTION_DAYS = 90;
/** Rows one DELETE removes at most, so one statement never holds many row locks for long. */
export const PURGE_BATCH_SIZE = 1_000;
/** DELETE statements one cron run issues at most; whatever is left goes in the next run. */
export const MAX_PURGE_BATCHES_PER_RUN = 10;

export interface PurgeOptions {
  /** Tests only; otherwise the database clock, as for every other instant here. */
  now?: () => Date;
  batchSize?: number;
  maxBatches?: number;
}

/**
 * Deletes SENT and FAILED rows older than OUTBOX_RETENTION_DAYS, in batches, and returns how many
 * went. Purging cannot re-queue a mail: dedupe keys come from unique document_status_history ids.
 * SKIP LOCKED: a row a dispatcher holds is left for the next run. Throws on a database error.
 */
export async function purgeExpiredNotifications(db: OutboxDb, options: PurgeOptions = {}): Promise<number> {
  const { batchSize = PURGE_BATCH_SIZE, maxBatches = MAX_PURGE_BATCHES_PER_RUN } = options;
  if (!isPositiveInteger(batchSize) || !isPositiveInteger(maxBatches)) {
    throw new RangeError("outbox purge batch size and batch cap must be positive integers");
  }
  const cutoff = Prisma.sql`(${sqlNow(options.now)} - make_interval(days => ${OUTBOX_RETENTION_DAYS}::int))`;
  let purged = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const count = await db.$executeRaw`
      WITH expired AS MATERIALIZED (
        SELECT id FROM notification_outbox
        WHERE (status = 'SENT' AND sent_at < ${cutoff}) OR (status = 'FAILED' AND created_at < ${cutoff})
        ORDER BY id
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM notification_outbox o USING expired WHERE o.id = expired.id`;
    purged += count;
    if (count < batchSize) break;
  }
  return purged;
}
