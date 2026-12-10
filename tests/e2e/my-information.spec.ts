import { expect as baseExpect, test, type Browser, type Page } from "@playwright/test";
import {
  closeTestData,
  findTeams,
  openCycleYear,
  prepareCompleteDocument,
  resetDocuments,
  withClient,
  type Person,
  type Team,
} from "./support/workflow-data";

// v2-20 end to end: "Moje informacje" shows the CV and Oceny tiles (no Thrive, D13); the Oceny tile
// opens the person's own ratings - value with its label, comment, who saved it - and never a
// colleague's; "Brak oceny" is said in words; the CV tile opens its screen. Ratings are written
// straight to the database (the rating window itself is covered by rating.spec.ts).
// React <Activity> keeps the previous route in the DOM (hidden): role queries skip hidden elements.

const expect = baseExpect.configure({ timeout: 20_000 });
const TEST_TIMEOUT_MS = 180_000;

/** Teams 0-13 and 20-23 belong to the other specs (see development-goal-n1.spec.ts). */
const TEAM_INDEX = 24;
const EMPLOYEE_COMMENT = "E2E v2-20: gotowa na większy zakres odpowiedzialności.";

async function signIn(browser: Browser, person: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(person.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  await dismissStartAnnouncement(page);
  return page;
}

/**
 * HOME-01: while the seeded start announcement is unseen, its modal makes the dashboard inert, so the
 * tab strip cannot be clicked. Same handling as auth-i18n.spec.ts: Escape, then wait for the Server
 * Action that records it as seen.
 */
async function dismissStartAnnouncement(page: Page): Promise<void> {
  const dialog = page.locator("dialog").filter({ hasText: /^(Komunikat|Announcement)/ });
  if ((await dialog.count()) === 0) return;
  await expect(dialog).toBeVisible();
  const recorded = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && "next-action" in response.request().headers() && response.ok(),
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await recorded;
}

/** A rating saved by N+1, written directly (synthetic people only: prepareCompleteDocument checked them). */
async function insertRating(documentId: number, ratedBy: Person, values: Record<string, unknown>): Promise<void> {
  await withClient((client) =>
    client.query(
      `INSERT INTO rating (document_id, performance_rating, performance_comment, potential_rating, potential_comment, no_rating, rated_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        documentId,
        values.performanceRating ?? null,
        values.performanceComment ?? null,
        values.potentialRating ?? null,
        values.potentialComment ?? null,
        values.noRating ?? false,
        ratedBy.id,
      ],
    ),
  );
}

test.describe("[v2-20] My information: tiles and own ratings", () => {
  test.describe.configure({ mode: "serial", timeout: TEST_TIMEOUT_MS });
  let team: Team;
  let year: number;

  test.beforeAll(async () => {
    // Read once: the index must name the same team for the whole run.
    team = (await findTeams(TEAM_INDEX + 1))[TEAM_INDEX];
    year = await openCycleYear();
    const own = await prepareCompleteDocument(team, "ZATWIERDZONY", "v2-20");
    await insertRating(own.documentId, team.manager, { performanceRating: 4, potentialRating: 5, potentialComment: EMPLOYEE_COMMENT });
    const peer = await prepareCompleteDocument({ ...team, employee: team.peer }, "ZATWIERDZONY", "v2-20 peer");
    await insertRating(peer.documentId, team.manager, { noRating: true });
  });

  test.afterAll(async () => {
    // The ratings go with the documents (ON DELETE CASCADE).
    await resetDocuments([team.employee, team.peer]);
    await closeTestData();
  });

  test("the tiles lead to the person's own ratings and to the CV screen", async ({ browser }) => {
    const page = await signIn(browser, team.employee);
    await page.getByRole("navigation", { name: "Menu główne" }).getByRole("link", { name: "Moje informacje", exact: true }).click();
    await expect(page).toHaveURL(/\/my-information$/);
    await expect(page.getByRole("link", { name: "CV", exact: true })).toBeVisible();
    await expect(page.getByText("Thrive")).toHaveCount(0);

    await page.getByRole("link", { name: "Oceny", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Moje oceny" })).toBeVisible();
    await expect(page).toHaveTitle(/Moje oceny/);
    const ownYear = page.getByRole("region", { name: `Cykl ${year}`, exact: true });
    await expect(ownYear).toContainText("4 – Przekracza oczekiwania");
    await expect(ownYear).toContainText("5 – Wybitny potencjał");
    await expect(ownYear).toContainText(EMPLOYEE_COMMENT);
    await expect(ownYear).toContainText(`Zapisano: ${team.manager.name}`);
    await expect(ownYear).not.toContainText("Brak oceny");
    await expect(ownYear.getByRole("link", { name: `Zobacz dokument ${year}` })).toBeVisible();

    // Back to the tiles, then the CV screen (its editor is covered by cv.spec.ts).
    await page.getByRole("main").getByRole("link", { name: "Moje informacje", exact: true }).click();
    await page.getByRole("link", { name: "CV", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "CV" })).toBeVisible();
    await page.context().close();
  });

  test("a colleague sees only their own rating, 'Brak oceny' in words", async ({ browser }) => {
    const page = await signIn(browser, team.peer);
    await page.goto("/my-information/ratings");
    const peerYear = page.getByRole("region", { name: `Cykl ${year}`, exact: true });
    await expect(peerYear).toContainText("Brak oceny");
    await expect(peerYear).toContainText(`Zapisano: ${team.manager.name}`);
    await expect(page.getByRole("main")).not.toContainText(EMPLOYEE_COMMENT);
    await page.context().close();
  });
});
