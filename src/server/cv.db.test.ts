import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import {
  completeCv,
  CvError,
  CV_ENTRIES_ENTITY,
  CV_PROFILE_ENTITY,
  deleteCvEntry,
  loadOwnCv,
  moveCvEntry,
  saveCvEntry,
  saveCvHeader,
} from "./cv";
import { NotFoundError, type Viewer } from "./permissions";

// v2-21 against Postgres: only the owner writes (another person's entry id is "not found" and stays
// untouched), every change writes one audit row in the same transaction, "nothing changed = nothing
// written", reorder renumbers the section, the header audit names fields but never their values,
// "complete" enforces exactly one native language, and the database CHECKs hold.

describe.skipIf(!hasTestDb)("[v2-21] CV - database", () => {
  // skipIf still runs this body to collect tests, so only connect when a test DB exists.
  const db = hasTestDb ? createTestDb() : null!;
  let ids: Map<string, number>;

  const id = (amei: string): number => {
    const value = ids.get(amei);
    if (value === undefined) throw new Error(`unknown test person ${amei}`);
    return value;
  };
  const as = (amei: string): Viewer => ({ id: id(amei), isHrAdmin: amei === "HR" });
  const audits = (entity: string) => db.auditLog.findMany({ where: { entity }, orderBy: { id: "asc" } });

  const language = (name: string, level: string) => ({ section: "language", entry: { language: name, level } });
  const job = (company: string) => ({
    section: "experience",
    entry: { company, position: "Kupiec", fromDate: "2020-01-01", toDate: null, isCurrent: true },
  });

  // M1 -> A and P; HR is admin and nobody's manager.
  beforeEach(async () => {
    await resetTestDb(db);
    ids = await insertPeople(db, [
      { amei: "M1", managerAmei: null },
      { amei: "A", managerAmei: "M1" },
      { amei: "P", managerAmei: "M1" },
      { amei: "HR", managerAmei: null },
    ]);
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: true } });
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  describe("entries", () => {
    it("the owner adds an entry: row, one CREATE audit row and 'last updated' commit together", async () => {
      const { changed, id: entryId } = await saveCvEntry(db, as("A"), job("Acme"));
      expect(changed).toBe(true);

      const row = await db.cvExperience.findUniqueOrThrow({ where: { id: entryId } });
      expect(row).toMatchObject({ employeeId: id("A"), sortOrder: 0, company: "Acme", isCurrent: true, toDate: null });
      expect(row.fromDate.toISOString()).toBe("2020-01-01T00:00:00.000Z");
      const rows = await audits(CV_ENTRIES_ENTITY.experience);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorId: id("A"), action: "CREATE", entityId: String(entryId), before: null });
      expect(rows[0]?.after).toMatchObject({ employeeId: id("A"), company: "Acme", fromDate: "2020-01-01" });

      const cv = await loadOwnCv(db, as("A"));
      expect(cv.profile.updatedAt).toBeInstanceOf(Date);
      expect(cv.sections.experience).toEqual([
        {
          id: entryId,
          values: {
            company: "Acme",
            position: "Kupiec",
            location: null,
            fromDate: "2020-01-01",
            toDate: null,
            isCurrent: true,
            description: null,
          },
        },
      ]);
      expect(cv.person).toMatchObject({ fullName: "Test A", email: "a@example.com", managerName: "Test M1" });
    });

    it("an update writes before / after; the same values again write nothing", async () => {
      const { id: entryId } = await saveCvEntry(db, as("A"), language("Polski", "C1"));
      await expect(saveCvEntry(db, as("A"), { id: entryId, ...language("Polski", "NATIVE") })).resolves.toEqual({
        changed: true,
        id: entryId,
      });
      await expect(saveCvEntry(db, as("A"), { id: entryId, ...language("Polski", "NATIVE") })).resolves.toEqual({
        changed: false,
        id: entryId,
      });
      const rows = await audits(CV_ENTRIES_ENTITY.language);
      expect(rows.map((row) => row.action)).toEqual(["CREATE", "UPDATE"]);
      expect(rows[1]?.before).toMatchObject({ employeeId: id("A"), level: "C1" });
      expect(rows[1]?.after).toMatchObject({ employeeId: id("A"), level: "NATIVE" });
    });

    it("another person cannot change, delete or move the owner's entry - not even N+1 or HR", async () => {
      const { id: entryId } = await saveCvEntry(db, as("A"), job("Acme"));
      for (const amei of ["P", "M1", "HR"]) {
        await expect(saveCvEntry(db, as(amei), { id: entryId, ...job("Hacked") })).rejects.toBeInstanceOf(NotFoundError);
        await expect(deleteCvEntry(db, as(amei), { section: "experience", id: entryId })).rejects.toBeInstanceOf(NotFoundError);
        await expect(
          moveCvEntry(db, as(amei), { section: "experience", id: entryId, direction: "up" }),
        ).rejects.toBeInstanceOf(NotFoundError);
      }
      const row = await db.cvExperience.findUniqueOrThrow({ where: { id: entryId } });
      expect(row).toMatchObject({ employeeId: id("A"), company: "Acme" });
      expect(await audits(CV_ENTRIES_ENTITY.experience)).toHaveLength(1);
      // An entry id given with the wrong section is not found either.
      await expect(deleteCvEntry(db, as("A"), { section: "activity", id: entryId })).rejects.toBeInstanceOf(NotFoundError);
    });

    it("a payload cannot name the owner: employeeId is refused at both levels", async () => {
      await expect(
        saveCvEntry(db, as("P"), { section: "language", employeeId: id("A"), entry: { language: "X", level: "A1" } }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(
        saveCvEntry(db, as("P"), { section: "language", entry: { language: "X", level: "A1", employeeId: id("A") } }),
      ).rejects.toBeInstanceOf(CvError);
      expect(await db.cvLanguage.count()).toBe(0);
    });

    it("an invalid entry is refused with its field issues and writes nothing", async () => {
      const error = await saveCvEntry(db, as("A"), {
        section: "experience",
        entry: { company: "Acme", position: "Kupiec", fromDate: "2022-01-01", toDate: "2021-01-01" },
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CvError);
      expect((error as CvError).issues).toEqual([{ field: "toDate", code: "END_BEFORE_START" }]);
      expect(await db.cvExperience.count()).toBe(0);
      expect(await db.auditLog.count()).toBe(0);
    });

    it("delete removes the row and audits its last values", async () => {
      const { id: entryId } = await saveCvEntry(db, as("A"), { section: "achievement", entry: { title: "Nagroda", year: 2024 } });
      await expect(deleteCvEntry(db, as("A"), { section: "achievement", id: entryId })).resolves.toEqual({ changed: true });
      expect(await db.cvAchievement.count()).toBe(0);
      const last = (await audits(CV_ENTRIES_ENTITY.achievement)).at(-1);
      expect(last).toMatchObject({ action: "DELETE", after: null });
      expect(last?.before).toMatchObject({ employeeId: id("A"), title: "Nagroda", year: 2024 });
    });

    it("reorder moves one place, renumbers the section and is audited; the edges do nothing", async () => {
      const first = (await saveCvEntry(db, as("A"), job("First"))).id;
      const second = (await saveCvEntry(db, as("A"), job("Second"))).id;
      const third = (await saveCvEntry(db, as("A"), job("Third"))).id;
      const order = async () => (await loadOwnCv(db, as("A"))).sections.experience.map((entry) => entry.id);

      await expect(moveCvEntry(db, as("A"), { section: "experience", id: third, direction: "up" })).resolves.toEqual({
        changed: true,
      });
      expect(await order()).toEqual([first, third, second]);

      await expect(moveCvEntry(db, as("A"), { section: "experience", id: first, direction: "up" })).resolves.toEqual({
        changed: false,
      });
      await expect(moveCvEntry(db, as("A"), { section: "experience", id: second, direction: "down" })).resolves.toEqual({
        changed: false,
      });
      expect(await order()).toEqual([first, third, second]);

      const reorders = (await audits(CV_ENTRIES_ENTITY.experience)).filter((row) => row.action === "REORDER");
      expect(reorders).toHaveLength(1);
      expect(reorders[0]).toMatchObject({ entityId: String(third) });
      expect(reorders[0]?.before).toEqual({ employeeId: id("A"), position: 3 });
      expect(reorders[0]?.after).toEqual({ employeeId: id("A"), position: 2 });
      // A new entry still goes to the end.
      const fourth = (await saveCvEntry(db, as("A"), job("Fourth"))).id;
      expect(await order()).toEqual([first, third, second, fourth]);
    });

    it("each person's CV is their own", async () => {
      await saveCvEntry(db, as("A"), language("Polski", "NATIVE"));
      await saveCvEntry(db, as("P"), language("English", "B2"));
      expect((await loadOwnCv(db, as("A"))).sections.language.map((entry) => entry.values.language)).toEqual(["Polski"]);
      expect((await loadOwnCv(db, as("P"))).sections.language.map((entry) => entry.values.language)).toEqual(["English"]);
    });
  });

  describe("header", () => {
    it("saves address / phone / summary; the audit names the changed fields, never the values", async () => {
      const header = { address: "ul. Długa 1, 30-001 Kraków", phone: "+48 600 100 200", summary: null };
      await expect(saveCvHeader(db, as("A"), header)).resolves.toEqual({ changed: true });
      await expect(saveCvHeader(db, as("A"), header)).resolves.toEqual({ changed: false });
      await expect(saveCvHeader(db, as("A"), { ...header, phone: "+48 600 100 201" })).resolves.toEqual({ changed: true });

      expect((await loadOwnCv(db, as("A"))).profile).toMatchObject({ address: header.address, phone: "+48 600 100 201" });
      const rows = await audits(CV_PROFILE_ENTITY);
      expect(rows.map((row) => row.after)).toEqual([
        { employeeId: id("A"), changedFields: ["address", "phone"] },
        { employeeId: id("A"), changedFields: ["phone"] },
      ]);
      const everything = JSON.stringify(await db.auditLog.findMany({ select: { before: true, after: true } }));
      expect(everything).not.toContain("Długa");
      expect(everything).not.toContain("600 100");
    });

    it("an empty first save writes nothing: no profile row, so no 'last updated'", async () => {
      await expect(saveCvHeader(db, as("A"), { address: "", phone: "", summary: "" })).resolves.toEqual({ changed: false });
      expect(await db.employeeProfile.count()).toBe(0);
      expect((await loadOwnCv(db, as("A"))).profile.updatedAt).toBeNull();
      expect(await db.auditLog.count()).toBe(0);
    });

    it("refuses an invalid phone and the import fields", async () => {
      await expect(saveCvHeader(db, as("A"), { phone: "call me" })).rejects.toMatchObject({ code: "PHONE_INVALID" });
      await expect(saveCvHeader(db, as("A"), { email: "x@example.com" })).rejects.toBeInstanceOf(CvError);
      expect(await db.auditLog.count()).toBe(0);
    });
  });

  describe("complete (M2: exactly one native language)", () => {
    it("refuses without a native language and with two, then records completion", async () => {
      await expect(completeCv(db, as("A"))).rejects.toMatchObject({ code: "NATIVE_MISSING" });
      await saveCvEntry(db, as("A"), language("Polski", "NATIVE"));
      const english = (await saveCvEntry(db, as("A"), language("English", "NATIVE"))).id;
      await expect(completeCv(db, as("A"))).rejects.toMatchObject({ code: "NATIVE_MULTIPLE" });
      await saveCvEntry(db, as("A"), { id: english, ...language("English", "C1") });

      await expect(completeCv(db, as("A"))).resolves.toEqual({ changed: true });
      expect((await loadOwnCv(db, as("A"))).profile.completedAt).toBeInstanceOf(Date);
      expect((await audits(CV_PROFILE_ENTITY)).at(-1)).toMatchObject({ action: "COMPLETE", actorId: id("A") });
    });

    it("marking again changes nothing; a language change that breaks the rule withdraws completion", async () => {
      const polish = (await saveCvEntry(db, as("A"), language("Polski", "NATIVE"))).id;
      await completeCv(db, as("A"));
      const completedAt = (await loadOwnCv(db, as("A"))).profile.completedAt;
      await expect(completeCv(db, as("A"))).resolves.toEqual({ changed: false });
      expect((await loadOwnCv(db, as("A"))).profile.completedAt).toEqual(completedAt);
      expect((await audits(CV_PROFILE_ENTITY)).filter((row) => row.action === "COMPLETE")).toHaveLength(1);

      // Other sections and a rule-keeping language change leave it alone.
      await saveCvEntry(db, as("A"), job("Acme"));
      await saveCvEntry(db, as("A"), language("English", "B2"));
      expect((await loadOwnCv(db, as("A"))).profile.completedAt).toEqual(completedAt);

      await deleteCvEntry(db, as("A"), { section: "language", id: polish });
      expect((await loadOwnCv(db, as("A"))).profile.completedAt).toBeNull();
      const last = (await audits(CV_PROFILE_ENTITY)).at(-1);
      expect(last).toMatchObject({ action: "UNCOMPLETE", actorId: id("A") });
      expect(last?.after).toEqual({ employeeId: id("A"), completedAt: null, reason: "NATIVE_MISSING" });
    });
  });

  describe("database CHECKs", () => {
    it("refuse a bad level, an inverted range, a current job with an end date and a zero team", async () => {
      const employeeId = id("A");
      await expect(db.cvLanguage.create({ data: { employeeId, sortOrder: 0, language: "X", level: "D1" } })).rejects.toThrow();
      await expect(
        db.cvEducation.create({
          data: { employeeId, sortOrder: 0, school: "AGH", fromDate: new Date("2020-01-01"), toDate: new Date("2019-01-01") },
        }),
      ).rejects.toThrow();
      await expect(
        db.cvExperience.create({
          data: {
            employeeId,
            sortOrder: 0,
            company: "Acme",
            position: "X",
            fromDate: new Date("2020-01-01"),
            toDate: new Date("2021-01-01"),
            isCurrent: true,
          },
        }),
      ).rejects.toThrow();
      await expect(
        db.cvManagementExperience.create({ data: { employeeId, sortOrder: 0, role: "X", teamSize: 0 } }),
      ).rejects.toThrow();
    });
  });
});
