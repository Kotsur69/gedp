import "server-only";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { parseIsoDate } from "@/domain/calendar-date";
import { endOfZonedDay, parseChangeType, startOfZonedDay } from "@/domain/audit-log";
import { TIME_ZONE } from "@/i18n/format";
import { CV_AUDIT_ENTITIES } from "@/server/cv";
import { demoVisibleAuditWhere, demoVisibleEmployeeWhere, isForeignDemoEmployee } from "@/server/demo-guard";
import { AMEI_PATTERN } from "@/server/import/structure-columns";
import { requireActiveHrAdmin, type Viewer } from "@/server/permissions";

// Audit log viewer (HR-09): HR-only, READ-ONLY queries over audit_log. This module only ever calls
// findMany / findUnique / count / groupBy; there is no write path here, the writer (audit.ts) has no
// update or delete API, and the database revokes UPDATE / DELETE on audit_log from the app role.
//
// Filters come from the URL (untrusted): actor AMEI, affected employee AMEI, a date range in company
// time and a change type. A named person that does not exist is reported back, never ignored, so a
// typo cannot silently widen the list to "everyone".
//
// "Affected employee" is derived from what each writer stores: the employee row itself, their
// documents, every goal / acknowledgement row whose snapshot carries one of those documentIds (so
// deleted goals are still found), and every data export whose resolved AMEI list includes them.

export const AUDIT_PAGE_SIZE = 50;

// Entity names as written by the services (pinned against them in audit-log.test.ts).
export const EMPLOYEE_ENTITY = "employee";
export const DOCUMENT_ENTITY = "gedp_document";
export const DATA_EXPORT_ENTITY = "data_export";
/** The GDPR export of one person (export/employee-data.ts): entityId is that person's id. */
export const EMPLOYEE_EXPORT_ACTION = "EXPORT_EMPLOYEE";
/** Rows whose before / after snapshot carries `documentId`. */
export const DOCUMENT_CHILD_ENTITIES = ["performance_goal", "development_goal", "group_goal_ack", "rating"] as const;

/** URL values are cut to this before validation: an over-long value then FAILS validation and is reported. */
const MAX_RAW_INPUT = 250;
const MAX_PAGE = 100_000;

export type AuditReadDb = Pick<PrismaClient, "auditLog" | "employee" | "gedpDocument">;

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

const firstValue = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);
// Raw text, kept even when malformed: validation happens in buildAuditWhere, which REPORTS a bad value.
// Dropping it here would silently widen the list (e.g. ?employee=AM1&from=2026-02-30 = all time).
const textParam = z
  .preprocess(firstValue, z.string())
  .catch("")
  .transform((value) => value.trim().slice(0, MAX_RAW_INPUT));
const ameiParam = textParam.transform((value) => value.toUpperCase());

const filtersSchema = z.object({
  actor: ameiParam,
  employee: ameiParam,
  from: textParam,
  to: textParam,
  type: textParam,
  // Only the page quietly falls back: a wrong page can never widen the list.
  page: z.preprocess(firstValue, z.coerce.number().int().min(1).max(MAX_PAGE)).catch(1),
});

/** "" = no filter. Any other value that does not validate is reported as an AuditFilterProblem. */
export type AuditFilters = z.output<typeof filtersSchema>;

export function parseAuditFilters(raw: Record<string, unknown>): AuditFilters {
  return filtersSchema.parse(raw);
}

export type AuditFilterProblem = "UNKNOWN_ACTOR" | "UNKNOWN_EMPLOYEE" | "INVALID_TYPE" | "INVALID_DATE" | "INVALID_RANGE";

// ---------------------------------------------------------------------------
// Where builders
// ---------------------------------------------------------------------------

interface AffectedPerson {
  id: number;
  amei: string;
  documentIds: number[];
}

export function affectedEmployeeWhere(person: AffectedPerson): Prisma.AuditLogWhereInput {
  const or: Prisma.AuditLogWhereInput[] = [
    { entity: EMPLOYEE_ENTITY, entityId: String(person.id) },
    { entity: DATA_EXPORT_ENTITY, after: { path: ["exportedAmeis"], array_contains: [person.amei] } },
    // v2-21: CV rows carry the owner's employeeId in their snapshots (a delete has only `before`).
    { entity: { in: [...CV_AUDIT_ENTITIES] }, after: { path: ["employeeId"], equals: person.id } },
    { entity: { in: [...CV_AUDIT_ENTITIES] }, before: { path: ["employeeId"], equals: person.id } },
  ];
  if (person.documentIds.length > 0) {
    or.push({ entity: DOCUMENT_ENTITY, entityId: { in: person.documentIds.map(String) } });
    // One person has one document per cycle, so this OR stays short.
    for (const documentId of person.documentIds) {
      const entity = { in: [...DOCUMENT_CHILD_ENTITIES] };
      or.push({ entity, after: { path: ["documentId"], equals: documentId } });
      or.push({ entity, before: { path: ["documentId"], equals: documentId } });
    }
  }
  return { OR: or };
}

function dateRangeWhere(from: string, to: string): Prisma.AuditLogWhereInput | "INVALID_DATE" | "INVALID_RANGE" | null {
  const fromDay = from ? parseIsoDate(from) : null;
  const toDay = to ? parseIsoDate(to) : null;
  if ((from && !fromDay) || (to && !toDay)) return "INVALID_DATE";
  if (!fromDay && !toDay) return null;
  if (fromDay && toDay && from > to) return "INVALID_RANGE";
  return {
    createdAt: {
      ...(fromDay ? { gte: startOfZonedDay(fromDay, TIME_ZONE) } : {}),
      ...(toDay ? { lt: endOfZonedDay(toDay, TIME_ZONE) } : {}),
    },
  };
}

async function findPersonId(
  db: AuditReadDb,
  amei: string,
  demoSandboxIds?: readonly number[],
): Promise<number | null> {
  if (!AMEI_PATTERN.test(amei)) return null;
  const row = await db.employee.findUnique({ where: { amei }, select: { id: true, amei: true } });
  if (!row || isForeignDemoEmployee({ demoSandboxIds }, { employeeId: row.id, amei: row.amei ?? amei })) return null;
  return row.id;
}

export interface AffectedEmployee {
  id: number;
  amei: string;
  name: string;
}

async function findAffectedPerson(
  db: AuditReadDb,
  amei: string,
  demoSandboxIds?: readonly number[],
): Promise<(AffectedPerson & AffectedEmployee) | null> {
  if (!AMEI_PATTERN.test(amei)) return null;
  const row = await db.employee.findUnique({
    where: { amei },
    select: { id: true, amei: true, firstName: true, lastName: true, documents: { select: { id: true } } },
  });
  if (!row || isForeignDemoEmployee({ demoSandboxIds }, { employeeId: row.id, amei: row.amei })) return null;
  return {
    id: row.id,
    amei: row.amei,
    name: `${row.firstName} ${row.lastName}`,
    documentIds: row.documents.map((document) => document.id),
  };
}

interface BuiltWhere {
  where: Prisma.AuditLogWhereInput;
  problems: AuditFilterProblem[];
  affected: AffectedEmployee | null;
}

/** Every filter is ANDed in. Any problem means "no results" plus a message, never a wider list. */
export async function buildAuditWhere(
  db: AuditReadDb,
  filters: AuditFilters,
  demoSandboxIds?: readonly number[],
): Promise<BuiltWhere> {
  const and: Prisma.AuditLogWhereInput[] = [];
  const problems: AuditFilterProblem[] = [];
  let affected: AffectedEmployee | null = null;

  if (filters.actor) {
    const actorId = await findPersonId(db, filters.actor, demoSandboxIds);
    if (actorId === null) problems.push("UNKNOWN_ACTOR");
    else and.push({ actorId });
  }
  if (filters.employee) {
    const person = await findAffectedPerson(db, filters.employee, demoSandboxIds);
    if (person === null) problems.push("UNKNOWN_EMPLOYEE");
    else {
      affected = { id: person.id, amei: person.amei, name: person.name };
      and.push(affectedEmployeeWhere(person));
    }
  }
  const range = dateRangeWhere(filters.from, filters.to);
  if (range === "INVALID_RANGE" || range === "INVALID_DATE") problems.push(range);
  else if (range) and.push(range);
  if (filters.type) {
    const type = parseChangeType(filters.type);
    if (type === null) problems.push("INVALID_TYPE");
    else and.push(type.action ? { entity: type.entity, action: type.action } : { entity: type.entity });
  }
  return { where: and.length === 0 ? {} : { AND: and }, problems, affected };
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

export interface PersonRef {
  amei: string;
  name: string;
}

export interface AuditListItem {
  /** audit_log.id is BIGINT; kept as a string so it survives JSON and React keys. */
  id: string;
  createdAt: Date;
  /** null = a system action (import job, scheduled task). */
  actor: PersonRef | null;
  entity: string;
  entityId: string;
  action: string;
  /** The person the change is about, when the entry concerns one person's data. */
  subject: PersonRef | null;
  before: unknown;
  after: unknown;
}

export interface AuditListPage {
  items: AuditListItem[];
  total: number;
  page: number;
  pageCount: number;
  problems: AuditFilterProblem[];
  /** The resolved "affected employee" filter, offered for the GDPR export. */
  affected: AffectedEmployee | null;
}

const listSelect = {
  id: true,
  createdAt: true,
  entity: true,
  entityId: true,
  action: true,
  before: true,
  after: true,
  actor: { select: { amei: true, firstName: true, lastName: true } },
} satisfies Prisma.AuditLogSelect;

type ListRow = Prisma.AuditLogGetPayload<{ select: typeof listSelect }>;

const personRef = (person: { amei: string; firstName: string; lastName: string }): PersonRef => ({
  amei: person.amei,
  name: `${person.firstName} ${person.lastName}`,
});

const toDbId = (value: unknown): number | null => {
  const id = typeof value === "string" ? Number(value) : value;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
};

const snapshotDocumentId = (snapshot: unknown): number | null =>
  typeof snapshot === "object" && snapshot !== null && "documentId" in snapshot ? toDbId(snapshot.documentId) : null;
const snapshotEmployeeId = (snapshot: unknown): number | null =>
  typeof snapshot === "object" && snapshot !== null && "employeeId" in snapshot ? toDbId(snapshot.employeeId) : null;

type SubjectRef = { employeeId: number } | { documentId: number } | null;

/** Which person an entry is about, from the same rules as affectedEmployeeWhere. */
export function subjectRef(row: Pick<ListRow, "entity" | "entityId" | "action" | "before" | "after">): SubjectRef {
  if (row.entity === EMPLOYEE_ENTITY || (row.entity === DATA_EXPORT_ENTITY && row.action === EMPLOYEE_EXPORT_ACTION)) {
    const employeeId = toDbId(row.entityId);
    return employeeId === null ? null : { employeeId };
  }
  if (row.entity === DOCUMENT_ENTITY) {
    const documentId = toDbId(row.entityId);
    return documentId === null ? null : { documentId };
  }
  if ((DOCUMENT_CHILD_ENTITIES as readonly string[]).includes(row.entity)) {
    const documentId = snapshotDocumentId(row.after) ?? snapshotDocumentId(row.before);
    return documentId === null ? null : { documentId };
  }
  if (CV_AUDIT_ENTITIES.includes(row.entity)) {
    const employeeId = snapshotEmployeeId(row.after) ?? snapshotEmployeeId(row.before);
    return employeeId === null ? null : { employeeId };
  }
  return null;
}

/** Resolves the subjects of one page in two queries (people, then documents' owners). */
async function loadSubjects(db: AuditReadDb, refs: readonly SubjectRef[]) {
  const employeeIds = [...new Set(refs.flatMap((ref) => (ref && "employeeId" in ref ? [ref.employeeId] : [])))];
  const documentIds = [...new Set(refs.flatMap((ref) => (ref && "documentId" in ref ? [ref.documentId] : [])))];
  const personSelect = { amei: true, firstName: true, lastName: true } as const;
  const [people, documents] = await Promise.all([
    employeeIds.length > 0
      ? db.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, ...personSelect } })
      : [],
    documentIds.length > 0
      ? db.gedpDocument.findMany({ where: { id: { in: documentIds } }, select: { id: true, employee: { select: personSelect } } })
      : [],
  ]);
  const byEmployee = new Map(people.map((person) => [person.id, personRef(person)]));
  const byDocument = new Map(documents.map((document) => [document.id, personRef(document.employee)]));
  return (ref: SubjectRef): PersonRef | null => {
    if (ref === null) return null;
    return ("employeeId" in ref ? byEmployee.get(ref.employeeId) : byDocument.get(ref.documentId)) ?? null;
  };
}

export async function listAuditEntries(db: AuditReadDb, viewer: Viewer, filters: AuditFilters): Promise<AuditListPage> {
  await requireActiveHrAdmin(db, viewer);
  const { where: baseWhere, problems, affected } = await buildAuditWhere(db, filters, viewer.demoSandboxIds);
  if (problems.length > 0) return { items: [], total: 0, page: 1, pageCount: 1, problems, affected };
  const demoFilter = demoVisibleAuditWhere(viewer.demoSandboxIds);
  const where: Prisma.AuditLogWhereInput = demoFilter ? { AND: [baseWhere, demoFilter] } : baseWhere;

  const total = await db.auditLog.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / AUDIT_PAGE_SIZE));
  // A page past the end (bookmarked URL, narrower filter) shows the last page instead of nothing.
  const page = Math.min(filters.page, pageCount);
  const rows = await db.auditLog.findMany({
    where,
    select: listSelect,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * AUDIT_PAGE_SIZE,
    take: AUDIT_PAGE_SIZE,
  });
  const refs = rows.map(subjectRef);
  const subjectOf = await loadSubjects(db, refs);
  const items = rows.map((row, index): AuditListItem => ({
    id: row.id.toString(),
    createdAt: row.createdAt,
    actor: row.actor ? personRef(row.actor) : null,
    entity: row.entity,
    entityId: row.entityId,
    action: row.action,
    subject: subjectOf(refs[index] ?? null),
    before: row.before,
    after: row.after,
  }));
  return { items, total, page, pageCount, problems, affected };
}

export interface AuditChangeType {
  entity: string;
  action: string;
}

/** The change types that actually occur, for the filter (GROUP BY in the database). */
export async function loadAuditChangeTypes(db: AuditReadDb, viewer: Viewer): Promise<AuditChangeType[]> {
  await requireActiveHrAdmin(db, viewer);
  const demoFilter = demoVisibleAuditWhere(viewer.demoSandboxIds);
  const groups = await db.auditLog.groupBy({
    by: ["entity", "action"],
    ...(demoFilter ? { where: demoFilter } : {}),
    orderBy: [{ entity: "asc" }, { action: "asc" }],
  });
  return groups.map(({ entity, action }) => ({ entity, action }));
}

/** Everyone, active or not, for the AMEI suggestions: a GDPR request often comes from a former employee. */
export async function loadAuditPeople(db: AuditReadDb, viewer: Viewer): Promise<PersonRef[]> {
  await requireActiveHrAdmin(db, viewer);
  const demoFilter = demoVisibleEmployeeWhere(viewer.demoSandboxIds);
  const people = await db.employee.findMany({
    ...(demoFilter ? { where: demoFilter } : {}),
    select: { amei: true, firstName: true, lastName: true },
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { amei: "asc" }],
  });
  return people.map(personRef);
}
