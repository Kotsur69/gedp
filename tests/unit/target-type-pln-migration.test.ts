// v2-02: migration 20261208090000_target_type_pln adds PLN to every existing cycle. Pins that it is
// idempotent, skips a cycle that already has PLN, puts PLN last and leaves every other row alone.
// The SQL is re-run against rows built here, after `migrate deploy` already applied it to the empty
// test database. DB-backed; skipped without TEST_DATABASE_URL.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { TARGET_TYPES } from "../../prisma/seed-data";
import { createTestDb, hasTestDb, resetTestDb } from "../setup/db-client";

const MIGRATION_SQL = readFileSync(
  path.join(process.cwd(), "prisma/migrations/20261208090000_target_type_pln/migration.sql"),
  "utf8",
);

const SEEDED_WITHOUT_PLN = TARGET_TYPES.filter((type) => type.code !== "PLN");
const HR_PLN = { code: "PLN", namePl: "Złotówki", nameEn: "Zloty", isNumeric: true, isActive: false, sortOrder: 2 };

describe("seed target types (v2-02)", () => {
  it("lists PLN as a numeric type right after USD", () => {
    const codes = TARGET_TYPES.map((type) => type.code);
    expect(codes.indexOf("PLN")).toBe(codes.indexOf("USD") + 1);
    expect(TARGET_TYPES.find((type) => type.code === "PLN")).toEqual({
      code: "PLN",
      namePl: "Złoty (PLN)",
      nameEn: "Polish zloty (PLN)",
      isNumeric: true,
    });
  });
});

describe.runIf(hasTestDb)("migration 20261208090000_target_type_pln (v2-02)", () => {
  let db: PrismaClient;
  let cycleIds: number[];

  const typesOf = (cycleId: number) =>
    db.targetType.findMany({
      where: { cycleId },
      select: { id: true, code: true, namePl: true, nameEn: true, isNumeric: true, isActive: true, sortOrder: true },
      orderBy: { id: "asc" },
    });
  const snapshot = () => Promise.all(cycleIds.map(typesOf));

  beforeAll(async () => {
    db = createTestDb();
    await resetTestDb(db);
    // A cycle seeded the old way (LICZBA..USD as 1..6).
    const seeded = (await db.cycle.create({ data: { year: 2026 } })).id;
    await db.targetType.createMany({
      data: SEEDED_WITHOUT_PLN.map((type, index) => ({ cycleId: seeded, ...type, sortOrder: index + 1 })),
    });
    // HR moved USD to the top and added KWH at 9.
    const reordered = (await db.cycle.create({ data: { year: 2027 } })).id;
    await db.targetType.createMany({
      data: [
        { cycleId: reordered, code: "USD", namePl: "Dolar USD", nameEn: "US Dollar", isNumeric: true, sortOrder: 1 },
        { cycleId: reordered, code: "TEKST", namePl: "Tekst", nameEn: "Text", isNumeric: false, sortOrder: 2 },
        { cycleId: reordered, code: "KWH", namePl: "kWh", nameEn: "kWh", isNumeric: true, sortOrder: 9 },
      ],
    });
    // HR already added PLN by hand, with its own names, state and position.
    const hrPln = (await db.cycle.create({ data: { year: 2028 } })).id;
    await db.targetType.createMany({
      data: [
        { cycleId: hrPln, code: "TEKST", namePl: "Tekst", nameEn: "Text", isNumeric: false, sortOrder: 1 },
        { cycleId: hrPln, ...HR_PLN },
      ],
    });
    cycleIds = [seeded, reordered, hrPln];
  });

  afterAll(async () => {
    try {
      await resetTestDb(db);
    } finally {
      await db?.$disconnect();
    }
  });

  it("adds a numeric PLN after the last type of each cycle without it, changes nothing else, and is idempotent", async () => {
    const before = await snapshot();

    await db.$executeRawUnsafe(MIGRATION_SQL);
    const afterFirst = await snapshot();
    await db.$executeRawUnsafe(MIGRATION_SQL);
    const afterSecond = await snapshot();

    const pln = { code: "PLN", namePl: "Złoty (PLN)", nameEn: "Polish zloty (PLN)", isNumeric: true, isActive: true };
    const [seeded, reordered, hrPln] = afterFirst;
    expect(seeded.slice(0, -1)).toEqual(before[0]);
    expect(seeded.at(-1)).toMatchObject({ ...pln, sortOrder: 7 });
    expect(reordered.slice(0, -1)).toEqual(before[1]);
    expect(reordered.at(-1)).toMatchObject({ ...pln, sortOrder: 10 });
    expect(hrPln).toEqual(before[2]);
    expect(afterSecond).toEqual(afterFirst);
  });
});
