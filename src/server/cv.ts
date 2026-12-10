import "server-only";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  CV_FIELD_SPECS,
  CV_HEADER_FIELDS,
  CV_MAX_ENTRIES_PER_SECTION,
  CV_SECTIONS,
  nativeLanguageIssue,
  parseCvEntry,
  parseCvHeader,
  type CvEntryValues,
  type CvFieldIssue,
  type CvHeaderData,
  type CvInputErrorCode,
  type CvSection,
  type CvValue,
  type NativeLanguageIssue,
} from "@/domain/cv";
import { writeAudit } from "@/server/audit";
import { NotFoundError, type Viewer } from "@/server/permissions";

// CV (card v2-21, NEXT-04; plan v2 D14/D15): the employee's own CV - a header (address, phone,
// summary) and seven ordered lists. Rules and limits: src/domain/cv.ts.
//
// - Who writes: ONLY the owner. Every write is scoped by the session's employee id (never an id from
//   the payload); an entry id that is not the viewer's own is reported as not found. HR correction
//   and the superiors' read-only view come later (v2-22).
// - Every change is audited in the same transaction: entity cv_<section table> with the entry's
//   before / after, entity cv_profile for the header and "complete". The header audit names the
//   fields that changed, never their values: address and phone are personal data that live only on
//   the CV and in the personal data export (export/employee-data.ts).
// - A save that changes nothing writes nothing (no audit row, no "last updated" bump).
// - "Complete" holds only while the rule holds: a language change that breaks it (no native
//   language, or two) clears completed_at in the same transaction, audited as UNCOMPLETE.
// - Each write first locks the person's employee row (FOR NO KEY UPDATE: it does not block rows that
//   only reference the employee), so concurrent saves of one person run one after another and the
//   entry cap, sort order and reorder stay consistent. The employee_profile row is created by the
//   first write that changes something, so a no-op leaves no "last updated" behind.

export const CV_PROFILE_ENTITY = "cv_profile";
export const CV_ENTRIES_ENTITY: Readonly<Record<CvSection, string>> = {
  experience: "cv_experience",
  activity: "cv_activity",
  language: "cv_language",
  education: "cv_education",
  executiveEducation: "cv_executive_education",
  achievement: "cv_achievement",
  managementExperience: "cv_management_experience",
};
/** Every audit entity this module writes; the audit viewer finds the person through `employeeId`. */
export const CV_AUDIT_ENTITIES: readonly string[] = [CV_PROFILE_ENTITY, ...Object.values(CV_ENTRIES_ENTITY)];

export const CV_AUDIT_ACTION = {
  create: "CREATE",
  update: "UPDATE",
  delete: "DELETE",
  reorder: "REORDER",
  complete: "COMPLETE",
  uncomplete: "UNCOMPLETE",
} as const;

const MAX_INT4 = 2_147_483_647;
const idSchema = z.number().int().min(1).max(MAX_INT4);
const sectionSchema = z.enum(CV_SECTIONS);

const saveEntryRequest = z.object({ section: sectionSchema, id: idSchema.nullish(), entry: z.unknown() }).strict();
const deleteEntryRequest = z.object({ section: sectionSchema, id: idSchema }).strict();
const moveEntryRequest = z.object({ section: sectionSchema, id: idSchema, direction: z.enum(["up", "down"]) }).strict();

export type CvErrorCode = CvInputErrorCode | "SECTION_FULL" | NativeLanguageIssue;

export class CvError extends Error {
  constructor(
    readonly code: CvErrorCode,
    /** Field-level issues of an invalid entry or header, shown next to the inputs. */
    readonly issues: readonly CvFieldIssue[] = [],
  ) {
    super(`CV: ${code}`);
    this.name = "CvError";
  }
}

function parseRequest<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new CvError("INVALID_INPUT");
  return parsed.data;
}

function requireViewerId(viewer: Viewer): number {
  // Prisma drops an undefined filter value, which would widen a query to everyone: refuse instead.
  if (!Number.isSafeInteger(viewer.id) || viewer.id < 1) throw new Error(`CV: invalid viewer id ${String(viewer.id)}`);
  return viewer.id;
}

// ---------------------------------------------------------------------------
// The seven list tables share one shape: id, employeeId, sortOrder + the section's fields
// ---------------------------------------------------------------------------

interface CvRow {
  id: number;
  sortOrder: number;
  [field: string]: unknown;
}

/** The part of a Prisma model delegate this module uses, loosely typed: one code path for seven models. */
interface ListDelegate {
  findMany(args: object): Promise<CvRow[]>;
  findFirst(args: object): Promise<CvRow | null>;
  count(args: object): Promise<number>;
  create(args: object): Promise<CvRow>;
  updateMany(args: object): Promise<{ count: number }>;
  deleteMany(args: object): Promise<{ count: number }>;
}

type CvModels =
  | "cvExperience"
  | "cvActivity"
  | "cvLanguage"
  | "cvEducation"
  | "cvExecutiveEducation"
  | "cvAchievement"
  | "cvManagementExperience";
type CvClient = Pick<Prisma.TransactionClient, CvModels>;

const SECTION_MODEL: Readonly<Record<CvSection, CvModels>> = {
  experience: "cvExperience",
  activity: "cvActivity",
  language: "cvLanguage",
  education: "cvEducation",
  executiveEducation: "cvExecutiveEducation",
  achievement: "cvAchievement",
  managementExperience: "cvManagementExperience",
};

// Data only reaches create / update after the section's zod schema parsed it (strict keys).
const listOf = (client: CvClient, section: CvSection): ListDelegate =>
  client[SECTION_MODEL[section]] as unknown as ListDelegate;

const ENTRY_ORDER = [{ sortOrder: "asc" }, { id: "asc" }] as const;

const isoDay = (value: Date): string => value.toISOString().slice(0, 10);
const dayToDb = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

/** A stored row as the form's values: dates as ISO days, only the section's own fields. */
function toValues(section: CvSection, row: CvRow): CvEntryValues {
  const values: Record<string, CvValue> = {};
  for (const spec of CV_FIELD_SPECS[section]) {
    const raw = row[spec.name];
    values[spec.name] = raw instanceof Date ? isoDay(raw) : ((raw ?? null) as CvValue);
  }
  return values;
}

/** Parsed values as Prisma data: ISO days become UTC-midnight Dates for the DATE columns. */
function toDbData(section: CvSection, values: CvEntryValues): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const spec of CV_FIELD_SPECS[section]) {
    const value = values[spec.name] ?? null;
    data[spec.name] = spec.kind === "date" && typeof value === "string" ? dayToDb(value) : value;
  }
  return data;
}

const sameValues = (section: CvSection, a: CvEntryValues, b: CvEntryValues): boolean =>
  CV_FIELD_SPECS[section].every((spec) => (a[spec.name] ?? null) === (b[spec.name] ?? null));

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface CvEntryView {
  id: number;
  values: CvEntryValues;
}

export interface CvPerson {
  fullName: string;
  email: string;
  position: string | null;
  department: string | null;
  managerName: string | null;
}

export interface CvView {
  /** From the import (read-only on the CV). */
  person: CvPerson;
  profile: CvHeaderData & { updatedAt: Date | null; completedAt: Date | null };
  sections: Readonly<Record<CvSection, readonly CvEntryView[]>>;
}

export type CvReadDb = Pick<PrismaClient, "employee" | CvModels>;

/** The whole CV of one person. Callers decide who may see it (loadOwnCv, the personal data export). */
export async function loadCvOf(db: CvReadDb, employeeId: number): Promise<CvView> {
  if (!Number.isSafeInteger(employeeId) || employeeId < 1) throw new Error(`CV: invalid employee id ${String(employeeId)}`);
  const person = await db.employee.findUnique({
    where: { id: employeeId },
    select: {
      firstName: true,
      lastName: true,
      email: true,
      position: true,
      department: true,
      manager: { select: { firstName: true, lastName: true } },
      profile: { select: { address: true, phone: true, summary: true, updatedAt: true, completedAt: true } },
    },
  });
  if (!person) throw new NotFoundError(`employee ${employeeId}`);

  const sections = {} as Record<CvSection, CvEntryView[]>;
  // One after another: the pool is capped at a few connections per process (src/server/db.ts).
  for (const section of CV_SECTIONS) {
    const rows = await listOf(db, section).findMany({
      where: { employeeId },
      orderBy: ENTRY_ORDER,
      take: CV_MAX_ENTRIES_PER_SECTION,
    });
    sections[section] = rows.map((row) => ({ id: row.id, values: toValues(section, row) }));
  }
  const { manager, profile } = person;
  return {
    person: {
      fullName: `${person.firstName} ${person.lastName}`,
      email: person.email,
      position: person.position,
      department: person.department,
      managerName: manager ? `${manager.firstName} ${manager.lastName}` : null,
    },
    profile: {
      address: profile?.address ?? null,
      phone: profile?.phone ?? null,
      summary: profile?.summary ?? null,
      updatedAt: profile?.updatedAt ?? null,
      completedAt: profile?.completedAt ?? null,
    },
    sections,
  };
}

/** "Moje informacje > CV": the signed-in person's own CV, scoped by the session alone. */
export function loadOwnCv(db: CvReadDb, viewer: Viewer): Promise<CvView> {
  return loadCvOf(db, requireViewerId(viewer));
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;
export type CvDb = Pick<PrismaClient, "$transaction">;

export interface CvSaveResult {
  /** false = the stored data was already exactly this: nothing written, nothing audited. */
  changed: boolean;
}

/** Locks the person's employee row: their CV writes run one at a time. */
async function lockCv(tx: Tx, employeeId: number): Promise<void> {
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM employee WHERE id = ${employeeId} FOR NO KEY UPDATE`;
  if (rows.length === 0) throw new NotFoundError(`employee ${employeeId}`);
}

/**
 * After an entry change: bumps "last updated" (the adapter pins sessions to UTC, db-adapter.ts, so
 * the instant is stored as is) and, when the languages changed, withdraws a completion the change
 * broke (M2 rule), so no reader trusts a stale "complete".
 */
async function touchCv(tx: Tx, employeeId: number, section: CvSection): Promise<void> {
  const profile = await tx.employeeProfile.upsert({
    where: { employeeId },
    create: { employeeId },
    update: { updatedAt: new Date() },
    select: { completedAt: true },
  });
  if (section !== "language" || profile.completedAt === null) return;
  const issue = nativeLanguageIssue(await tx.cvLanguage.findMany({ where: { employeeId }, select: { level: true } }));
  if (!issue) return;
  await tx.employeeProfile.update({ where: { employeeId }, data: { completedAt: null } });
  await writeAudit(tx, {
    actorId: employeeId,
    entity: CV_PROFILE_ENTITY,
    entityId: employeeId,
    action: CV_AUDIT_ACTION.uncomplete,
    before: { employeeId, completedAt: profile.completedAt },
    after: { employeeId, completedAt: null, reason: issue },
  });
}

async function findOwnEntry(tx: Tx, section: CvSection, employeeId: number, id: number): Promise<CvRow> {
  const row = await listOf(tx, section).findFirst({ where: { id, employeeId } });
  // Another person's entry looks exactly like a missing one.
  if (!row) throw new NotFoundError(`${CV_ENTRIES_ENTITY[section]} ${id}`);
  return row;
}

async function updateEntry(tx: Tx, employeeId: number, section: CvSection, id: number, values: CvEntryValues) {
  const before = toValues(section, await findOwnEntry(tx, section, employeeId, id));
  if (sameValues(section, before, values)) return { changed: false, id };
  // Scoped by owner as well: the write itself never touches someone else's row.
  await listOf(tx, section).updateMany({ where: { id, employeeId }, data: toDbData(section, values) });
  await writeAudit(tx, {
    actorId: employeeId,
    entity: CV_ENTRIES_ENTITY[section],
    entityId: id,
    action: CV_AUDIT_ACTION.update,
    before: { employeeId, ...before },
    after: { employeeId, ...values },
  });
  await touchCv(tx, employeeId, section);
  return { changed: true, id };
}

async function addEntry(tx: Tx, employeeId: number, section: CvSection, values: CvEntryValues) {
  const list = listOf(tx, section);
  if ((await list.count({ where: { employeeId } })) >= CV_MAX_ENTRIES_PER_SECTION) throw new CvError("SECTION_FULL");
  const last = await list.findFirst({ where: { employeeId }, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
  const created = await list.create({
    data: { employeeId, sortOrder: (last?.sortOrder ?? -1) + 1, ...toDbData(section, values) },
    select: { id: true },
  });
  await writeAudit(tx, {
    actorId: employeeId,
    entity: CV_ENTRIES_ENTITY[section],
    entityId: created.id,
    action: CV_AUDIT_ACTION.create,
    after: { employeeId, ...values },
  });
  await touchCv(tx, employeeId, section);
  return { changed: true, id: created.id };
}

/**
 * Adds (no `id`) or changes (`id` of the viewer's own entry) one entry:
 * `{ section, id?, entry: { ...the section's fields } }`. Returns the entry's id.
 */
export async function saveCvEntry(db: CvDb, viewer: Viewer, input: unknown): Promise<CvSaveResult & { id: number }> {
  const employeeId = requireViewerId(viewer);
  const { section, id, entry } = parseRequest(saveEntryRequest, input);
  const parsed = parseCvEntry(section, entry);
  if (!parsed.ok) throw new CvError(parsed.issues[0]?.code ?? "INVALID_INPUT", parsed.issues);
  const values = parsed.data as CvEntryValues;
  return db.$transaction(async (tx) => {
    await lockCv(tx, employeeId);
    return id === null || id === undefined
      ? addEntry(tx, employeeId, section, values)
      : updateEntry(tx, employeeId, section, id, values);
  });
}

/** Deletes one of the viewer's own entries: `{ section, id }`. */
export async function deleteCvEntry(db: CvDb, viewer: Viewer, input: unknown): Promise<CvSaveResult> {
  const employeeId = requireViewerId(viewer);
  const { section, id } = parseRequest(deleteEntryRequest, input);
  return db.$transaction(async (tx) => {
    await lockCv(tx, employeeId);
    const before = toValues(section, await findOwnEntry(tx, section, employeeId, id));
    await listOf(tx, section).deleteMany({ where: { id, employeeId } });
    await writeAudit(tx, {
      actorId: employeeId,
      entity: CV_ENTRIES_ENTITY[section],
      entityId: id,
      action: CV_AUDIT_ACTION.delete,
      before: { employeeId, ...before },
    });
    await touchCv(tx, employeeId, section);
    return { changed: true };
  });
}

/**
 * Moves one of the viewer's own entries one place up or down: `{ section, id, direction }`. The
 * section is renumbered 0..n-1 in its shown order. The first entry cannot move up (nor the last
 * down): nothing changes.
 */
export async function moveCvEntry(db: CvDb, viewer: Viewer, input: unknown): Promise<CvSaveResult> {
  const employeeId = requireViewerId(viewer);
  const { section, id, direction } = parseRequest(moveEntryRequest, input);
  return db.$transaction(async (tx) => {
    await lockCv(tx, employeeId);
    const list = listOf(tx, section);
    const rows = await list.findMany({ where: { employeeId }, orderBy: ENTRY_ORDER, select: { id: true, sortOrder: true } });
    const from = rows.findIndex((row) => row.id === id);
    if (from === -1) throw new NotFoundError(`${CV_ENTRIES_ENTITY[section]} ${id}`);
    const to = direction === "up" ? from - 1 : from + 1;
    const moved = rows[from];
    const other = rows[to];
    if (!moved || !other) return { changed: false };

    const reordered = rows.map((row, index) => (index === from ? other : index === to ? moved : row));
    for (const [index, row] of reordered.entries()) {
      if (row.sortOrder !== index) await list.updateMany({ where: { id: row.id, employeeId }, data: { sortOrder: index } });
    }
    await writeAudit(tx, {
      actorId: employeeId,
      entity: CV_ENTRIES_ENTITY[section],
      entityId: id,
      action: CV_AUDIT_ACTION.reorder,
      before: { employeeId, position: from + 1 },
      after: { employeeId, position: to + 1 },
    });
    await touchCv(tx, employeeId, section);
    return { changed: true };
  });
}

/** Saves the header the employee types: `{ address, phone, summary }`. */
export async function saveCvHeader(db: CvDb, viewer: Viewer, input: unknown): Promise<CvSaveResult> {
  const employeeId = requireViewerId(viewer);
  const parsed = parseCvHeader(input);
  if (!parsed.ok) throw new CvError(parsed.issues[0]?.code ?? "INVALID_INPUT", parsed.issues);
  const header = parsed.data;

  return db.$transaction(async (tx) => {
    await lockCv(tx, employeeId);
    const before = await tx.employeeProfile.findUnique({
      where: { employeeId },
      select: { address: true, phone: true, summary: true },
    });
    const changedFields = CV_HEADER_FIELDS.filter((field) => (before?.[field] ?? null) !== header[field]);
    if (changedFields.length === 0) return { changed: false };
    await tx.employeeProfile.upsert({
      where: { employeeId },
      create: { employeeId, ...header },
      update: { ...header, updatedAt: new Date() },
    });
    // Field names only: address and phone are personal data (see the module comment).
    await writeAudit(tx, {
      actorId: employeeId,
      entity: CV_PROFILE_ENTITY,
      entityId: employeeId,
      action: CV_AUDIT_ACTION.update,
      after: { employeeId, changedFields },
    });
    return { changed: true };
  });
}

/**
 * "Mark CV as complete": refused with NATIVE_MISSING / NATIVE_MULTIPLE unless exactly one native
 * language. Marking an already complete CV again changes nothing (no new date, no audit row).
 */
export async function completeCv(db: CvDb, viewer: Viewer): Promise<CvSaveResult> {
  const employeeId = requireViewerId(viewer);
  return db.$transaction(async (tx) => {
    await lockCv(tx, employeeId);
    const languages = await tx.cvLanguage.findMany({ where: { employeeId }, select: { level: true } });
    const issue = nativeLanguageIssue(languages);
    if (issue) throw new CvError(issue);
    const profile = await tx.employeeProfile.findUnique({ where: { employeeId }, select: { completedAt: true } });
    if (profile && profile.completedAt !== null) return { changed: false };
    const completedAt = new Date();
    await tx.employeeProfile.upsert({ where: { employeeId }, create: { employeeId, completedAt }, update: { completedAt } });
    await writeAudit(tx, {
      actorId: employeeId,
      entity: CV_PROFILE_ENTITY,
      entityId: employeeId,
      action: CV_AUDIT_ACTION.complete,
      after: { employeeId, completedAt },
    });
    return { changed: true };
  });
}
