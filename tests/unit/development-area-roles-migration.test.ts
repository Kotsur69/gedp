// v2-07: migration 20261208180100_development_area_roles adds "Obecna rola" / "Przyszła rola" to every
// existing cycle. Pins that it is idempotent, skips a role HR already has under either name (any
// letter case, active or not) and leaves every other row alone. The SQL is re-run against rows built
// here, after `migrate deploy` already applied it to the empty test database. DB-backed; skipped
// without TEST_DATABASE_URL.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { ROLE_DEVELOPMENT_AREAS } from "@/domain/cycle-config";
import { DEVELOPMENT_AREAS } from "../../prisma/seed-data";
import { createTestDb, hasTestDb, resetTestDb } from "../setup/db-client";

const MIGRATION_SQL = readFileSync(
  path.join(process.cwd(), "prisma/migrations/20261208180100_development_area_roles/migration.sql"),
  "utf8",
);

describe("seed development areas (v2-07)", () => {
  it("seeds both role areas, and the migration inserts the same names", () => {
    expect(DEVELOPMENT_AREAS).toEqual([
      { namePl: "Obecna rola", nameEn: "Current role" },
      { namePl: "Przyszła rola", nameEn: "Future role" },
    ]);
    for (const area of ROLE_DEVELOPMENT_AREAS) {
      expect(MIGRATION_SQL).toContain(`('${area.namePl}', '${area.nameEn}')`);
    }
  });
});

describe.runIf(hasTestDb)("migration 20261208180100_development_area_roles (v2-07)", () => {
  let db: PrismaClient;
  let cycleIds: number[];

  const areasOf = (cycleId: number) =>
    db.developmentArea.findMany({
      where: { cycleId },
      select: { id: true, namePl: true, nameEn: true, isActive: true },
      orderBy: { id: "asc" },
    });
  const snapshot = () => Promise.all(cycleIds.map(areasOf));

  beforeAll(async () => {
    db = createTestDb();
    await resetTestDb(db);
    // Seeded the old way: only "Obecna rola".
    const seeded = (await db.cycle.create({ data: { year: 2026 } })).id;
    await db.developmentArea.create({ data: { cycleId: seeded, namePl: "Obecna rola", nameEn: "Current role" } });
    // HR built its own list and already added the future role, lower case and switched off.
    const hrList = (await db.cycle.create({ data: { year: 2027 } })).id;
    await db.developmentArea.createMany({
      data: [
        { cycleId: hrList, namePl: "Kariera", nameEn: "Career" },
        { cycleId: hrList, namePl: "przyszła rola", nameEn: "Next role", isActive: false },
        // Same English name as the current role, different Polish name: one unique key would clash.
        { cycleId: hrList, namePl: "Rola dziś", nameEn: "Current role" },
      ],
    });
    // A cycle with no development areas at all.
    const empty = (await db.cycle.create({ data: { year: 2028 } })).id;
    cycleIds = [seeded, hrList, empty];
  });

  afterAll(async () => {
    try {
      await resetTestDb(db);
    } finally {
      await db?.$disconnect();
    }
  });

  it("adds each missing role as an active area, changes nothing else, and is idempotent", async () => {
    const before = await snapshot();

    await db.$executeRawUnsafe(MIGRATION_SQL);
    const afterFirst = await snapshot();
    await db.$executeRawUnsafe(MIGRATION_SQL);
    const afterSecond = await snapshot();

    const future = { namePl: "Przyszła rola", nameEn: "Future role", isActive: true };
    const current = { namePl: "Obecna rola", nameEn: "Current role", isActive: true };
    const [seeded, hrList, empty] = afterFirst;
    expect(seeded.slice(0, -1)).toEqual(before[0]);
    expect(seeded.at(-1)).toMatchObject(future);
    // Both roles already present under one of their names: untouched.
    expect(hrList).toEqual(before[1]);
    expect(empty.map(({ namePl, nameEn, isActive }) => ({ namePl, nameEn, isActive }))).toEqual([current, future]);
    expect(afterSecond).toEqual(afterFirst);
  });
});
