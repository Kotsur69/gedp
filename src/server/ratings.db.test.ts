import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, hasTestDb, insertPeople, resetTestDb } from "../../tests/setup/db-client";
import { loadDocumentSheet } from "./document-sheet";
import { ensureOwnDocument } from "./group-goals";
import { HIERARCHY_TX_OPTIONS, rebuildHierarchy } from "./hierarchy";
import { HR_CORRECTION_MAIL_KIND } from "./mail/hr-correction-mail";
import { composeRatingMail, RATING_MAIL_KIND } from "./mail/rating-mail";
import { ForbiddenError, NotFoundError, type Viewer } from "./permissions";
import {
  correctRatingAsHr,
  loadOwnRatings,
  loadRating,
  RatingError,
  RATING_ENTITY,
  saveRatingAsValidator,
} from "./ratings";
import { listTeam } from "./team";
import type { TransitionOptions } from "./workflow";

// v2-19 against Postgres: who writes (the validator, never the owner, N+2, a peer or HR as such) and
// who reads (owner, validator, every superior, HR; a peer gets the same 404 as a missing id), the
// write with its audit row and the N8 mail in one transaction, "nothing changed = nothing written",
// the closed-cycle rule, the HR correction (reason, audit, N7) and the database CHECKs.

describe.skipIf(!hasTestDb)("[v2-19] ratings - database", () => {
  // skipIf still runs this body to collect tests, so only connect when a test DB exists.
  const db = hasTestDb ? createTestDb() : null!;
  let ids: Map<string, number>;
  let cycleId: number;
  let documentId: number;

  // No mail is flushed here: the rows stay queued (sending is tested in notification-outbox.test.ts).
  const OPTIONS: TransitionOptions = { mail: { env: { GEDP_APP_URL: "https://gedp.example.com" } }, schedule: () => undefined };
  const REASON = "Calibration meeting 12.2027";

  const id = (amei: string): number => {
    const value = ids.get(amei);
    if (value === undefined) throw new Error(`unknown test person ${amei}`);
    return value;
  };
  const as = (amei: string): Viewer => ({ id: id(amei), isHrAdmin: amei === "HR" });

  const rating = (extra: Record<string, unknown> = {}) => ({
    documentId,
    performanceRating: 4,
    performanceComment: null,
    potentialRating: 3,
    potentialComment: "Może przejąć projekt zakupowy.",
    noRating: false,
    ...extra,
  });
  const save = (amei: string, input: unknown = rating()) => saveRatingAsValidator(db, as(amei), input, OPTIONS);
  const ratingMails = () => db.notificationOutbox.findMany({ where: { kind: RATING_MAIL_KIND }, orderBy: { id: "asc" } });
  const ratingAudits = () => db.auditLog.findMany({ where: { entity: RATING_ENTITY }, orderBy: { id: "asc" } });

  // N2 -> M1 -> A and P (A's peer); SUB is A's substitute validator (WF-09); HR is admin and
  // nobody's manager.
  beforeEach(async () => {
    await resetTestDb(db);
    ids = await insertPeople(db, [
      { amei: "N2", managerAmei: null },
      { amei: "M1", managerAmei: "N2" },
      { amei: "A", managerAmei: "M1" },
      { amei: "P", managerAmei: "M1" },
      { amei: "SUB", managerAmei: null },
      { amei: "HR", managerAmei: null },
    ]);
    await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: true } });
    await db.employee.update({ where: { id: id("A") }, data: { validatorOverrideId: id("SUB") } });
    await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);
    cycleId = (await db.cycle.create({ data: { year: 2027, status: "OTWARTY" } })).id;
    const doc = await ensureOwnDocument(db, as("A"), { id: cycleId, status: "OTWARTY" });
    if (!doc) throw new Error("document expected in an open cycle");
    documentId = doc.id;
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  describe("who writes", () => {
    it("N+1 saves; the row, one CREATE audit row and one N8 mail to the employee commit together", async () => {
      expect(await save("M1")).toEqual({ changed: true });

      const row = await db.rating.findUniqueOrThrow({ where: { documentId } });
      expect(row).toMatchObject({ performanceRating: 4, potentialRating: 3, noRating: false, ratedById: id("M1") });
      const audits = await ratingAudits();
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorId: id("M1"), action: "CREATE", entityId: String(row.id), before: null });
      expect(audits[0]?.after).toMatchObject({ documentId, performanceRating: 4, potentialRating: 3 });
      const mails = await ratingMails();
      expect(mails).toHaveLength(1);
      expect(mails[0]).toMatchObject({ recipientEmployeeId: id("A"), toAddress: "a@example.com" });
      // No values in the e-mail (data minimisation), only the link to the document.
      expect(mails[0]?.bodyText).not.toContain("Może przejąć");
      expect(mails[0]?.bodyText).toContain(`https://gedp.example.com/document/${documentId}`);
    });

    it("the WF-09 substitute validator may rate too", async () => {
      await save("SUB");
      expect((await db.rating.findUniqueOrThrow({ where: { documentId } })).ratedById).toBe(id("SUB"));
    });

    it("changing it later updates the row, audits before / after and mails again; an unchanged save writes nothing", async () => {
      await save("M1");
      await save("M1", rating({ performanceRating: 2, performanceComment: "Plan naprawczy." }));
      await save("M1", rating({ performanceRating: 2, performanceComment: "  Plan naprawczy.  " }));

      expect(await db.rating.count()).toBe(1);
      const audits = await ratingAudits();
      expect(audits.map((audit) => audit.action)).toEqual(["CREATE", "UPDATE"]);
      expect(audits[1]?.before).toMatchObject({ documentId, performanceRating: 4 });
      expect(audits[1]?.after).toMatchObject({ documentId, performanceRating: 2, performanceComment: "Plan naprawczy." });
      expect(await ratingMails()).toHaveLength(2);
    });

    it("'No rating' stores both ratings empty", async () => {
      await save("M1");
      await save("M1", rating({ noRating: true }));
      expect(await db.rating.findUniqueOrThrow({ where: { documentId } })).toMatchObject({
        performanceRating: null,
        potentialRating: null,
        potentialComment: null,
        noRating: true,
      });
    });

    it("in any document status (D12): an approved document can still be rated", async () => {
      await db.gedpDocument.update({ where: { id: documentId }, data: { status: "ZATWIERDZONY" } });
      expect(await save("M1")).toEqual({ changed: true });
    });

    it.each(["A", "N2", "HR"])("%s (owner, N+2, HR as such) may see but not write: ForbiddenError", async (amei) => {
      await expect(save(amei)).rejects.toBeInstanceOf(ForbiddenError);
      expect(await db.rating.count()).toBe(0);
      expect(await ratingAudits()).toHaveLength(0);
    });

    it("a peer gets NotFoundError, the same as a missing document", async () => {
      await expect(save("P")).rejects.toBeInstanceOf(NotFoundError);
      await expect(save("M1", rating({ documentId: documentId + 1000 }))).rejects.toBeInstanceOf(NotFoundError);
    });

    it("a closed cycle is read-only: CYCLE_NOT_OPEN, nothing written", async () => {
      await db.cycle.update({ where: { id: cycleId }, data: { status: "ZAMKNIETY" } });
      await expect(save("M1")).rejects.toMatchObject({ code: "CYCLE_NOT_OPEN" });
      expect(await db.rating.count()).toBe(0);
      expect(await ratingMails()).toHaveLength(0);
    });

    it("refuses an invalid payload before any write (comment rules from the shared schema)", async () => {
      await expect(save("M1", rating({ potentialComment: null }))).rejects.toMatchObject({
        code: "COMMENT_REQUIRED",
        issues: [{ field: "potentialComment", code: "COMMENT_REQUIRED" }],
      });
      await expect(save("M1", rating({ ratedById: id("N2") }))).rejects.toBeInstanceOf(RatingError);
      expect(await db.rating.count()).toBe(0);
    });

    it("a removed manager loses the right at once (live structure)", async () => {
      await db.employee.update({ where: { id: id("A") }, data: { managerId: id("N2") } });
      await db.$transaction((tx) => rebuildHierarchy(tx), HIERARCHY_TX_OPTIONS);
      await expect(save("M1")).rejects.toBeInstanceOf(NotFoundError);
      expect(await save("N2")).toEqual({ changed: true });
    });
  });

  describe("who reads", () => {
    it.each(["A", "M1", "SUB", "N2", "HR"])("%s sees the rating right after the save (D11)", async (amei) => {
      await save("M1");
      const panel = await loadRating(db, as(amei), documentId);
      expect(panel.rating).toMatchObject({ performanceRating: 4, potentialRating: 3, ratedByName: "Test M1" });
      expect(panel.canRate).toBe(amei === "M1" || amei === "SUB");
      const sheet = await loadDocumentSheet(db, as(amei), documentId);
      expect(sheet.rating?.potentialComment).toBe("Może przejąć projekt zakupowy.");
    });

    it("a peer gets NotFoundError", async () => {
      await save("M1");
      await expect(loadRating(db, as("P"), documentId)).rejects.toBeInstanceOf(NotFoundError);
    });

    it("nobody may rate in a closed cycle", async () => {
      await db.cycle.update({ where: { id: cycleId }, data: { status: "ZAMKNIETY" } });
      expect((await loadRating(db, as("M1"), documentId)).canRate).toBe(false);
    });

    it("the team list carries the rating for the badge", async () => {
      await save("M1");
      const team = await listTeam(db, as("M1"), cycleId, undefined);
      const member = team.members.find((entry) => entry.employeeId === id("A"));
      expect(member?.document?.rating).toMatchObject({ performanceRating: 4, potentialRating: 3 });
    });
  });

  describe("HR correction", () => {
    it("corrects with a reason: keeps the rater, audits UPDATE_BY_HR with the reason, N7 to owner and N+1", async () => {
      await save("M1");
      expect(await correctRatingAsHr(db, as("HR"), { ...rating({ potentialRating: 5 }), reason: REASON }, OPTIONS)).toEqual({
        changed: true,
      });

      expect(await db.rating.findUniqueOrThrow({ where: { documentId } })).toMatchObject({ potentialRating: 5, ratedById: id("M1") });
      const audits = await ratingAudits();
      expect(audits.at(-1)).toMatchObject({ actorId: id("HR"), action: "UPDATE_BY_HR" });
      expect(audits.at(-1)?.after).toMatchObject({ documentId, potentialRating: 5, reason: REASON });
      const mails = await db.notificationOutbox.findMany({ where: { kind: HR_CORRECTION_MAIL_KIND } });
      expect(mails.map((mail) => mail.recipientEmployeeId).toSorted()).toEqual([id("M1"), id("A")].toSorted());
      // N8 only for N+1's own save, not for HR's correction.
      expect(await ratingMails()).toHaveLength(1);
    });

    it("creates a missing rating as CREATE_BY_HR, also in a closed cycle", async () => {
      await db.cycle.update({ where: { id: cycleId }, data: { status: "ZAMKNIETY" } });
      await correctRatingAsHr(db, as("HR"), { ...rating(), reason: REASON }, OPTIONS);
      expect((await ratingAudits())[0]).toMatchObject({ action: "CREATE_BY_HR" });
    });

    it("needs a reason, an HR admin and someone else's document", async () => {
      await expect(correctRatingAsHr(db, as("HR"), { ...rating(), reason: "  " }, OPTIONS)).rejects.toMatchObject({
        code: "REASON_REQUIRED",
      });
      await expect(correctRatingAsHr(db, as("M1"), { ...rating(), reason: REASON }, OPTIONS)).rejects.toBeInstanceOf(ForbiddenError);
      await db.employee.update({ where: { id: id("HR") }, data: { isHrAdmin: false } });
      await expect(correctRatingAsHr(db, as("HR"), { ...rating(), reason: REASON }, OPTIONS)).rejects.toBeInstanceOf(ForbiddenError);
      expect(await db.rating.count()).toBe(0);
    });
  });

  describe("database CHECKs", () => {
    it("refuses a value outside 1-5 and ratings next to 'no rating'", async () => {
      await save("M1");
      await expect(db.$executeRaw`UPDATE rating SET performance_rating = 6`).rejects.toThrow(/rating_performance_rating_check/);
      await expect(db.$executeRaw`UPDATE rating SET potential_rating = 0`).rejects.toThrow(/rating_potential_rating_check/);
      await expect(db.$executeRaw`UPDATE rating SET no_rating = true`).rejects.toThrow(/rating_no_rating_check/);
    });

    it("allows one rating per document", async () => {
      await save("M1");
      await expect(db.rating.create({ data: { documentId, noRating: true, ratedById: id("M1") } })).rejects.toThrow();
    });
  });

  describe("[v2-20] own ratings page", () => {
    it("returns only the viewer's own ratings, newest year first, 'No rating' included", async () => {
      await save("M1");
      // An older, closed year rated "No rating", and a peer's rating that A must never see.
      const closed = await db.cycle.create({ data: { year: 2026, status: "ZAMKNIETY" } });
      const older = await db.gedpDocument.create({
        data: { employeeId: id("A"), cycleId: closed.id, status: "ZATWIERDZONY" },
      });
      await db.rating.create({ data: { documentId: older.id, noRating: true, ratedById: id("M1") } });
      const peerDocument = await ensureOwnDocument(db, as("P"), { id: cycleId, status: "OTWARTY" });
      if (!peerDocument) throw new Error("document expected in an open cycle");
      await save("M1", rating({ documentId: peerDocument.id, performanceRating: 2, performanceComment: "Do poprawy." }));

      const own = await loadOwnRatings(db, as("A"));
      expect(own.map((entry) => [entry.cycleYear, entry.documentId])).toEqual([
        [2027, documentId],
        [2026, older.id],
      ]);
      expect(own[0].rating).toMatchObject({ performanceRating: 4, potentialRating: 3, noRating: false });
      expect(own[0].rating.ratedByName).toMatch(/\S+ \S+/);
      expect(own[1].rating).toMatchObject({ performanceRating: null, potentialRating: null, noRating: true });

      expect((await loadOwnRatings(db, as("P"))).map((entry) => entry.documentId)).toEqual([peerDocument.id]);
    });

    it("is empty for someone never rated, even their manager or HR", async () => {
      await save("M1");
      expect(await loadOwnRatings(db, as("M1"))).toEqual([]);
      expect(await loadOwnRatings(db, as("HR"))).toEqual([]);
    });

    it("refuses a viewer without an id instead of dropping the filter", async () => {
      await save("M1");
      const broken = { id: undefined, isHrAdmin: false } as unknown as Viewer;
      await expect(loadOwnRatings(db, broken)).rejects.toThrow(/invalid viewer id/);
    });
  });
});

describe("[v2-19] N8 mail content", () => {
  it("names the manager and the year in both languages, never a rating", () => {
    const mail = composeRatingMail({ managerName: "Anna Nowak", cycleYear: 2027, link: "https://gedp.example.com/document/7" });
    expect(mail.subject).toContain("2027");
    expect(mail.text).toContain("Anna Nowak");
    expect(mail.text).toContain("https://gedp.example.com/document/7");
    expect(mail.subject.split(" | ")).toHaveLength(2);
  });
});
