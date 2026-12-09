import { expect as baseExpect, test, type Browser, type Locator, type Page } from "@playwright/test";
import {
  closeTestData,
  documentStatus,
  findTeams,
  prepareCompleteDocument,
  type Person,
  type Team,
} from "./support/workflow-data";

// Workflow v2 end to end (card v2-13; plan v2 section 2, D2, D5, O2): N+1 changes the employee's
// performance goals as a batch, sends them back with "Wyślij zmiany do pracownika", the employee sees
// the diff against the version they sent and re-sends, N+1 approves. Two roads: changes during the
// first validation, and changes to an approved document mid-year. Dev login on the synthetic seed;
// documents are written by support/workflow-data.ts, so both scenarios repeat. Kept out of
// workflow.spec.ts, which is past the file-size limit already.
// React <Activity> keeps the previous route in the DOM (hidden): role queries skip hidden elements.

// Upper bounds, not delays.
const expect = baseExpect.configure({ timeout: 20_000 });
const TEST_TIMEOUT_MS = 240_000;

/** Teams 0-7: workflow.spec.ts, 8: draft-warning.spec.ts, 9: goal-centre.spec.ts. */
const SCENARIO_TEAM = { initial: 10, midYear: 11 } as const;
const PHONE = { width: 390, height: 844 } as const;
/** src/theme/config.ts THEME_COOKIE (kept literal: specs load as CJS and do not import app modules). */
const THEME_COOKIE = "GEDP_THEME";

const STATUS = {
  inValidation: "Do walidacji",
  changedByManager: "Zmieniony przez N+1",
  approved: "Zatwierdzony",
} as const;

async function teamFor(scenario: keyof typeof SCENARIO_TEAM): Promise<Team> {
  return (await findTeams(SCENARIO_TEAM.midYear + 1))[SCENARIO_TEAM[scenario]];
}

async function signIn(browser: Browser, person: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(person.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  return page;
}

const statusPanel = (page: Page): Locator => page.getByRole("region", { name: "Status dokumentu" });
const part2 = (page: Page): Locator => page.getByRole("region", { name: "Cele wydajnościowe" });

async function expectStatus(page: Page, status: string): Promise<void> {
  await expect(statusPanel(page).getByText(status, { exact: true })).toBeVisible();
}

async function openTeamDocument(page: Page, documentId: number, owner: Person): Promise<void> {
  await page.goto(`/goal-centre/team/${documentId}`);
  await expect(page.getByRole("heading", { level: 1, name: `Dokument: ${owner.name}` })).toBeVisible();
}

/** N+1 changes one goal's weight in the drawer (validator mode opens straight into the form). */
async function changeWeight(page: Page, title: string, weight: number): Promise<void> {
  await part2(page).getByRole("button", { name: `Zmień cel: ${title}` }).click();
  const dialog = page.getByRole("dialog", { name: title });
  await dialog.locator("#performance-goal-weight").fill(String(weight));
  await dialog.getByRole("button", { name: "Zapisz i zamknij" }).click();
  await expect(dialog).toBeHidden();
  await expect(part2(page).getByRole("listitem").filter({ hasText: title })).toContainText(`${weight}%`);
}

/** N+1 adds a complete goal; it goes straight into the plan (AUTO), as a pending change. */
async function addGoal(page: Page, title: string, weight: number): Promise<void> {
  await part2(page).getByRole("button", { name: "Dodaj cel wydajnościowy" }).click();
  const dialog = page.getByRole("dialog", { name: "Nowy cel wydajnościowy" });
  await dialog.locator("#performance-goal-title").fill(title);
  await dialog.locator("#performance-goal-description").fill("Cel dodany przez przełożonego (dane syntetyczne).");
  await dialog.locator("#performance-goal-target").fill("Raport co miesiąc");
  await dialog.locator("#performance-goal-measures").fill("Raport miesięczny");
  await dialog.locator("#performance-goal-weight").fill(String(weight));
  // Each calendar opens on a day inside the cycle year; the same day for both is a valid range.
  for (const field of ["startDate", "dueDate"] as const) {
    const picker = dialog.locator(`#performance-goal-${field}`);
    await picker.click();
    await expect(dialog.locator("[role=grid] button:focus")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(picker).not.toContainText("Wybierz datę");
  }
  await dialog.getByRole("button", { name: "Zapisz i zamknij" }).click();
  await expect(dialog).toBeHidden();
  await expect(part2(page).getByRole("listitem").filter({ hasText: title })).toContainText("Dodany do planu");
}

/** N+1's unsent batch: "Zatwierdź" (in validation) is shown disabled, with its reason as the description. */
async function expectApproveBlocked(page: Page): Promise<void> {
  const approveButton = statusPanel(page).getByRole("button", { name: "Zatwierdź" });
  await expect(approveButton).toHaveAttribute("aria-disabled", "true");
  await expect(approveButton).toHaveAccessibleDescription(/^Zatwierdzenie jest niedostępne/);
}

async function sendChangesToEmployee(page: Page, summary: string, comment?: string): Promise<void> {
  const panel = statusPanel(page);
  await panel.getByRole("button", { name: "Wyślij zmiany do pracownika" }).click();
  await expect(panel.getByText(`Wysłać pracownikowi zmiany: ${summary}?`, { exact: false })).toBeVisible();
  if (comment) await panel.getByLabel("Komentarz dla pracownika (opcjonalnie)").fill(comment);
  await panel.getByRole("button", { name: "Wyślij zmiany", exact: true }).click();
  await expect(panel.getByText("Zmiany wysłane do pracownika.")).toBeVisible();
  await expectStatus(page, STATUS.changedByManager);
}

async function resend(page: Page): Promise<void> {
  await page.goto("/goal-centre");
  const panel = statusPanel(page);
  await expect(panel.getByText("Wszystkie warunki wysłania są spełnione.")).toBeVisible();
  await panel.getByRole("button", { name: "Wyślij do walidacji" }).click();
  await expect(panel.getByText("Dokument wysłany do walidacji.")).toBeVisible();
  await expectStatus(page, STATUS.inValidation);
}

async function approve(page: Page): Promise<void> {
  await statusPanel(page).getByRole("button", { name: "Zatwierdź" }).click();
  await expect(statusPanel(page).getByText("Dokument zatwierdzony.")).toBeVisible();
  await expectStatus(page, STATUS.approved);
}

const ownerCard = (page: Page, title: string): Locator => page.getByRole("article").filter({ hasText: title });

/** The employee's card shows the badge and, unfolded, the weight's old and new value. */
async function expectWeightChange(page: Page, title: string, before: number, after: number): Promise<void> {
  const card = ownerCard(page, title);
  await expect(card.getByText("Zmieniony", { exact: true })).toBeVisible();
  await card.getByText("Pokaż zmiany (1)").click();
  await expect(card.locator("details")).toContainText(new RegExp(`Waga\\s*Było:\\s*${before}%\\s*Jest:\\s*${after}%`));
}

/** No horizontal scrolling at phone width (WCAG 1.4.10 reflow). */
async function expectNoHorizontalScroll(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);
}

test.describe("[v2-13] N+1 changes go back to the employee as one batch", () => {
  test.describe.configure({ timeout: TEST_TIMEOUT_MS });
  test.afterAll(closeTestData);

  test("initial: N0 sends, N+1 changes a weight and adds a goal, sends them back; N0 accepts and re-sends; N+1 approves", async ({
    browser,
  }) => {
    const team = await teamFor("initial");
    const doc = await prepareCompleteDocument(team, "SZKIC", "v2-13a");
    const added = "E2E v2-13a: cel od przełożonego";

    const employee = await signIn(browser, team.employee);
    await resend(employee);

    const manager = await signIn(browser, team.manager);
    await openTeamDocument(manager, doc.documentId, team.employee);
    // First send: nothing handed back yet, so no diff; "Zatwierdź" is live.
    await expect(part2(manager).getByText("Zmiany pracownika")).toHaveCount(0);
    await expect(statusPanel(manager).getByRole("button", { name: "Zatwierdź" })).not.toHaveAttribute("aria-disabled");

    await changeWeight(manager, doc.performanceGoalTitle, 60);
    // O2: any total is fine for N+1; the hint says the employee must reach 100%.
    await expect(part2(manager)).toContainText("Suma wag w planie: 60%. Pracownik musi doprowadzić ją do 100%");
    await addGoal(manager, added, 40);
    await expect(part2(manager).getByText("Suma wag w planie:")).toHaveCount(0);

    // N+1's own view of the batch: banner, badges, "old -> new", and no approval until it is sent.
    await expect(part2(manager)).toContainText("Twoje zmiany – jeszcze niewysłane");
    await expect(part2(manager)).toContainText("1 nowy cel, 1 zmieniony");
    const addedRow = part2(manager).getByRole("listitem").filter({ hasText: added });
    await expect(addedRow.getByText("Nowy", { exact: true })).toBeVisible();
    const changedRow = part2(manager).getByRole("listitem").filter({ hasText: doc.performanceGoalTitle });
    await changedRow.getByText("Pokaż zmiany (1)").click();
    await expect(changedRow.locator("details")).toContainText(/Waga\s*Było:\s*100%\s*Jest:\s*60%/);
    await expectApproveBlocked(manager);

    // D5: meanwhile the employee still sees the version they sent.
    await employee.goto("/goal-centre");
    await expectStatus(employee, STATUS.inValidation);
    await expect(ownerCard(employee, doc.performanceGoalTitle)).toContainText("100%");
    await expect(employee.getByText(added)).toHaveCount(0);
    await expect(employee.getByText("Zmiany przełożonego")).toHaveCount(0);

    await sendChangesToEmployee(manager, "1 nowy cel, 1 zmieniony", "Cel podzielony na dwa.");
    expect(await documentStatus(doc.documentId)).toBe("ZMIENIONY_PRZEZ_N1");

    // The employee: banner with N+1's comment, the diff against the version they sent.
    await employee.goto("/goal-centre");
    await expectStatus(employee, STATUS.changedByManager);
    await expect(statusPanel(employee)).toContainText("Przełożony zmienił Twoje cele.");
    await expect(statusPanel(employee)).toContainText("Komentarz przełożonego: Cel podzielony na dwa.");
    await expect(part2(employee)).toContainText("Zmiany przełożonego");
    await expect(part2(employee)).toContainText("1 nowy cel, 1 zmieniony");
    await expect(ownerCard(employee, added).getByText("Nowy", { exact: true })).toBeVisible();
    await expectWeightChange(employee, doc.performanceGoalTitle, 100, 60);

    // Accepted as is: the weights add up to 100%, so the employee re-sends straight away.
    await resend(employee);

    await openTeamDocument(manager, doc.documentId, team.employee);
    await expect(part2(manager)).toContainText("Pracownik wysłał cele ponownie bez zmian");
    await approve(manager);
    expect(await documentStatus(doc.documentId)).toBe("ZATWIERDZONY");
  });

  test("mid-year: N+1 adds a goal and lowers three weights on an approved document; N0 sees the approved version until sent, then the diff", async ({
    browser,
  }, testInfo) => {
    const team = await teamFor("midYear");
    const doc = await prepareCompleteDocument(team, "ZATWIERDZONY", "v2-13b", [40, 30, 30]);
    const [first, second, third] = doc.performanceGoalTitles;
    const added = "E2E v2-13b: nowy cel w trakcie roku";

    const manager = await signIn(browser, team.manager);
    await openTeamDocument(manager, doc.documentId, team.employee);
    await expectStatus(manager, STATUS.approved);
    await changeWeight(manager, first, 30);
    await changeWeight(manager, second, 25);
    await changeWeight(manager, third, 25);
    await addGoal(manager, added, 20);
    await expect(statusPanel(manager)).toContainText("Zatwierdzone cele mają niewysłane zmiany.");
    await expect(part2(manager)).toContainText("1 nowy cel, 3 zmienione");
    // Kept in the test's output folder for a visual check of the badges (light, desktop).
    await part2(manager).screenshot({ path: testInfo.outputPath("n1-pending-light.png") });

    // D5: the approved version, no marker, no count, no hint of the draft.
    const employee = await signIn(browser, team.employee);
    await employee.goto("/goal-centre");
    await expectStatus(employee, STATUS.approved);
    for (const [title, weight] of [[first, 40], [second, 30], [third, 30]] as const) {
      await expect(ownerCard(employee, title)).toContainText(`${weight}%`);
    }
    await expect(employee.getByText(added)).toHaveCount(0);
    await expect(part2(employee).getByText("Zmienione przez N+1: 0")).toBeVisible();
    await expect(employee.getByText("Zmiany przełożonego")).toHaveCount(0);

    await sendChangesToEmployee(manager, "1 nowy cel, 3 zmienione");

    await employee.goto("/goal-centre");
    await expectStatus(employee, STATUS.changedByManager);
    await expect(part2(employee)).toContainText("1 nowy cel, 3 zmienione");
    await expect(part2(employee).getByText("Zmieniony", { exact: true })).toHaveCount(3);
    await expect(ownerCard(employee, added).getByText("Nowy", { exact: true })).toBeVisible();
    await expectWeightChange(employee, first, 40, 30);

    // Phone width, dark theme (the header switch stores it in a cookie, src/theme/config.ts): the
    // badges and the unfolded change list still fit and read.
    await employee.setViewportSize(PHONE);
    await employee.context().addCookies([{ name: THEME_COOKIE, value: "dark", url: new URL(employee.url()).origin }]);
    await employee.reload();
    await expect(employee.locator("html")).toHaveAttribute("data-theme", "dark");
    await expectWeightChange(employee, first, 40, 30);
    await expectNoHorizontalScroll(employee);
    await part2(employee).screenshot({ path: testInfo.outputPath("owner-diff-phone-dark.png") });

    await resend(employee);
    await openTeamDocument(manager, doc.documentId, team.employee);
    await approve(manager);
    expect(await documentStatus(doc.documentId)).toBe("ZATWIERDZONY");
  });
});
