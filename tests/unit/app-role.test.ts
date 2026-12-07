// SEC-03: the running app connects as the least-privilege role gedp_app (src/env.ts refuses
// anything else in production). Pins what that role may do, as set by migrations
// 20261109080000_audit_log_append_only and 20261113090000_rls_lockdown, so a new table that
// forgets its grants, RLS or gedp_app policy fails here. DB-backed; skipped without TEST_DATABASE_URL.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { APP_DB_ROLE } from "@/env";
import { createTestDb, hasTestDb, resetTestDb } from "../setup/db-client";

// Prisma's own bookkeeping: RLS on, no gedp_app policy, so the app sees no rows in it.
const MIGRATIONS_TABLE = "_prisma_migrations";
const AUDIT_TABLE = "audit_log";
const PERMISSION_DENIED_AUDIT = /permission denied for table audit_log/;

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

    it("grants full DML except on audit_log, and TRUNCATE nowhere", () => {
      const wrong = tables
        .filter((t) => {
          const appendOnly = t.table === AUDIT_TABLE;
          return (
            !t.can_select || !t.can_insert || t.can_update === appendOnly || t.can_delete === appendOnly || t.can_truncate
          );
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
