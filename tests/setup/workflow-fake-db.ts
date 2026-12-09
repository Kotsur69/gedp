import { expect } from "vitest";
import type { DocumentStatusValue } from "@/domain/document-status";
import type { OutboxDb } from "@/server/mail/outbox";
import type { Viewer } from "@/server/permissions";
import { WorkflowError, type WorkflowReader, type WorkflowWriter } from "@/server/workflow";

// Workflow rules against an in-memory stand-in for the Prisma transaction client. It implements
// only the calls the workflow and the goal writers make, rolls back on a throw like a real
// transaction, and fails loudly on any query shape it does not understand - so a change in the
// queries shows up here instead of passing silently. Shared by the workflow test files.

type Row = Record<string, unknown>;

export interface Person {
  id: number;
  managerId: number | null;
  validatorOverrideId: number | null;
  firstName: string;
  lastName: string;
  email: string;
  isActive: boolean;
  isHrAdmin: boolean;
  /** Closure rows where this person is the descendant (depth >= 1), i.e. their N+1 and above. */
  ancestorIds: number[];
}

export interface State {
  people: Person[];
  cycle: {
    id: number;
    year: number;
    status: string;
    minPerformanceGoals: number;
    requiredWeightSum: number;
    minDevelopmentGoals: number;
    maxPerformanceGoals: number | null;
    maxDevelopmentGoals: number | null;
    minGoalWeight: number;
  };
  documents: {
    id: number;
    employeeId: number;
    cycleId: number;
    status: DocumentStatusValue;
    validatorId: number | null;
    /** v2-12: N+1 changed performance goals not yet sent to the owner. */
    pendingManagerChanges: boolean;
  }[];
  templates: { id: number; cycleId: number; type: string }[];
  acks: { id: number; documentId: number; templateId: number; hsCommitment: string | null; acknowledgedAt: Date }[];
  performanceGoals: {
    id: number;
    documentId: number;
    state: string;
    weight: number | null;
    progress: number;
    title?: string;
    changedByManager?: boolean;
  }[];
  developmentGoals: { id: number; documentId: number; state: string; progress: number; changedByManager?: boolean }[];
  /** Part 3 catalogue of the cycle (competencies and development areas share the shape). */
  competencies: CatalogEntry[];
  developmentAreas: CatalogEntry[];
  history: { id: number; documentId: number; fromStatus: string | null; toStatus: string; authorId: number; comment: string | null; createdAt: Date }[];
  /** document_revision rows (v2-12), appended inside the transaction like the real table. */
  revisions: RevisionRow[];
  audit: Row[];
  /** notification_outbox rows (v2-10), written inside the transaction like the real table. */
  outbox: OutboxRow[];
}

export interface OutboxRow {
  id: bigint;
  kind: string;
  recipientEmployeeId: number | null;
  toAddress: string;
  subject: string;
  bodyText: string;
  dedupeKey: string | null;
  status: "PENDING" | "SENT" | "FAILED";
}

export interface RevisionRow {
  id: number;
  documentId: number;
  version: number;
  kind: string;
  authorId: number;
  snapshot: unknown;
  createdAt: Date;
}

export type CatalogEntry = {
  id: number;
  cycleId: number;
  namePl: string;
  nameEn: string;
  isActive: boolean;
};

// M1 manages A and B; N2 manages M1 (so is A's N+2); OV is B's override validator; HR is HR.
export const M1 = 1;
export const A = 2;
export const B = 3;
export const N2 = 4;
export const OV = 5;
export const HR = 6;
export const DOC_A = 10;
export const DOC_B = 11;

export function person(id: number, managerId: number | null, extra: Partial<Person> = {}): Person {
  return {
    id,
    managerId,
    validatorOverrideId: null,
    firstName: "Test",
    lastName: `P${id}`,
    email: `p${id}@example.com`,
    isActive: true,
    isHrAdmin: id === HR,
    ancestorIds: [],
    ...extra,
  };
}

/** Two documents that pass every closing condition. */
export function seed(statusA: DocumentStatusValue = "SZKIC", statusB: DocumentStatusValue = "SZKIC"): State {
  return {
    people: [
      person(M1, N2, { ancestorIds: [N2] }),
      person(A, M1, { ancestorIds: [M1, N2] }),
      person(B, M1, { validatorOverrideId: OV, ancestorIds: [M1, N2] }),
      person(N2, null),
      person(OV, null),
      person(HR, null),
    ],
    cycle: {
      id: 1,
      year: 2027,
      status: "OTWARTY",
      minPerformanceGoals: 1,
      requiredWeightSum: 100,
      minDevelopmentGoals: 1,
      maxPerformanceGoals: null,
      maxDevelopmentGoals: null,
      minGoalWeight: 0,
    },
    documents: [
      { id: DOC_A, employeeId: A, cycleId: 1, status: statusA, validatorId: null, pendingManagerChanges: false },
      { id: DOC_B, employeeId: B, cycleId: 1, status: statusB, validatorId: null, pendingManagerChanges: false },
    ],
    templates: [
      { id: 100, cycleId: 1, type: "PRZYWODZTWO" },
      { id: 101, cycleId: 1, type: "WARTOSCI" },
      { id: 102, cycleId: 1, type: "BHP" },
    ],
    acks: [DOC_A, DOC_B].flatMap((documentId) =>
      [
        { templateId: 100, hsCommitment: null },
        { templateId: 101, hsCommitment: null },
        { templateId: 102, hsCommitment: "Report every near miss" },
      ].map((ack) => ({
        ...ack,
        id: documentId * 100 + ack.templateId,
        documentId,
        acknowledgedAt: new Date(Date.UTC(2027, 0, 15)),
      })),
    ),
    performanceGoals: [
      { id: 200, documentId: DOC_A, state: "W_PLANIE", weight: 60, progress: 0 },
      { id: 201, documentId: DOC_A, state: "W_PLANIE", weight: 40, progress: 50 },
      { id: 202, documentId: DOC_A, state: "SZKIC", weight: null, progress: 0 },
      { id: 210, documentId: DOC_B, state: "W_PLANIE", weight: 100, progress: 0 },
    ],
    developmentGoals: [
      { id: 300, documentId: DOC_A, state: "W_PLANIE", progress: 0 },
      { id: 310, documentId: DOC_B, state: "W_PLANIE", progress: 0 },
    ],
    competencies: [{ id: 400, cycleId: 1, namePl: "Samodzielność", nameEn: "Independence", isActive: true }],
    developmentAreas: [{ id: 410, cycleId: 1, namePl: "Projekty", nameEn: "Projects", isActive: true }],
    history: [],
    revisions: [],
    audit: [],
    outbox: [],
  };
}

// ---------------------------------------------------------------------------
// Fake client
// ---------------------------------------------------------------------------

function unsupported(what: string, value: unknown): never {
  throw new Error(`fake db: unsupported ${what}: ${JSON.stringify(value)}`);
}

/** Field equality plus `{ not }` and `{ in }`; anything else is unsupported. */
function fieldMatches(actual: unknown, condition: unknown): boolean {
  if (condition !== null && typeof condition === "object") {
    if (Object.keys(condition).length === 1 && "not" in condition) return actual !== condition.not;
    if (Object.keys(condition).length === 1 && "in" in condition && Array.isArray(condition.in)) {
      return condition.in.includes(actual);
    }
    return unsupported("field condition", condition);
  }
  return actual === condition;
}

/** `orderBy` shapes the writers use: one field, or a list of them, each "asc" / "desc". */
type OrderBy = Record<string, "asc" | "desc"> | Record<string, "asc" | "desc">[];

function sortRows<R extends object>(rows: R[], orderBy: OrderBy | undefined): R[] {
  const keys = orderBy === undefined ? [] : (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap(Object.entries);
  const value = (row: R, key: string) => {
    const field = (row as Row)[key];
    return field instanceof Date ? field.getTime() : (field as number);
  };
  return [...rows].sort((a, b) => {
    for (const [key, direction] of keys) {
      const diff = value(a, key) - value(b, key);
      if (diff !== 0) return direction === "desc" ? -diff : diff;
    }
    return 0;
  });
}

type AckKey = { documentId_templateId: { documentId: number; templateId: number } };

type Relations = Record<string, (row: Row) => Row | undefined>;

function matches(row: Row, where: unknown, relations: Relations = {}): boolean {
  if (where === undefined) return true;
  if (where === null || typeof where !== "object") return unsupported("where", where);
  return Object.entries(where).every(([key, condition]) => {
    if (key === "AND") return (condition as unknown[]).every((part) => matches(row, part, relations));
    if (key === "OR") return (condition as unknown[]).some((part) => matches(row, part, relations));
    const relation = relations[key];
    if (relation) {
      const related = relation(row);
      return related !== undefined && matches(related, condition);
    }
    if (!(key in row)) return unsupported(`field "${key}"`, condition);
    return fieldMatches(row[key], condition);
  });
}

export interface FakeOptions {
  /** Runs right after the permission read of a document, to simulate a concurrent change. */
  afterPermissionRead?: (state: State) => void;
}

export function createFakeDb(initial: State, options: FakeOptions = {}) {
  let state = structuredClone(initial);
  let nextId = 1000;
  // The permission select filters closure rows to the viewer; the fake learns the viewer per call.
  let currentViewer = 0;
  const personById = (id: unknown) => state.people.find((p) => p.id === id);
  const documentRelations: Relations = { employee: (doc) => personById(doc.employeeId) as unknown as Row | undefined };
  const findDocuments = (where: unknown) => state.documents.filter((doc) => matches(doc, where, documentRelations));
  const findAck = ({ documentId_templateId: key }: AckKey) =>
    state.acks.find((a) => a.documentId === key.documentId && a.templateId === key.templateId);
  // Reads return copies, like a real query result: a later update must not change what was read.
  const goalTable = <G extends Row>(rows: () => G[]) => ({
    findMany: async ({ where }: { where: unknown }) => rows().filter((g) => matches(g, where)).map((g) => ({ ...g })),
    // Column defaults of the real tables; the select is ignored (callers read what they wrote).
    create: async ({ data }: { data: Row }) => {
      const goal = { progress: 0, changedByManager: false, ...data, id: nextId++ } as unknown as G;
      rows().push(goal);
      return goal;
    },
    delete: async ({ where }: { where: { id: number } }) => {
      const index = rows().findIndex((g) => g.id === where.id);
      if (index < 0) throw new Error(`fake db: no goal ${where.id}`);
      return rows().splice(index, 1)[0];
    },
    findFirst: async ({ where }: { where: unknown }) => {
      const goal = rows().find((g) => matches(g, where));
      return goal ? { ...goal } : null;
    },
    findUnique: async ({ where }: { where: unknown }) => {
      const goal = rows().find((g) => matches(g, where));
      return goal ? { ...goal } : null;
    },
    count: async ({ where }: { where: unknown }) => rows().filter((g) => matches(g, where)).length,
    update: async ({ where, data }: { where: { id: number }; data: Row }) => {
      const goal = rows().find((g) => g.id === where.id);
      if (!goal) throw new Error(`fake db: no goal ${where.id}`);
      Object.assign(goal, data);
      return { ...goal };
    },
  });

  const tx = {
    $queryRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      const doc = state.documents.find((d) => d.id === values[0]);
      if (!doc) return [];
      const { status, id, year, maxPerformanceGoals, maxDevelopmentGoals, minGoalWeight } = state.cycle;
      // Both lock queries (workflow.ts, goal-document.ts) read from this one row shape.
      return [
        {
          documentStatus: doc.status,
          employeeId: doc.employeeId,
          cycleStatus: status,
          cycleId: id,
          cycleYear: year,
          hasPendingChanges: doc.pendingManagerChanges,
          maxPerformanceGoals,
          maxDevelopmentGoals,
          minGoalWeight,
        },
      ];
    },
    // The live HR check (requireActiveHrAdmin) reads the viewer's own row.
    employee: {
      findFirst: async ({ where }: { where: unknown }) => {
        const found = state.people.find((p) => matches(p as unknown as Row, where));
        return found ? { id: found.id } : null;
      },
      // WF-07 recipient lookup after the commit: the owner plus their N+1 and override contacts.
      findUnique: async ({ where }: { where: { id: number } }) => {
        if (Object.keys(where).join() !== "id") unsupported("employee.findUnique where", where);
        const found = personById(where.id);
        if (!found) return null;
        const contact = (id: number | null) => {
          const p = id === null ? undefined : personById(id);
          return p ? { id: p.id, email: p.email, isActive: p.isActive } : null;
        };
        return {
          firstName: found.firstName,
          lastName: found.lastName,
          email: found.email,
          isActive: found.isActive,
          manager: contact(found.managerId),
          validatorOverride: contact(found.validatorOverrideId),
        };
      },
    },
    gedpDocument: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        const doc = state.documents.find((d) => d.id === where.id);
        if (!doc) return null;
        const employee = personById(doc.employeeId);
        if (!employee) throw new Error(`fake db: no person ${doc.employeeId}`);
        const result = {
          id: doc.id,
          cycleId: doc.cycleId,
          status: doc.status,
          pendingManagerChanges: doc.pendingManagerChanges,
          employee: {
            id: employee.id,
            managerId: employee.managerId,
            validatorOverrideId: employee.validatorOverrideId,
            ancestors: employee.ancestorIds.includes(currentViewer) ? [{ depth: 1 }] : [],
          },
        };
        options.afterPermissionRead?.(state);
        return result;
      },
      updateMany: async ({ where, data }: { where: unknown; data: Row }) => {
        const hits = findDocuments(where);
        hits.forEach((doc) => Object.assign(doc, data));
        return { count: hits.length };
      },
    },
    cycle: { findUniqueOrThrow: async () => state.cycle },
    groupGoalTemplate: {
      findMany: async ({ where }: { where: unknown }) => state.templates.filter((t) => matches(t, where)),
      findUnique: async ({ where }: { where: { id: number } }) => state.templates.find((t) => t.id === where.id) ?? null,
    },
    groupGoalAck: {
      findMany: async ({ where }: { where: unknown }) => state.acks.filter((a) => matches(a, where)),
      // A copy, like a real query result: a later update must not change what was read.
      findUnique: async ({ where }: { where: AckKey }) => {
        const ack = findAck(where);
        return ack ? { ...ack } : null;
      },
      update: async ({ where, data }: { where: AckKey; data: Row }) => {
        const ack = findAck(where);
        if (!ack) throw new Error(`fake db: no ack ${JSON.stringify(where)}`);
        Object.assign(ack, data);
        return ack;
      },
      // v2-17: HR sets or removes a Leadership / Company values acknowledgement.
      create: async ({ data }: { data: { documentId: number; templateId: number } }) => {
        if (findAck({ documentId_templateId: data })) throw new Error(`fake db: duplicate ack ${JSON.stringify(data)}`);
        const ack = { ...data, id: nextId++, hsCommitment: null, acknowledgedAt: new Date(Date.UTC(2027, 2, 1)) };
        state.acks.push(ack);
        return { ...ack };
      },
      delete: async ({ where }: { where: AckKey }) => {
        const ack = findAck(where);
        if (!ack) throw new Error(`fake db: no ack ${JSON.stringify(where)}`);
        state.acks = state.acks.filter((a) => a !== ack);
        return ack;
      },
    },
    competency: { findMany: async ({ where }: { where: unknown }) => state.competencies.filter((c) => matches(c, where)) },
    developmentArea: {
      findMany: async ({ where }: { where: unknown }) => state.developmentAreas.filter((a) => matches(a, where)),
    },
    performanceGoal: goalTable(() => state.performanceGoals),
    // Only the default "Tekst" type: enough for a draft goal's full-replace edit.
    targetType: { findMany: async () => [{ id: 1, code: "TEKST", namePl: "Tekst", nameEn: "Text", isNumeric: false }] },
    developmentGoal: goalTable(() => state.developmentGoals),
    documentStatusHistory: {
      create: async ({ data }: { data: Omit<State["history"][number], "id" | "createdAt"> }) => {
        const row = { ...data, id: nextId++, createdAt: new Date(Date.UTC(2027, 1, 1, 9, state.history.length)) };
        state.history.push(row);
        return { id: row.id, createdAt: row.createdAt };
      },
      count: async ({ where }: { where: unknown }) => state.history.filter((h) => matches(h, where)).length,
      findFirst: async ({ where, orderBy }: { where: unknown; orderBy?: OrderBy }) =>
        sortRows(
          state.history.filter((h) => matches(h, where)),
          orderBy,
        )[0] ?? null,
      findMany: async ({ where }: { where: unknown }) =>
        state.history
          .filter((h) => matches(h, where))
          .map((h) => {
            const author = personById(h.authorId);
            return { ...h, author: { firstName: author?.firstName, lastName: author?.lastName } };
          }),
    },
    documentRevision: {
      findFirst: async ({ where, orderBy }: { where: unknown; orderBy?: OrderBy }) =>
        sortRows(
          state.revisions.filter((r) => matches(r as unknown as Row, where)),
          orderBy,
        )[0] ?? null,
      findMany: async ({ where }: { where: unknown }) => state.revisions.filter((r) => matches(r as unknown as Row, where)),
      create: async ({ data }: { data: Omit<RevisionRow, "id" | "createdAt"> }) => {
        // The unique (document_id, version) index of the real table.
        if (state.revisions.some((r) => r.documentId === data.documentId && r.version === data.version)) {
          throw new Error(`fake db: duplicate revision ${data.documentId}/${data.version}`);
        }
        const row = { ...data, id: nextId++, createdAt: new Date(Date.UTC(2027, 1, 1, 10, state.revisions.length)) };
        state.revisions.push(row);
        return { id: row.id, version: row.version };
      },
    },
    auditLog: {
      create: async ({ data }: { data: Row }) => {
        state.audit.push(data);
        return data;
      },
    },
    // Enqueue only (src/server/mail/outbox.ts); claiming and sending need real SQL and are tested
    // against Postgres in tests/unit/notification-outbox.test.ts.
    notificationOutbox: {
      createManyAndReturn: async ({
        data,
        skipDuplicates,
      }: {
        data: Omit<OutboxRow, "id" | "status">[];
        skipDuplicates?: boolean;
        select?: unknown;
      }) => {
        if (skipDuplicates !== true) unsupported("notificationOutbox.createManyAndReturn without skipDuplicates", data);
        const written: { id: bigint }[] = [];
        for (const row of data) {
          if (row.dedupeKey !== null && state.outbox.some((o) => o.dedupeKey === row.dedupeKey)) continue;
          const id = BigInt(nextId++);
          state.outbox.push({ ...row, id, status: "PENDING" });
          written.push({ id });
        }
        return written;
      },
    },
  };

  const db = {
    ...tx,
    $transaction: async <T,>(fn: (client: typeof tx) => Promise<T>): Promise<T> => {
      const snapshot = structuredClone(state);
      try {
        return await fn(tx);
      } catch (error: unknown) {
        state = snapshot;
        throw error;
      }
    },
  };
  return {
    as(viewer: Viewer): WorkflowWriter & WorkflowReader & OutboxDb {
      currentViewer = viewer.id;
      return db as unknown as WorkflowWriter & WorkflowReader & OutboxDb;
    },
    get state(): State {
      return state;
    },
  };
}

export type FakeDb = ReturnType<typeof createFakeDb>;

export const viewer = (id: number): Viewer => ({ id, isHrAdmin: id === HR });

/** A db that fails the test if anything opens a transaction: for checks that must come first. */
export const untouchable = {
  $transaction: () => {
    throw new Error("database must not be touched");
  },
} as unknown as WorkflowWriter & WorkflowReader & OutboxDb;

export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );
}

export async function expectWorkflowError(promise: Promise<unknown>, code: string, status: number): Promise<WorkflowError> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(WorkflowError);
  expect(error).toMatchObject({ code, status });
  return error as WorkflowError;
}
