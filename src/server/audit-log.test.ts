import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import { writeAudit } from "./audit";
import * as auditLogModule from "./audit-log";
import {
  AUDIT_PAGE_SIZE,
  buildAuditWhere,
  DATA_EXPORT_ENTITY,
  EMPLOYEE_ENTITY,
  EMPLOYEE_EXPORT_ACTION,
  listAuditEntries,
  loadAuditChangeTypes,
  parseAuditFilters,
  subjectRef,
  type AuditReadDb,
} from "./audit-log";
import { AUDIT_ENTITY as EMPLOYEE_ADMIN_ENTITY } from "./employee-admin";
import { EMPLOYEE_EXPORT_ACTION as GDPR_EXPORT_ACTION } from "./export/employee-data";
import { AUDIT_ENTITY as EXPORT_ENTITY } from "./export/service";
import { ForbiddenError } from "./permissions";

const HR = { id: 1, isHrAdmin: true };
const filters = (raw: Record<string, unknown> = {}) => parseAuditFilters(raw);

const PEOPLE = [
  { id: 1, amei: "AM0001", firstName: "Hanna", lastName: "Kadrowa", documents: [] },
  { id: 11, amei: "AM0011", firstName: "Łucja", lastName: "Żółkiewska", documents: [{ id: 501 }, { id: 502 }] },
];

const auditRow = (id: number, overrides: Record<string, unknown> = {}) => ({
  id: BigInt(id),
  createdAt: new Date("2027-02-01T10:00:00Z"),
  entity: "performance_goal",
  entityId: "77",
  action: "UPDATE",
  before: { documentId: 501, title: "A" },
  after: { documentId: 501, title: "B" },
  actor: { amei: "AM0001", firstName: "Hanna", lastName: "Kadrowa" },
  ...overrides,
});

/**
 * Read-only stand-in for Prisma: it has NO create / update / delete / upsert / $executeRaw, so any
 * write attempted by the viewer would throw "is not a function" and fail the test.
 */
type FakeOptions = { liveHr?: boolean; rows?: ReturnType<typeof auditRow>[]; total?: number };

function fakeDb({ liveHr = true, rows = [auditRow(1)], total }: FakeOptions = {}) {
  const db = {
    employee: {
      findFirst: vi.fn().mockResolvedValue(liveHr ? { id: HR.id } : null),
      findUnique: vi.fn(async ({ where }: { where: { amei: string } }) => PEOPLE.find((p) => p.amei === where.amei) ?? null),
      findMany: vi.fn(async ({ where }: { where: { id: { in: number[] } } }) => PEOPLE.filter((p) => where.id.in.includes(p.id))),
    },
    gedpDocument: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: number[] } } }) =>
        where.id.in.flatMap((id) => {
          const owner = PEOPLE.find((p) => p.documents.some((d) => d.id === id));
          return owner ? [{ id, employee: owner }] : [];
        }),
      ),
    },
    auditLog: {
      count: vi.fn().mockResolvedValue(total ?? rows.length),
      findMany: vi.fn().mockResolvedValue(rows),
      groupBy: vi.fn().mockResolvedValue([
        { entity: "employee", action: "HR_UPDATE" },
        { entity: "performance_goal", action: "UPDATE" },
      ]),
    },
  };
  return { db, client: db as unknown as AuditReadDb };
}

describe("[HR-09] audit log viewer - filters from the URL", () => {
  it("defaults to no filter and page 1", () => {
    expect(filters()).toEqual({ actor: "", employee: "", from: "", to: "", type: "", page: 1 });
  });

  it("upper-cases AMEIs, takes the first of repeated params, keeps malformed values for reporting", () => {
    expect(
      filters({ actor: " am0001 ", employee: ["am0011", "AM0002"], from: "2027-02-30", to: "2027-03-01", page: "-3" }),
    ).toEqual({ actor: "AM0001", employee: "AM0011", from: "2027-02-30", to: "2027-03-01", type: "", page: 1 });
    expect(filters({ employee: "x".repeat(1000) }).employee).toHaveLength(250);
  });

  it.each([
    [{ employee: "AM0011", from: "2026-02-30" }, ["INVALID_DATE"]],
    [{ employee: "AM0011", to: "yesterday" }, ["INVALID_DATE"]],
    [{ employee: `AM${"1".repeat(40)}` }, ["UNKNOWN_EMPLOYEE"]],
    [{ type: `employee:${"X".repeat(300)}` }, ["INVALID_TYPE"]],
  ])("reports %j instead of widening the list", async (raw, problems) => {
    const { db, client } = fakeDb();
    const page = await listAuditEntries(client, HR, filters(raw));
    expect(page.problems).toEqual(problems);
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });
});

describe("[HR-09] audit log viewer - where builder", () => {
  it("reports a person that does not exist instead of ignoring the filter", async () => {
    const { client } = fakeDb();
    const built = await buildAuditWhere(client, filters({ actor: "AM9999", employee: "nope!" }));
    expect(built.problems).toEqual(["UNKNOWN_ACTOR", "UNKNOWN_EMPLOYEE"]);
    expect(built.affected).toBeNull();
  });

  it("finds the affected employee's own row, documents, goal rows by snapshot documentId and exports", async () => {
    const { client } = fakeDb();
    const built = await buildAuditWhere(client, filters({ employee: "AM0011" }));
    expect(built.affected).toEqual({ id: 11, amei: "AM0011", name: "Łucja Żółkiewska" });
    const [clause] = (built.where as { AND: { OR: unknown[] }[] }).AND;
    expect(clause?.OR).toEqual(
      expect.arrayContaining([
        { entity: EMPLOYEE_ENTITY, entityId: "11" },
        { entity: DATA_EXPORT_ENTITY, after: { path: ["exportedAmeis"], array_contains: ["AM0011"] } },
        { entity: "gedp_document", entityId: { in: ["501", "502"] } },
        // `before` too: a deleted goal only has a before snapshot.
        { entity: { in: ["performance_goal", "development_goal", "group_goal_ack", "rating"] }, before: { path: ["documentId"], equals: 502 } },
        { entity: { in: ["performance_goal", "development_goal", "group_goal_ack", "rating"] }, after: { path: ["documentId"], equals: 501 } },
        // v2-21: the person's CV rows, by the employeeId in either snapshot.
        { entity: { in: expect.arrayContaining(["cv_profile", "cv_experience", "cv_language"]) }, after: { path: ["employeeId"], equals: 11 } },
        { entity: { in: expect.arrayContaining(["cv_profile", "cv_management_experience"]) }, before: { path: ["employeeId"], equals: 11 } },
      ]),
    );
  });

  it("turns a date range into company-time instants, end day inclusive", async () => {
    const { client } = fakeDb();
    const built = await buildAuditWhere(client, filters({ from: "2027-01-15", to: "2027-07-01" }));
    expect(built.where).toEqual({
      AND: [{ createdAt: { gte: new Date("2027-01-14T23:00:00Z"), lt: new Date("2027-07-01T22:00:00Z") } }],
    });
  });

  it("accepts an open-ended range and refuses a reversed one", async () => {
    const { client } = fakeDb();
    expect((await buildAuditWhere(client, filters({ to: "2027-01-15" }))).where).toEqual({
      AND: [{ createdAt: { lt: new Date("2027-01-15T23:00:00Z") } }],
    });
    expect((await buildAuditWhere(client, filters({ from: "2027-02-01", to: "2027-01-01" }))).problems).toEqual(["INVALID_RANGE"]);
  });

  it("filters by an entity or one entity + action, and reports a malformed type", async () => {
    const { client } = fakeDb();
    expect((await buildAuditWhere(client, filters({ type: "employee" }))).where).toEqual({ AND: [{ entity: "employee" }] });
    expect((await buildAuditWhere(client, filters({ type: "employee:HR_UPDATE" }))).where).toEqual({
      AND: [{ entity: "employee", action: "HR_UPDATE" }],
    });
    expect((await buildAuditWhere(client, filters({ type: "employee:'; drop" }))).problems).toEqual(["INVALID_TYPE"]);
  });

  it("ANDs the filters together", async () => {
    const { client } = fakeDb();
    const built = await buildAuditWhere(client, filters({ actor: "AM0001", type: "cycle" }));
    expect(built.where).toEqual({ AND: [{ actorId: 1 }, { entity: "cycle" }] });
  });
});

describe("[HR-09] audit log viewer - list", () => {
  it("is HR only, checked against the live row", async () => {
    await expect(listAuditEntries(fakeDb().client, { id: 2, isHrAdmin: false }, filters())).rejects.toBeInstanceOf(ForbiddenError);
    const demoted = fakeDb({ liveHr: false });
    await expect(listAuditEntries(demoted.client, HR, filters())).rejects.toBeInstanceOf(ForbiddenError);
    expect(demoted.db.auditLog.findMany).not.toHaveBeenCalled();
    await expect(loadAuditChangeTypes(demoted.client, HR)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("pages newest first, AUDIT_PAGE_SIZE per page, and clamps a page past the end", async () => {
    const { db, client } = fakeDb({ total: AUDIT_PAGE_SIZE * 2 + 1 });
    const page = await listAuditEntries(client, HR, filters({ page: "9" }));
    expect(page).toMatchObject({ total: AUDIT_PAGE_SIZE * 2 + 1, page: 3, pageCount: 3, problems: [] });
    expect(db.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: AUDIT_PAGE_SIZE * 2,
        take: AUDIT_PAGE_SIZE,
      }),
    );
  });

  it("maps rows: BIGINT id as string, actor, system actions, and the person each entry is about", async () => {
    const rows = [
      auditRow(3),
      auditRow(2, { entity: "employee", entityId: "11", action: "HR_UPDATE", actor: null, before: null, after: null }),
      auditRow(1, { entity: "cycle", entityId: "7", action: "CREATE" }),
    ];
    const page = await listAuditEntries(fakeDb({ rows }).client, HR, filters());
    expect(page.items.map((item) => [item.id, item.actor?.amei ?? null, item.subject?.amei ?? null])).toEqual([
      ["3", "AM0001", "AM0011"],
      ["2", null, "AM0011"],
      ["1", "AM0001", null],
    ]);
  });

  it("returns no rows (and runs no audit query) when a filter has a problem", async () => {
    const { db, client } = fakeDb();
    const page = await listAuditEntries(client, HR, filters({ employee: "AM4040" }));
    expect(page).toMatchObject({ items: [], total: 0, problems: ["UNKNOWN_EMPLOYEE"] });
    expect(db.auditLog.count).not.toHaveBeenCalled();
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });

  it("lists the change types that occur, grouped in the database", async () => {
    const { db, client } = fakeDb();
    expect(await loadAuditChangeTypes(client, HR)).toEqual([
      { entity: "employee", action: "HR_UPDATE" },
      { entity: "performance_goal", action: "UPDATE" },
    ]);
    expect(db.auditLog.groupBy).toHaveBeenCalledWith(expect.objectContaining({ by: ["entity", "action"] }));
  });
});

describe("[HR-09] audit log viewer - read-only by construction", () => {
  it("exports no write API", () => {
    const names = Object.keys(auditLogModule);
    expect(names.filter((name) => /create|update|delete|remove|write|edit|insert|upsert|purge/i.test(name))).toEqual([]);
  });

  it("uses the entity names the services write", () => {
    expect(EMPLOYEE_ENTITY).toBe(EMPLOYEE_ADMIN_ENTITY);
    expect(DATA_EXPORT_ENTITY).toBe(EXPORT_ENTITY);
    expect(EMPLOYEE_EXPORT_ACTION).toBe(GDPR_EXPORT_ACTION);
  });
});

describe("[HR-09] subject of an entry", () => {
  it.each([
    [{ entity: "employee", action: "HR_UPDATE", entityId: "11", before: null, after: null }, { employeeId: 11 }],
    [{ entity: "gedp_document", action: "CREATE", entityId: "501", before: null, after: null }, { documentId: 501 }],
    [{ entity: "performance_goal", action: "DELETE", entityId: "9", before: { documentId: 502 }, after: null }, { documentId: 502 }],
    [{ entity: "group_goal_ack", action: "UPDATE_BHP_COMMITMENT", entityId: "9", before: { hsCommitment: "x" }, after: { documentId: 501 } }, { documentId: 501 }],
    // v2-19: a rating row carries its document in both snapshots.
    [{ entity: "rating", action: "UPDATE", entityId: "4", before: { documentId: 503 }, after: { documentId: 503 } }, { documentId: 503 }],
    [{ entity: "employee", action: "HR_UPDATE", entityId: "not-a-number", before: null, after: null }, null],
    [{ entity: "data_export", action: "EXPORT", entityId: "2027", before: null, after: { exportedAmeis: ["AM1"] } }, null],
    [{ entity: "data_export", action: "EXPORT_EMPLOYEE", entityId: "11", before: null, after: {} }, { employeeId: 11 }],
    // v2-21: CV rows name their owner; a delete has only `before`.
    [{ entity: "cv_language", action: "CREATE", entityId: "3", before: null, after: { employeeId: 12 } }, { employeeId: 12 }],
    [{ entity: "cv_experience", action: "DELETE", entityId: "3", before: { employeeId: 12 }, after: null }, { employeeId: 12 }],
    [{ entity: "cv_profile", action: "UPDATE", entityId: "12", before: null, after: { employeeId: 12, changedFields: ["phone"] } }, { employeeId: 12 }],
  ])("%j -> %j", (row, expected) => {
    expect(subjectRef(row)).toEqual(expected);
  });
});

describe.skipIf(!hasTestDb)("[HR-09] audit log viewer - database", () => {
  const db = hasTestDb ? createTestDb() : null!;

  beforeEach(async () => {
    await resetTestDb(db);
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  it("finds every entry about one employee, including deleted goals and exports, and nobody else's", async () => {
    const ids = await insertPeople(db, [
      { amei: "TSTHR01", managerAmei: null },
      { amei: "TST0001", managerAmei: null },
      { amei: "TST0002", managerAmei: null },
    ]);
    const hrId = ids.get("TSTHR01")!;
    await db.employee.update({ where: { id: hrId }, data: { isHrAdmin: true } });
    const [mine, other] = [ids.get("TST0001")!, ids.get("TST0002")!];
    const cycle = await db.cycle.create({ data: { year: 2027 } });
    const myDoc = await db.gedpDocument.create({ data: { employeeId: mine, cycleId: cycle.id } });
    const otherDoc = await db.gedpDocument.create({ data: { employeeId: other, cycleId: cycle.id } });
    const write = (entry: Parameters<typeof writeAudit>[1]) => writeAudit(db, entry);
    await write({ actorId: hrId, entity: "employee", entityId: mine, action: "HR_UPDATE", before: { a: 1 }, after: { a: 2 } });
    await write({ actorId: mine, entity: "gedp_document", entityId: myDoc.id, action: "STATUS_SEND" });
    await write({ actorId: mine, entity: "performance_goal", entityId: 900, action: "DELETE", before: { documentId: myDoc.id } });
    await write({ actorId: hrId, entity: "data_export", entityId: 2027, action: "EXPORT", after: { exportedAmeis: ["TST0002", "TST0001"] } });
    await write({ actorId: other, entity: "performance_goal", entityId: 901, action: "CREATE", after: { documentId: otherDoc.id } });
    await write({ actorId: hrId, entity: "data_export", entityId: 2027, action: "EXPORT", after: { exportedAmeis: ["TST0002"] } });

    const page = await listAuditEntries(db, { id: hrId, isHrAdmin: true }, filters({ employee: "tst0001" }));
    expect(page.items.map((item) => item.action).sort()).toEqual(["DELETE", "EXPORT", "HR_UPDATE", "STATUS_SEND"]);
    expect(page.items.find((item) => item.action === "DELETE")?.subject?.amei).toBe("TST0001");

    const byActor = await listAuditEntries(db, { id: hrId, isHrAdmin: true }, filters({ actor: "TST0002", type: "performance_goal:CREATE" }));
    expect(byActor.total).toBe(1);
    expect(await loadAuditChangeTypes(db, { id: hrId, isHrAdmin: true })).toContainEqual({ entity: "data_export", action: "EXPORT" });
  });
});
