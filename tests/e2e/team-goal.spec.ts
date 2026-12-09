import { expect as baseExpect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { setValidatorOverride, teamGoalCopies, teamGoalMailRecipients } from "./support/team-goal-data";
import {
  closeTestData,
  documentStatus,
  findTeams,
  ownDocumentId,
  prepareCompleteDocument,
  resetDocuments,
  type Person,
  type Team,
} from "./support/workflow-data";

// v2-15 end to end (plan v2 D7; weights: Łukasz 8.12.2026, Mati 8.12.2026): N+1 opens "Nowy cel
// zespołowy" on the team view and assigns one goal to 2 of the 3 people they validate. The employee
// with an approved 100% plan gets it sent back with the cascade badge and the over-100% notice,
// lowers a weight and re-sends; the colleague without a document gets one with the goal; the third
// person gets nothing; both recipients - and only they - get an N5 mail.
// React <Activity> keeps the previous route in the DOM (hidden): role queries skip hidden elements.

const expect = baseExpect.configure({ timeout: 20_000 });
const TEST_TIMEOUT_MS = 240_000;

/** Teams 0-7: workflow.spec.ts, 8: draft-warning, 9: goal-centre, 10-11: workflow-v2. */
const TEAM_INDEX = 12;
/** Team 13 lends its first report as the third person N+1 validates (WF-09 substitute). */
const LENDING_TEAM_INDEX = 13;
const TITLE = "E2E v2-15: cel zespołowy – mniej odpadów";
const TEAM_WEIGHT = 30;

async function signIn(browser: Browser, person: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(person.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  return page;
}

const part2 = (page: Page): Locator => page.getByRole("region", { name: "Cele wydajnościowe" });
const statusPanel = (page: Page): Locator => page.getByRole("region", { name: "Status dokumentu" });
const card = (page: Page, title: string): Locator => page.getByRole("article").filter({ hasText: title });
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const byId = (a: number, b: number): number => a - b;

/** The goal form, filled completely (a team goal goes straight into the plans). */
async function fillGoal(page: Page, dialog: Locator): Promise<void> {
  await dialog.locator("#performance-goal-title").fill(TITLE);
  await dialog.locator("#performance-goal-description").fill("Mniej odpadów na wszystkich liniach zespołu (dane syntetyczne).");
  await dialog.locator("#performance-goal-target").fill("Poniżej 2%");
  await dialog.locator("#performance-goal-measures").fill("Raport miesięczny");
  await dialog.locator("#performance-goal-weight").fill(String(TEAM_WEIGHT));
  // Each calendar opens on a day inside the cycle year; the same day for both is a valid range.
  for (const field of ["startDate", "dueDate"] as const) {
    const picker = dialog.locator(`#performance-goal-${field}`);
    await picker.click();
    await expect(dialog.locator("[role=grid] button:focus")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(picker).not.toContainText("Wybierz datę");
  }
}

test.describe("[v2-15] team goal: N+1 assigns one goal to people they tick", () => {
  test.describe.configure({ timeout: TEST_TIMEOUT_MS });

  let team: Team;
  let third: Person;

  test.beforeAll(async () => {
    // Resolved once, before the substitute is set (which takes team 13 out of findTeams).
    const teams = await findTeams(LENDING_TEAM_INDEX + 1);
    team = teams[TEAM_INDEX];
    third = teams[LENDING_TEAM_INDEX].employee;
    await setValidatorOverride(third, team.manager);
  });

  test.afterAll(async () => {
    await setValidatorOverride(third, null);
    await closeTestData();
  });

  test("N+1 assigns to 2 of 3; they see the cascade badge, the employee the over-100% notice; mail to both", async ({
    browser,
  }) => {
    const doc = await prepareCompleteDocument(team, "ZATWIERDZONY", "v2-15", [100]);
    await resetDocuments([team.peer, third]);

    // N+1: the team view, "Nowy cel zespołowy", the goal, two of the three people.
    const manager = await signIn(browser, team.manager);
    await manager.goto("/goal-centre/team");
    await manager.getByRole("button", { name: "Nowy cel zespołowy" }).click();
    const dialog = manager.getByRole("dialog", { name: "Nowy cel zespołowy" });
    await fillGoal(manager, dialog);
    const assignTo = dialog.getByRole("group", { name: "Przypisz do" });
    const checkboxOf = (person: Person) => assignTo.getByRole("checkbox", { name: new RegExp(escapeRegExp(person.name)) });
    for (const person of [team.employee, team.peer, third]) await expect(checkboxOf(person)).toBeVisible();
    // The approved plan will go back to its owner: the row says so before the save.
    await expect(assignTo.getByText(/plan wróci do pracownika/)).toHaveCount(1);
    await checkboxOf(team.employee).check();
    await checkboxOf(team.peer).check();
    await expect(assignTo).toContainText("Zaznaczono: 2");
    await dialog.getByRole("button", { name: "Przypisz cel" }).click();
    await expect(dialog).toBeHidden();
    await expect(manager.getByText("Cel zespołowy przypisany. Liczba osób: 2.")).toBeVisible();

    // The database: two independent copies with one weight and one group, both changed by N+1.
    const copies = await teamGoalCopies(TITLE);
    const recipients = [team.employee.id, team.peer.id].toSorted(byId);
    expect(copies.map((copy) => [copy.employeeId, copy.weight, copy.changedByManager])).toEqual(
      recipients.map((id) => [id, TEAM_WEIGHT, true]),
    );
    const cascadeGroupId = copies[0].cascadeGroupId;
    expect(new Set(copies.map((copy) => copy.cascadeGroupId))).toEqual(new Set([cascadeGroupId]));
    expect(await teamGoalMailRecipients(cascadeGroupId)).toEqual(recipients);
    // The approved plan went back to the employee in the same save; the third person got nothing.
    expect(await documentStatus(doc.documentId)).toBe("ZMIENIONY_PRZEZ_N1");
    expect(copies.some((copy) => copy.employeeId === third.id)).toBe(false);

    // The employee: the badges, the notice, the blocked send; a lower weight, then the re-send.
    const employee = await signIn(browser, team.employee);
    await employee.goto("/goal-centre");
    const teamCard = card(employee, TITLE);
    await expect(teamCard.getByText("Cel zespołowy", { exact: true })).toBeVisible();
    await expect(teamCard.getByText("Zmieniony przez N+1", { exact: true })).toBeVisible();
    await expect(part2(employee)).toContainText("Cel zespołowy od przełożonego podniósł sumę wag do 130%. Zmniejsz wagi o 30 pkt proc.");
    await expect(statusPanel(employee).getByRole("button", { name: "Wyślij do walidacji" })).toHaveAttribute("aria-disabled", "true");

    await card(employee, doc.performanceGoalTitle).getByRole("button", { name: `Edytuj cel: ${doc.performanceGoalTitle}` }).click();
    const edit = employee.getByRole("dialog", { name: doc.performanceGoalTitle });
    await edit.locator("#performance-goal-weight").fill("70");
    await edit.getByRole("button", { name: "Zapisz i zamknij" }).click();
    await expect(edit).toBeHidden();
    await expect(part2(employee).getByText(/podniósł sumę wag/)).toHaveCount(0);
    await expect(statusPanel(employee).getByText("Wszystkie warunki wysłania są spełnione.")).toBeVisible();
    await statusPanel(employee).getByRole("button", { name: "Wyślij do walidacji" }).click();
    await expect(statusPanel(employee).getByText("Dokument wysłany do walidacji.")).toBeVisible();
    expect(await documentStatus(doc.documentId)).toBe("DO_WALIDACJI");

    // The colleague had no document: the save created it, with the goal (30%: no notice).
    const peer = await signIn(browser, team.peer);
    await peer.goto("/goal-centre");
    await expect(card(peer, TITLE).getByText("Cel zespołowy", { exact: true })).toBeVisible();
    await expect(part2(peer).getByText(/podniósł sumę wag/)).toHaveCount(0);
    expect(await ownDocumentId(team.peer)).toBeGreaterThan(0);
  });
});
