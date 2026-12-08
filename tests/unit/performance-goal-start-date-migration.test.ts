// v2-06 follow-up: migration 20261208170000_performance_goal_start_date_backfill gives a goal with a
// due date but no start date the start of its cycle year. Pins which goals it fills, that it leaves
// everything else (and updated_at) alone, and that it is idempotent. The SQL is re-run against rows
// built here, after `migrate deploy` already applied it to the empty test database. DB-backed;
// skipped without TEST_DATABASE_URL.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../setup/db-client";

const MIGRATION_SQL = readFileSync(
  path.join(process.cwd(), "prisma/migrations/20261208170000_performance_goal_start_date_backfill/migration.sql"),
  "utf8",
);

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const iso = (date: Date | null) => (date === null ? null : date.toISOString().slice(0, 10));

describe.runIf(hasTestDb)("migration 20261208170000_performance_goal_start_date_backfill (v2-06)", () => {
  let db: PrismaClient;

  const goals = async () =>
    (
      await db.performanceGoal.findMany({
        select: { title: true, startDate: true, dueDate: true, updatedAt: true },
        orderBy: { id: "asc" },
      })
    ).map((goal) => ({ ...goal, startDate: iso(goal.startDate), dueDate: iso(goal.dueDate) }));

  beforeAll(async () => {
    db = createTestDb();
    await resetTestDb(db);
    const employeeId = (await insertPeople(db, [{ amei: "AM0000001", managerAmei: null }])).get("AM0000001")!;
    const documentIn = async (year: number) => {
      const cycleId = (await db.cycle.create({ data: { year } })).id;
      return (await db.gedpDocument.create({ data: { employeeId, cycleId } })).id;
    };
    const doc2027 = await documentIn(2027);
    const doc2028 = await documentIn(2028);
    await db.performanceGoal.createMany({
      data: [
        { documentId: doc2027, title: "plan, no start", dueDate: day("2027-11-30"), state: "W_PLANIE" },
        { documentId: doc2027, title: "draft, no dates" },
        { documentId: doc2027, title: "has a start", startDate: day("2027-03-01"), dueDate: day("2027-09-30") },
        { documentId: doc2028, title: "other cycle", dueDate: day("2028-06-30"), state: "W_PLANIE" },
        { documentId: doc2027, title: "due before the cycle", dueDate: day("2026-12-31") },
      ],
    });
  });

  afterAll(async () => {
    try {
      await resetTestDb(db);
    } finally {
      await db?.$disconnect();
    }
  });

  it("starts a dated goal on 1 January of its cycle year, leaves the rest and updated_at alone, and is idempotent", async () => {
    const before = await goals();

    await db.$executeRawUnsafe(MIGRATION_SQL);
    const afterFirst = await goals();
    await db.$executeRawUnsafe(MIGRATION_SQL);
    const afterSecond = await goals();

    expect(afterFirst.map(({ title, startDate }) => [title, startDate])).toEqual([
      ["plan, no start", "2027-01-01"],
      ["draft, no dates", null],
      ["has a start", "2027-03-01"],
      ["other cycle", "2028-01-01"],
      ["due before the cycle", null],
    ]);
    expect(afterFirst.map((goal) => goal.updatedAt)).toEqual(before.map((goal) => goal.updatedAt));
    expect(afterSecond).toEqual(afterFirst);
  });
});
