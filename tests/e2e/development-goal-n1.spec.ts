import { expect as baseExpect, test, type Browser, type Page } from "@playwright/test";
import {
  closeTestData,
  documentAudits,
  documentStatus,
  findTeams,
  openCycleYear,
  prepareCompleteDocument,
  resetDocuments,
  withClient,
  type Person,
  type Team,
} from "./support/workflow-data";

// v2-16 end to end (O1, Mati 9.12.2026): N+1 adds a development goal to a report's DRAFT from the
// team review page. Development goals are outside the package, so it applies at once: the
// employee's draft stays a draft, the goal is in their plan marked "Zmieniony przez N+1", and one
// N4-style mail is queued for them. Dev login on the synthetic seed; the document is prepared by
// support/workflow-data.ts, so the test repeats.
// React <Activity> keeps the previous route in the DOM (hidden): role queries skip hidden elements.

const expect = baseExpect.configure({ timeout: 20_000 });
const TEST_TIMEOUT_MS = 180_000;

/**
 * Teams 0-7: workflow.spec.ts, 8: draft-warning, 9: goal-centre, 10-11: workflow-v2, 12-13:
 * team-goal. 20, not 14: team-goal.spec.ts gives team 13's report a substitute validator while it
 * runs, which drops that team from findTeams and shifts every later index by one.
 */
const TEAM_INDEX = 20;
const COMPETENCY = "E2E v2-16: Negocjacje z dostawcami";
const MANAGER_BADGE = "Zmieniony przez N+1";

async function signIn(browser: Browser, person: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(person.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  return page;
}

/** v2-16 mails queued for the employee about N+1's new development goals. */
async function developmentGoalMails(employee: Person): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notification_outbox WHERE kind = 'devgoal.byManager' AND recipient_employee_id = $1`,
      [employee.id],
    );
    return result.rows[0].n;
  });
}

test.describe("[v2-16] N+1 adds a development goal to a report's draft", () => {
  test.describe.configure({ mode: "serial", timeout: TEST_TIMEOUT_MS });
  let team: Team;

  test.beforeAll(async () => {
    // Read once: the index must name the same team for the whole run (see TEAM_INDEX).
    team = (await findTeams(TEAM_INDEX + 1))[TEAM_INDEX];
  });

  test.afterAll(async () => {
    await resetDocuments([team.employee]);
    await closeTestData();
  });

  test("applied at once: the draft stays a draft, the employee sees the goal flagged, one mail", async ({ browser }) => {
    const { documentId } = await prepareCompleteDocument(team, "SZKIC", "v2-16");
    const year = await openCycleYear();
    const mailsBefore = await developmentGoalMails(team.employee);

    // N+1 on the report's review page: "Dodaj cel rozwojowy" opens the same drawer as the owner's.
    const manager = await signIn(browser, team.manager);
    await manager.goto(`/goal-centre/team/${documentId}`);
    await expect(manager.getByRole("heading", { level: 1, name: `Dokument: ${team.employee.name}` })).toBeVisible();
    const review = manager.getByRole("region", { name: "Cele rozwojowe", exact: true });
    await review.getByRole("button", { name: "Dodaj cel rozwojowy" }).click();
    const drawer = manager.getByRole("dialog", { name: "Nowy cel rozwojowy" });
    await drawer.locator("#development-goal-developmentAreaId").selectOption({ label: "Przyszła rola" });
    await drawer.getByRole("combobox", { name: /^Kompetencja/ }).selectOption({ label: "Inna – wpisz własną" });
    await drawer.getByRole("textbox", { name: /^Twoja kompetencja/ }).fill(COMPETENCY);
    await drawer.locator("#development-goal-actionTitle").fill("Warsztat negocjacyjny z działem zakupów");
    await drawer.locator("#development-goal-actionDescription").fill("Dwie sesje, dane syntetyczne.");
    await drawer.locator("#development-goal-startDate").fill(`${year}-03-01`);
    await drawer.locator("#development-goal-endDate").fill(`${year}-06-30`);
    await drawer.getByRole("button", { name: "Zapisz i zamknij" }).click();
    await expect(drawer).toBeHidden();

    const row = review.getByRole("listitem").filter({ hasText: COMPETENCY });
    await expect(row).toContainText("Dodany do planu");
    await expect(row).toContainText(MANAGER_BADGE);

    // O1: no status change, no pending package change; audited with N+1 as the actor; one mail.
    expect(await documentStatus(documentId)).toBe("SZKIC");
    const audits = await documentAudits(documentId, "CREATE_BY_MANAGER");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: team.manager.id, after: { competencyCustom: COMPETENCY, changedByManager: true } });
    expect(await developmentGoalMails(team.employee)).toBe(mailsBefore + 1);

    // The employee sees it in their own draft straight away, flagged.
    const employee = await signIn(browser, team.employee);
    await employee.goto("/goal-centre");
    const card = employee
      .getByRole("region", { name: "Cele rozwojowe", exact: true })
      .getByRole("article")
      .filter({ hasText: COMPETENCY });
    await expect(card).toContainText("Dodany do planu");
    await expect(card).toContainText(MANAGER_BADGE);
  });
});
