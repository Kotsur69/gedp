// v2-10b: every app connection runs in UTC whatever the database's default zone is. For this file
// the test database's default is switched to a zone far from UTC, so the pin is proven on CI too
// (CI's Postgres runs in UTC, the local cluster in Europe/Warsaw). A client built the old way, with
// no startup option, is the control: it shows the shift the pin prevents.
// DB-backed; skipped without TEST_DATABASE_URL (see tests/setup/test-db-url.ts).
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { APP_DB_ROLE } from "@/env";
import { createPgAdapter } from "@/server/db-adapter";
import { hasTestDb, resetTestDb } from "../setup/db-client";
import { testDatabaseUrl } from "../setup/test-db-url";

const FAR_FROM_UTC = "Asia/Kolkata";
const FAR_FROM_UTC_OFFSET_SECONDS = 5.5 * 60 * 60;
const NOW_TOLERANCE_SECONDS = 1;
const MS_PER_SECOND = 1_000;
const FIXED_INSTANT = new Date("2026-12-08T12:00:00.000Z");
const TIME_ZONE_SETTING = /^timezone=/i;

describe("createPgAdapter", () => {
  it("refuses a database URL whose `options` would override the UTC pin", () => {
    const url = "postgresql://gedp@localhost:5432/gedp_test?options=-c%20TimeZone%3DEurope%2FWarsaw";
    expect(() => createPgAdapter({ connectionString: url })).toThrow(/must not set `options`/);
  });

  it("refuses a malformed URL without echoing it (it holds the password)", () => {
    const malformed = "postgresql://gedp:se#cret@";
    expect(() => createPgAdapter({ connectionString: malformed })).toThrow(/not a valid postgresql:\/\/ URL/);
    expect(() => createPgAdapter({ connectionString: malformed })).not.toThrow(/se#cret/);
  });
});

describe.runIf(hasTestDb)("database session time zone (v2-10b)", () => {
  let owner: Client;
  let appDb: PrismaClient;
  let legacyDb: PrismaClient;
  let previousSetting: string | null = null;

  /** Sets (or with null, resets) the current database's default TimeZone for new sessions. */
  async function setDatabaseTimeZone(zone: string | null): Promise<void> {
    const { rows } = await owner.query<{ name: string }>("SELECT current_database() AS name");
    const database = owner.escapeIdentifier(rows[0].name);
    await owner.query(
      zone === null
        ? `ALTER DATABASE ${database} RESET timezone`
        : `ALTER DATABASE ${database} SET timezone TO ${owner.escapeLiteral(zone)}`,
    );
  }

  async function readDatabaseTimeZoneSetting(): Promise<string | null> {
    const { rows } = await owner.query<{ setconfig: string[] | null }>(
      `SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
       WHERE d.datname = current_database() AND s.setrole = 0`,
    );
    const entry = rows[0]?.setconfig?.find((setting) => TIME_ZONE_SETTING.test(setting));
    return entry ? entry.replace(TIME_ZONE_SETTING, "") : null;
  }

  /** Seconds between a stored timestamp(3) and the current UTC wall clock, read in a non-UTC session. */
  async function wallClockDriftSeconds(employeeId: number): Promise<number> {
    const { rows } = await owner.query<{ drift: number }>(
      `SELECT extract(epoch FROM (created_at - (now() AT TIME ZONE 'UTC')))::float8 AS drift
       FROM employee WHERE id = $1`,
      [employeeId],
    );
    return rows[0].drift;
  }

  async function storedEpochSeconds(outboxId: bigint): Promise<number> {
    const { rows } = await owner.query<{ epoch: number }>(
      "SELECT extract(epoch FROM next_attempt_at)::float8 AS epoch FROM notification_outbox WHERE id = $1",
      [outboxId.toString()],
    );
    return rows[0].epoch;
  }

  /** Inserts an employee with the column default for created_at, as SQL-side writes do. */
  async function insertWithDbDefault(client: PrismaClient, amei: string): Promise<number> {
    const rows = await client.$queryRaw<{ id: number }[]>`
      INSERT INTO employee (amei, email, first_name, last_name, updated_at)
      VALUES (${amei}, ${`${amei.toLowerCase()}@example.com`}, 'Test', ${amei}, now())
      RETURNING id`;
    return rows[0].id;
  }

  const outboxRow = (kind: string) => ({
    kind,
    toAddress: "tz@example.com",
    subject: "time zone",
    bodyText: "time zone",
    nextAttemptAt: FIXED_INSTANT,
  });

  const sessionZone = async (client: PrismaClient): Promise<string> =>
    (await client.$queryRaw<{ TimeZone: string }[]>`SHOW TimeZone`)[0].TimeZone;

  beforeAll(async () => {
    const url = testDatabaseUrl();
    if (!url) throw new Error("TEST_DATABASE_URL is not set");
    owner = new Client({ connectionString: url });
    await owner.connect();
    // A run killed before afterAll leaves FAR_FROM_UTC behind; that is never the setting to restore.
    const found = await readDatabaseTimeZoneSetting();
    previousSetting = found === FAR_FROM_UTC ? null : found;
    await setDatabaseTimeZone(FAR_FROM_UTC);
    // Sessions opened from here on start in FAR_FROM_UTC unless they ask for another zone.
    await owner.end();
    owner = new Client({ connectionString: url });
    await owner.connect();
    appDb = new PrismaClient({ adapter: createPgAdapter({ connectionString: url }) });
    legacyDb = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    await resetTestDb(appDb);
  });

  afterAll(async () => {
    await appDb?.$disconnect();
    await legacyDb?.$disconnect();
    if (owner) {
      await setDatabaseTimeZone(previousSetting);
      await owner.end();
    }
  });

  it("starts sessions without the pin in the far zone (control)", async () => {
    expect((await owner.query<{ TimeZone: string }>("SHOW TimeZone")).rows[0].TimeZone).toBe(FAR_FROM_UTC);
    expect(await sessionZone(legacyDb)).toBe(FAR_FROM_UTC);
  });

  it("runs every session of a client built like src/server/db.ts in UTC", async () => {
    expect(await sessionZone(appDb)).toBe("UTC");
    const inTransaction = await appDb.$transaction((tx) => tx.$queryRaw<{ TimeZone: string }[]>`SHOW TimeZone`);
    expect(inTransaction[0].TimeZone).toBe("UTC");
  });

  it("stores created_at from @default(now()) and from the column default as UTC, matching now()", async () => {
    const viaPrisma = await appDb.employee.create({
      data: { amei: "TZ-PRISMA", email: "tz-prisma@example.com", firstName: "Test", lastName: "TZ" },
    });
    const viaSql = await insertWithDbDefault(appDb, "TZ-SQL");

    expect(Math.abs(await wallClockDriftSeconds(viaPrisma.id))).toBeLessThan(NOW_TOLERANCE_SECONDS);
    expect(Math.abs(await wallClockDriftSeconds(viaSql))).toBeLessThan(NOW_TOLERANCE_SECONDS);
    const [compared] = await appDb.$queryRaw<{ drift: number }[]>`
      SELECT extract(epoch FROM (now() - created_at))::float8 AS drift FROM employee WHERE id = ${viaSql}`;
    expect(Math.abs(compared.drift)).toBeLessThan(NOW_TOLERANCE_SECONDS);
  });

  it("keeps the instant of a DateTime written to a timestamptz column", async () => {
    const row = await appDb.notificationOutbox.create({ data: outboxRow("test.tz.pinned") });
    expect(await storedEpochSeconds(row.id)).toBe(FIXED_INSTANT.getTime() / MS_PER_SECOND);
  });

  it("shifts both by the zone offset without the pin (control)", async () => {
    const defaulted = await insertWithDbDefault(legacyDb, "TZ-LEGACY");
    expect(await wallClockDriftSeconds(defaulted)).toBeCloseTo(FAR_FROM_UTC_OFFSET_SECONDS, 0);

    const row = await legacyDb.notificationOutbox.create({ data: outboxRow("test.tz.legacy") });
    expect(await storedEpochSeconds(row.id)).toBe(FIXED_INSTANT.getTime() / MS_PER_SECOND - FAR_FROM_UTC_OFFSET_SECONDS);
  });

  it("gives the app role UTC as its default zone (migration 20261208200000)", async () => {
    const { rows } = await owner.query<{ rolconfig: string[] | null }>(
      "SELECT rolconfig FROM pg_roles WHERE rolname = $1",
      [APP_DB_ROLE],
    );
    expect(rows[0].rolconfig).toContain("TimeZone=UTC");
  });
});
