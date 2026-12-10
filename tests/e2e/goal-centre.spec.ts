import { expect as baseExpect, test, type Locator, type Page } from "@playwright/test";
import {
  closeTestData,
  findTeams,
  openCycleYear,
  prepareCompleteDocument,
  resetDocuments,
  type Team,
} from "./support/workflow-data";

// v2-08: performance and development goals are added, edited and cancelled on Goal Centre itself,
// in a right-side drawer, and the old section URLs redirect to the sections. Dev login on the
// synthetic seed; each test prepares its own returned document (sent once, editable again, so a
// goal can be cancelled), so the tests repeat.
// Team index 9: workflow.spec.ts owns teams 0-7 and draft-warning.spec.ts team 8, so no two specs
// share a document. Raise this index when they take more teams.

const expect = baseExpect.configure({ timeout: 20_000 });
const GOAL_CENTRE_TEAM = 9;
const TEST_TIMEOUT_MS = 120_000;

async function ownTeam(): Promise<Team> {
  return (await findTeams(GOAL_CENTRE_TEAM + 1))[GOAL_CENTRE_TEAM];
}

async function signIn(page: Page, team: Team): Promise<void> {
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(team.employee.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
}

function section(page: Page, name: "Cele wydajnościowe" | "Cele rozwojowe"): Locator {
  return page.getByRole("region", { name, exact: true });
}

/** The drawer sits on the right edge of the viewport and leaves the page visible beside it. */
async function expectRightDrawer(page: Page, dialog: Locator): Promise<void> {
  const viewportWidth = page.viewportSize()?.width ?? 0;
  // Polled: the panel slides in from the right when it opens.
  await expect.poll(async () => Math.round(await rightEdge(dialog))).toBe(viewportWidth);
  const box = await dialog.boundingBox();
  expect(box?.x ?? 0, "the page stays visible left of the drawer").toBeGreaterThan(0);
}

async function rightEdge(dialog: Locator): Promise<number> {
  const box = await dialog.boundingBox();
  return box ? box.x + box.width : 0;
}

/** Value of one counter ring ("Anulowane", "Łączna waga w planie", ...) of a section. */
function ring(part: Locator, label: string): Locator {
  return part.getByLabel("Postęp celów").locator("div").filter({ has: part.page().getByText(label, { exact: true }) });
}

test.describe("[v2-08] goals on Goal Centre", () => {
  test.describe.configure({ mode: "serial", timeout: TEST_TIMEOUT_MS });
  test.afterAll(async () => {
    await resetDocuments([(await ownTeam()).employee]);
    await closeTestData();
  });

  test("the old section URLs redirect to the sections of Goal Centre", async ({ page, request }) => {
    for (const [path, anchor] of [
      ["/goal-centre/performance", "performance-goals"],
      ["/goal-centre/development", "development-goals"],
    ] as const) {
      const response = await request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(308);
      expect(response.headers().location, path).toBe(`/goal-centre#${anchor}`);
    }

    const team = await ownTeam();
    await prepareCompleteDocument(team, "SZKIC", "gc-redirect");
    await signIn(page, team);
    await page.goto("/goal-centre/development");
    await expect(page).toHaveURL(/\/goal-centre#development-goals$/);
    await expect(page.getByRole("heading", { level: 2, name: "Cele rozwojowe", exact: true })).toBeInViewport();
  });

  test("Part 2: add, edit and cancel a performance goal without leaving the page", async ({ page }) => {
    const team = await ownTeam();
    const doc = await prepareCompleteDocument(team, "ZWROCONY", "gc-part2");
    await signIn(page, team);
    await page.goto("/goal-centre");
    const part2 = section(page, "Cele wydajnościowe");
    await expect(ring(part2, "Łączna waga w planie")).toContainText("100%");

    // Add: the drawer opens on the right; Escape on an untouched form closes it and focus returns.
    const add = part2.getByRole("button", { name: "Dodaj cel wydajnościowy" });
    await add.click();
    const drawer = page.getByRole("dialog", { name: "Nowy cel wydajnościowy" });
    await expectRightDrawer(page, drawer);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(add).toBeFocused();

    const title = "E2E GC: przegląd stanowisk pracy";
    await add.click();
    await drawer.locator("#performance-goal-title").fill(title);
    // The target type list is a fixed popup inside the drawer: it must open on screen, under its
    // trigger (a translated drawer once moved it ~1000 px right, so only "Tekst" could be kept).
    const targetType = drawer.getByRole("combobox", { name: /^Typ celu/ });
    await targetType.click();
    const percent = drawer.getByRole("option", { name: "Procent" });
    await expect(percent).toBeInViewport();
    await percent.click();
    await expect(targetType).toContainText("Procent");
    await drawer.getByRole("button", { name: "Zapisz i zamknij" }).click();
    await expect(drawer).toBeHidden();
    const card = part2.getByRole("article").filter({ hasText: title });
    await expect(card).toContainText("Szkic");

    // Edit: unsaved changes ask before closing; "Nie" keeps them, then they are saved.
    const description = "Jeden przegląd na kwartał, z listą poprawek.";
    await card.getByRole("button", { name: `Edytuj cel: ${title}` }).click();
    const editor = page.getByRole("dialog", { name: title });
    await editor.locator("#performance-goal-description").fill(description);
    await editor.getByRole("button", { name: "Zamknij", exact: true }).click();
    await expect(editor.getByRole("alert")).toContainText("Masz niezapisane zmiany");
    await editor.getByRole("button", { name: "Nie", exact: true }).click();
    await expect(editor.locator("#performance-goal-description")).toHaveValue(description);
    await editor.getByRole("button", { name: "Zapisz i zamknij" }).click();
    await expect(editor).toBeHidden();
    await card.getByRole("button", { name: `Otwórz cel: ${title}` }).click();
    await expect(editor).toContainText(description);
    await editor.getByRole("button", { name: "Zamknij", exact: true }).click();
    await expect(editor).toBeHidden();

    // Cancel (the document was sent once, so goals are cancelled, not deleted).
    const planned = part2.getByRole("article").filter({ hasText: doc.performanceGoalTitle });
    await expect(planned.getByRole("button", { name: `Usuń cel: ${doc.performanceGoalTitle}` })).toHaveCount(0);
    await planned.getByRole("button", { name: `Otwórz cel: ${doc.performanceGoalTitle}` }).click();
    const view = page.getByRole("dialog", { name: doc.performanceGoalTitle });
    await view.getByRole("button", { name: "Anuluj cel" }).click();
    await expect(view.getByRole("alert")).toContainText("Czy na pewno anulować ten cel?");
    await view.getByRole("button", { name: "Anuluj cel" }).click();
    await expect(view).toBeHidden();
    await expect(planned).toContainText("Anulowany");
    await expect(ring(part2, "Anulowane")).toContainText("1");
    await expect(page).toHaveURL(/\/goal-centre$/);
  });

  test("Part 3: add, edit and cancel a development goal without leaving the page", async ({ page }) => {
    const team = await ownTeam();
    await prepareCompleteDocument(team, "ZWROCONY", "gc-part3");
    const year = await openCycleYear();
    await signIn(page, team);
    await page.goto("/goal-centre");
    const part3 = section(page, "Cele rozwojowe");

    // Add a goal with a typed competency, so its name is unique on the page.
    const competency = "E2E GC: Komunikacja z klientem";
    await part3.getByRole("button", { name: "Dodaj cel rozwojowy" }).click();
    const drawer = page.getByRole("dialog", { name: "Nowy cel rozwojowy" });
    await expectRightDrawer(page, drawer);
    await drawer.locator("#development-goal-developmentAreaId").selectOption({ label: "Przyszła rola" });
    await drawer.getByRole("combobox", { name: /^Kompetencja/ }).selectOption({ label: "Inna – wpisz własną" });
    await drawer.getByRole("textbox", { name: /^Twoja kompetencja/ }).fill(competency);
    await drawer.locator("#development-goal-actionTitle").fill("Szkolenie z rozmów z klientem");
    await drawer.locator("#development-goal-actionDescription").fill("Dwa dni warsztatów.");
    await drawer.locator("#development-goal-startDate").fill(`${year}-03-01`);
    await drawer.locator("#development-goal-endDate").fill(`${year}-06-30`);
    await drawer.getByRole("button", { name: "Zapisz i zamknij" }).click();
    await expect(drawer).toBeHidden();
    const card = part3.getByRole("article").filter({ hasText: competency });
    await expect(card).toContainText("Dodany do planu");

    // Edit, saved from the drawer.
    const description = "Dwa dni warsztatów i jedna rozmowa z klientem pod okiem mentora.";
    await card.getByRole("button", { name: `Edytuj cel: ${competency}` }).click();
    const editor = page.getByRole("dialog", { name: competency });
    await editor.locator("#development-goal-actionDescription").fill(description);
    await editor.getByRole("button", { name: "Zapisz i zamknij" }).click();
    await expect(editor).toBeHidden();

    // Cancel: the view shows the edited text, then "Anuluj cel" asks and cancels.
    await card.getByRole("button", { name: `Otwórz cel: ${competency}` }).click();
    await expect(editor).toContainText(description);
    await editor.getByRole("button", { name: "Anuluj cel" }).click();
    await editor.getByRole("button", { name: "Anuluj cel" }).click();
    await expect(editor).toBeHidden();
    await expect(card).toContainText("Anulowany");
    await expect(ring(part3, "Anulowane")).toContainText("1");
    await expect(page).toHaveURL(/\/goal-centre$/);
  });
});
