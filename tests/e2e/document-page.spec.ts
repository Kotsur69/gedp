import { expect as baseExpect, test, type Browser, type Locator, type Page } from "@playwright/test";
import {
  closeTestData,
  findTeams,
  prepareCompleteDocument,
  resetDocuments,
  type Person,
  type PreparedDocument,
  type Team,
} from "./support/workflow-data";

// v2-18 end to end: the document page (M4 minus roles, D16). The owner opens it from the home
// tile, N+1 from the team list ("Zobacz dokument"), N+2 by URL; a colleague gets the branded 404.
// Under print media the app header is gone, the brand header is shown and the closed sections'
// content is on the page, without anyone opening them.
// React <Activity> keeps the previous route in the DOM (hidden): role queries skip hidden elements.

const expect = baseExpect.configure({ timeout: 20_000 });
const TEST_TIMEOUT_MS = 180_000;

/** Teams 0-13, 20 and 21 belong to the other specs (see development-goal-n1.spec.ts). */
const TEAM_INDEX = 22;

async function signIn(browser: Browser, person: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(person.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  return page;
}

/** One accordion section of the document page, by its heading. */
const section = (page: Page, name: string): Locator => page.getByRole("group", { name, exact: true });

/** The page as every viewer should see it: heading, owner section open, goal behind its section. */
async function expectDocument(page: Page, team: Team, doc: PreparedDocument): Promise<void> {
  await expect(page.getByRole("heading", { level: 1, name: "Dokument GEDP" })).toBeVisible();
  const owner = section(page, `${team.employee.name} (${team.employee.amei})`);
  await expect(owner).toContainText("Przełożony (N+1)");
  await expect(owner).toContainText(team.manager.name);
  await expect(owner).toContainText("Zatwierdzony");

  const performance = section(page, "Cele wydajnościowe");
  await expect(performance.getByText(doc.performanceGoalTitle)).toBeHidden();
  await performance.locator("summary").click();
  await expect(performance.getByRole("heading", { level: 3, name: doc.performanceGoalTitle })).toBeVisible();
  await expect(performance).toContainText("Dokument kontrolny");

  const ratings = section(page, "Oceny i informacja zwrotna");
  await ratings.locator("summary").click();
  // v2-19: nobody has rated this document yet.
  await expect(ratings.getByText("Jeszcze nie oceniono", { exact: true }).last()).toBeVisible();
}

test.describe("[v2-18] document page with Print / Save as PDF", () => {
  test.describe.configure({ mode: "serial", timeout: TEST_TIMEOUT_MS });
  let team: Team;
  let doc: PreparedDocument;

  test.beforeAll(async () => {
    // Read once: the index must name the same team for the whole run.
    team = (await findTeams(TEAM_INDEX + 1))[TEAM_INDEX];
    doc = await prepareCompleteDocument(team, "ZATWIERDZONY", "v2-18");
  });

  test.afterAll(async () => {
    await resetDocuments([team.employee]);
    await closeTestData();
  });

  test("the owner opens it from the home tile; under print media only the sheet is left", async ({ browser }) => {
    const page = await signIn(browser, team.employee);
    // The start announcement (HOME-14) is a modal on the first visit; acknowledge it if it covers the tile.
    const announcement = page.getByRole("dialog", { name: "Komunikat" });
    await page.addLocatorHandler(announcement, async () => {
      await announcement.getByRole("button", { name: "Rozumiem" }).click();
    });
    await page.locator('a[href="/document"]:visible').click({ timeout: 30_000 });
    await expect(page).toHaveURL(/\/document$/);
    await expectDocument(page, team, doc);

    // Print sanity: no tabs, no print button, the brand header, the closed sections' content shown.
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Dokument GEDP" })).toBeVisible();
    const developmentGoal = section(page, "Plan rozwoju").getByRole("article").first();
    await expect(developmentGoal).toBeHidden();
    await expect(page.getByRole("navigation", { name: "Menu główne" })).toBeVisible();

    await page.emulateMedia({ media: "print" });
    await expect(page.getByRole("navigation", { name: "Menu główne" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Drukuj / Zapisz jako PDF" })).toBeHidden();
    await expect(page.locator(".document-print-brand svg")).toBeVisible();
    await expect(developmentGoal).toBeVisible();
    await expect(section(page, "Cele wydajnościowe").getByText(doc.performanceGoalTitle)).toBeVisible();

    await page.emulateMedia({ media: "screen" });
    await expect(page.getByRole("button", { name: "Drukuj / Zapisz jako PDF" })).toBeVisible();
    await expect(page.locator(".document-print-brand")).toBeHidden();

    // The print rules are scoped to the document page: printing another screen keeps its shell.
    await page.goto("/goal-centre");
    await page.emulateMedia({ media: "print" });
    await expect(page.getByRole("navigation", { name: "Menu główne" })).toBeVisible();
    await page.context().close();
  });

  test("N+1 opens it from the team list, N+2 by URL; a colleague gets 404", async ({ browser }) => {
    const manager = await signIn(browser, team.manager);
    await manager.goto("/goal-centre/team");
    await manager.getByRole("link", { name: `Zobacz dokument: ${team.employee.name}` }).click();
    await expect(manager).toHaveURL(new RegExp(`/document/${doc.documentId}$`));
    await expectDocument(manager, team, doc);
    await manager.context().close();

    const seniorManager = await signIn(browser, team.managerOfManager);
    await seniorManager.goto(`/document/${doc.documentId}`);
    await expectDocument(seniorManager, team, doc);
    await seniorManager.context().close();

    const colleague = await signIn(browser, team.peer);
    await colleague.goto(`/document/${doc.documentId}`);
    // The branded, localized 404 (src/app/[locale]/not-found.tsx), never the document.
    await expect(colleague.getByRole("heading", { level: 1, name: "Nie znaleziono strony" })).toBeVisible();
    await expect(colleague.getByText(doc.performanceGoalTitle)).toHaveCount(0);
    await colleague.context().close();
  });
});
