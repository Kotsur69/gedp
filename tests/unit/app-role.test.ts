// SEC-03: the running app connects as the least-privilege role gedp_app (src/env.ts refuses
// anything else in production). Pins what that role may do, as set by migrations
// 20261109080000_audit_log_append_only and 20261113090000_rls_lockdown, so a new table that
// forgets its grants, RLS or gedp_app policy fails here. DB-backed; skipped without TEST_DATABASE_URL.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { APP_DB_ROLE } from "@/env";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../setup/db-client";

// Prisma's own bookkeeping: RLS on, no gedp_app policy, so the app sees no rows in it.
const MIGRATIONS_TABLE = "_prisma_migrations";
const AUDIT_TABLE = "audit_log";
const PERMISSION_DENIED_AUDIT = /permission denied for table audit_log/;
// Migration 20261208210000: the app moves a queued mail's delivery state, never its content.
const OUTBOX_TABLE = "notification_outbox";
const OUTBOX_UPDATABLE_COLUMNS = ["attempts", "last_error_code", "next_attempt_at", "sent_at", "status"];
const PERMISSION_DENIED_OUTBOX = /permission denied for table notification_outbox/;
// Migration 20261209090100 (v2-12): workflow snapshots are append-only like audit_log.
const REVISION_TABLE = "document_revision";
const PERMISSION_DENIED_REVISION = /permission denied for table document_revision/;

class RollbackSignal extends Error {}

/** Runs `work` as gedp_app inside a transaction that is always rolled back. */
async function asAppRole<T>(db: PrismaClient, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const out: { value?: T } = {};
  await db
    .$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${APP_DB_ROLE}`);
      out.value = await work(tx);
      throw new RollbackSignal();
    })
    .catch((error: unknown) => {
      if (!(error instanceof RollbackSignal)) throw error;
    });
  if (!("value" in out)) throw new Error("asAppRole: the work did not complete");
  return out.value as T;
}

interface TableRights {
  table: string;
  rls: boolean;
  app_policy: boolean;
  can_select: boolean;
  can_insert: boolean;
  /** UPDATE on the whole table (every column, present and future). */
  can_update_table: boolean;
  /** UPDATE on at least one column. */
  can_update: boolean;
  can_delete: boolean;
  can_truncate: boolean;
}

describe.runIf(hasTestDb)("gedp_app role (SEC-03)", () => {
  let db: PrismaClient;
  let auditId: bigint;

  beforeAll(async () => {
    db = createTestDb();
    await resetTestDb(db);
    // Written as the owner, the way a real audit row exists before anyone tries to change it.
    const row = await db.auditLog.create({
      data: { entity: "employee", entityId: "1", action: "update", before: { a: 1 }, after: { a: 2 } },
    });
    auditId = row.id;
  });

  afterAll(async () => {
    try {
      await resetTestDb(db);
    } finally {
      await db?.$disconnect();
    }
  });

  describe("audit_log is append-only", () => {
    it("lets the app read and append", async () => {
      const count = await asAppRole(db, async (tx) => {
        await tx.auditLog.create({ data: { entity: "employee", entityId: "2", action: "create" } });
        return tx.auditLog.count();
      });
      expect(count).toBe(2);
    });

    it.each([
      ["UPDATE", `UPDATE ${AUDIT_TABLE} SET action = 'forged'`],
      ["DELETE", `DELETE FROM ${AUDIT_TABLE}`],
      ["TRUNCATE", `TRUNCATE ${AUDIT_TABLE}`],
    ])("refuses %s in SQL", async (_verb, sql) => {
      await expect(asAppRole(db, (tx) => tx.$executeRawUnsafe(sql))).rejects.toThrow(PERMISSION_DENIED_AUDIT);
    });

    it("refuses update and delete through the Prisma client the app uses", async () => {
      await expect(
        asAppRole(db, (tx) => tx.auditLog.update({ where: { id: auditId }, data: { action: "forged" } })),
      ).rejects.toThrow(PERMISSION_DENIED_AUDIT);
      await expect(asAppRole(db, (tx) => tx.auditLog.deleteMany({}))).rejects.toThrow(PERMISSION_DENIED_AUDIT);
    });
  });

  describe("document_revision is append-only (v2-12)", () => {
    let documentId: number;

    beforeAll(async () => {
      // Written as the owner: a person, a cycle and their document for the revisions to belong to.
      const people = await insertPeople(db, [{ amei: "REV1", managerAmei: null }]);
      const employeeId = people.get("REV1")!;
      const cycle = await db.cycle.create({ data: { year: 2031, status: "OTWARTY" } });
      documentId = (await db.gedpDocument.create({ data: { employeeId, cycleId: cycle.id } })).id;
      await db.documentRevision.create({
        data: { documentId, version: 1, kind: "SENT", authorId: employeeId, snapshot: { version: 1, performanceGoals: [] } },
      });
    });

    it("lets the app read and append", async () => {
      const count = await asAppRole(db, async (tx) => {
        const first = await tx.documentRevision.findFirstOrThrow({ where: { documentId } });
        await tx.documentRevision.create({
          data: { documentId, version: 2, kind: "APPROVED", authorId: first.authorId, snapshot: { version: 1, performanceGoals: [] } },
        });
        return tx.documentRevision.count({ where: { documentId } });
      });
      expect(count).toBe(2);
    });

    it.each([
      ["UPDATE", `UPDATE ${REVISION_TABLE} SET kind = 'APPROVED'`],
      ["DELETE", `DELETE FROM ${REVISION_TABLE}`],
      ["TRUNCATE", `TRUNCATE ${REVISION_TABLE}`],
    ])("refuses %s in SQL", async (_verb, sql) => {
      await expect(asAppRole(db, (tx) => tx.$executeRawUnsafe(sql))).rejects.toThrow(PERMISSION_DENIED_REVISION);
    });

    it("refuses a snapshot that is not an object with a goal list (CHECK)", async () => {
      await expect(
        db.$executeRaw`INSERT INTO document_revision (document_id, version, kind, author_id, snapshot)
          SELECT ${documentId}, 9, 'SENT', author_id, '{"version": 1}'::jsonb FROM document_revision LIMIT 1`,
      ).rejects.toThrow(/document_revision_snapshot_check/);
    });
  });

  describe("notification_outbox: delivery state only (v2-10c)", () => {
    /** Queues one mail as the app would and returns its id (statements below touch only that row). */
    async function insertMail(tx: Prisma.TransactionClient, recipientId: number | null = null): Promise<bigint> {
      const [mail] = await tx.$queryRaw<{ id: bigint }[]>`
        INSERT INTO notification_outbox (kind, recipient_employee_id, to_address, subject, body_text)
        VALUES ('wf07.approved', ${recipientId}::int, 'person1@example.com', 'GEDP 2027: approved', 'Body')
        RETURNING id`;
      return mail.id;
    }

    it("may update exactly the delivery-state columns, not the table", async () => {
      const columns = await db.$queryRaw<{ name: string }[]>`
        SELECT a.attname AS name FROM pg_attribute a
        WHERE a.attrelid = ${OUTBOX_TABLE}::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(${APP_DB_ROLE}, a.attrelid, a.attnum, 'UPDATE')
        ORDER BY a.attname`;
      expect(columns.map((c) => c.name)).toEqual(OUTBOX_UPDATABLE_COLUMNS);
      const [table] = await db.$queryRaw<{ can_update_table: boolean }[]>`
        SELECT has_table_privilege(${APP_DB_ROLE}, ${OUTBOX_TABLE}, 'UPDATE') AS can_update_table`;
      expect(table.can_update_table).toBe(false);
    });

    it("lets the app queue a mail and record its delivery", async () => {
      const updated = await asAppRole(db, async (tx) => {
        const id = await insertMail(tx);
        return tx.$executeRaw`
          UPDATE notification_outbox
          SET status = 'SENT', sent_at = statement_timestamp(), attempts = attempts + 1,
              next_attempt_at = statement_timestamp(), last_error_code = NULL
          WHERE id = ${id}`;
      });
      expect(updated).toBe(1);
    });

    it.each([
      ["to_address", "to_address = 'attacker@example.com'"],
      ["subject", "subject = 'forged'"],
      ["body_text", "body_text = 'forged'"],
      ["kind", "kind = 'forged'"],
      ["recipient_employee_id", "recipient_employee_id = NULL"],
      ["dedupe_key", "dedupe_key = NULL"],
      ["created_at", "created_at = statement_timestamp()"],
    ])("refuses to rewrite %s of a queued mail", async (_column, assignment) => {
      await expect(
        asAppRole(db, async (tx) => {
          const id = await insertMail(tx);
          return tx.$executeRawUnsafe(`UPDATE ${OUTBOX_TABLE} SET ${assignment} WHERE id = $1`, id);
        }),
      ).rejects.toThrow(PERMISSION_DENIED_OUTBOX);
    });

    it("refuses an update of the content through the Prisma client the app uses", async () => {
      await expect(
        asAppRole(db, async (tx) => {
          const id = await insertMail(tx);
          return tx.notificationOutbox.update({ where: { id }, data: { toAddress: "attacker@example.com" } });
        }),
      ).rejects.toThrow(PERMISSION_DENIED_OUTBOX);
    });

    it("can still delete an employee with queued mail (the FK's SET NULL runs as the table owner)", async () => {
      const employeeId = (await insertPeople(db, [{ amei: "OUTBOXROLE", managerAmei: null }])).get("OUTBOXROLE")!;
      const recipient = await asAppRole(db, async (tx) => {
        const id = await insertMail(tx, employeeId);
        await tx.$executeRaw`DELETE FROM employee WHERE id = ${employeeId}`;
        const [mail] = await tx.$queryRaw<{ recipient: number | null }[]>`
          SELECT recipient_employee_id AS recipient FROM notification_outbox WHERE id = ${id}`;
        return mail;
      });
      expect(recipient).toEqual({ recipient: null });
    });
  });

  describe("role attributes", () => {
    it("is no superuser, cannot bypass RLS, create roles or databases", async () => {
      const [role] = await db.$queryRaw<
        { rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean; rolcreatedb: boolean }[]
      >`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = ${APP_DB_ROLE}`;
      expect(role).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false });
    });

    it("owns nothing and cannot create objects in schema public", async () => {
      const [rights] = await db.$queryRaw<{ owned: number; can_create: boolean }[]>`
        SELECT (SELECT count(*)::int FROM pg_class WHERE relowner = r.oid) AS owned,
               has_schema_privilege(r.oid, 'public', 'CREATE') AS can_create
        FROM pg_roles r WHERE r.rolname = ${APP_DB_ROLE}`;
      expect(rights).toEqual({ owned: 0, can_create: false });
      await expect(
        asAppRole(db, (tx) => tx.$executeRawUnsafe("CREATE TABLE public.app_role_probe (id int)")),
      ).rejects.toThrow(/permission denied for schema public/);
    });

    it("is a member of no role, so no REVOKE can be undone by inherited rights", async () => {
      const memberships = await db.$queryRaw<{ granted: string }[]>`
        SELECT g.rolname AS granted FROM pg_auth_members m
        JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
        WHERE r.rolname = ${APP_DB_ROLE}`;
      expect(memberships).toEqual([]);
    });

    it("has no rights on the migration history (migration 20261207090000)", async () => {
      // Control: the history exists, so the refusals below are about rights, not a missing table.
      const asOwner = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${MIGRATIONS_TABLE}`);
      expect(asOwner[0].n).toBeGreaterThan(0);
      const [rights] = await db.$queryRaw<{ any_right: boolean }[]>`
        SELECT has_table_privilege(${APP_DB_ROLE}, ${MIGRATIONS_TABLE}, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS any_right`;
      expect(rights.any_right).toBe(false);
      const denied = /permission denied for table _prisma_migrations/;
      await expect(
        asAppRole(db, (tx) => tx.$queryRawUnsafe(`SELECT count(*) FROM ${MIGRATIONS_TABLE}`)),
      ).rejects.toThrow(denied);
      await expect(
        asAppRole(db, (tx) => tx.$executeRawUnsafe(`DELETE FROM ${MIGRATIONS_TABLE}`)),
      ).rejects.toThrow(denied);
    });
  });

  describe("every app table", () => {
    let tables: TableRights[];

    beforeAll(async () => {
      tables = await db.$queryRaw<TableRights[]>`
        SELECT c.relname AS "table",
               c.relrowsecurity AS rls,
               -- The policy must open every command to every row; a FOR SELECT, USING (false) or
               -- RESTRICTIVE policy would leave the app blind or read-only on that table.
               EXISTS (
                 SELECT 1 FROM pg_policy p
                 WHERE p.polrelid = c.oid AND r.oid = ANY (p.polroles)
                   AND p.polcmd = '*' AND p.polpermissive
                   AND pg_get_expr(p.polqual, p.polrelid) = 'true'
                   AND pg_get_expr(p.polwithcheck, p.polrelid) = 'true'
               ) AS app_policy,
               has_table_privilege(r.oid, c.oid, 'SELECT') AS can_select,
               has_table_privilege(r.oid, c.oid, 'INSERT') AS can_insert,
               has_table_privilege(r.oid, c.oid, 'UPDATE') AS can_update_table,
               -- Any column: a column-level GRANT UPDATE (action) would make audit rows rewritable too.
               has_any_column_privilege(r.oid, c.oid, 'UPDATE') AS can_update,
               has_table_privilege(r.oid, c.oid, 'DELETE') AS can_delete,
               has_table_privilege(r.oid, c.oid, 'TRUNCATE') AS can_truncate
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN (SELECT oid FROM pg_roles WHERE rolname = ${APP_DB_ROLE}) r
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname <> ${MIGRATIONS_TABLE}
        ORDER BY c.relname`;
    });

    it("finds the app tables", () => {
      expect(tables.map((t) => t.table)).toEqual(expect.arrayContaining(["employee", "cycle", AUDIT_TABLE]));
    });

    it("has RLS enabled with a gedp_app policy", () => {
      const missing = tables.filter((t) => !t.rls || !t.app_policy).map((t) => t.table);
      expect(missing).toEqual([]);
    });

    it("grants full DML except on audit_log, document_revision and notification_outbox, and TRUNCATE nowhere", () => {
      const wrong = tables
        .filter((t) => {
          if (!t.can_select || !t.can_insert || t.can_truncate) return true;
          // Append-only: no UPDATE on any column, no DELETE.
          if (t.table === AUDIT_TABLE || t.table === REVISION_TABLE) return t.can_update || t.can_delete;
          // Column-level UPDATE only; which columns is pinned in its own block below.
          if (t.table === OUTBOX_TABLE) return t.can_update_table || !t.can_update || !t.can_delete;
          return !t.can_update_table || !t.can_delete;
        })
        .map((t) => t.table);
      expect(wrong).toEqual([]);
    });

    it("may use every sequence (inserts with generated ids)", async () => {
      const blocked = await db.$queryRaw<{ name: string }[]>`
        SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          -- CASE: the planner may evaluate the privilege call before the relkind filter.
          AND CASE WHEN c.relkind = 'S' THEN NOT has_sequence_privilege(${APP_DB_ROLE}, c.oid, 'USAGE') ELSE false END`;
      expect(blocked).toEqual([]);
    });
  });
});
