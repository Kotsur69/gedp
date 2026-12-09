import { expect as baseExpect, test, type Browser, type Page } from "@playwright/test";
import {
  closeTestData,
  documentAudits,
  findTeams,
  prepareCompleteDocument,
  resetDocuments,
  withClient,
  type Person,
  type Team,
} from "./support/workflow-data";

// v2-19 end to end (D10-D12): N+1 rates an approved document from the team review page - the comment
// rule stops the first save - the badge shows on the team list, the employee sees the rating on the
// document page at once, N+2 reads it without the button; one audit row and one N8 mail are queued.
// Dev login on the synthetic seed; the document is prepared by support/workflow-data.ts.
// React <Activity> keeps the previous route in the DOM (hidden): role queries skip hidden elements.

const expect = baseExpect.configure({ timeout: 20_000 });
const TEST_TIMEOUT_MS = 180_000;

/** Teams 0-13 and 20-22 belong to the other specs (see development-goal-n1.spec.ts). */
const TEAM_INDEX = 23;
const RATINGS = "Oceny i informacja zwrotna";
const POTENTIAL_COMMENT = "E2E v2-19: gotowa na rolę lidera zespołu.";

async function signIn(browser: Browser, person: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(person.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  return page;
}

/** v2-19 N8 mails queued for the employee. */
async function ratingMails(employee: Person): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notification_outbox WHERE kind = 'n8.rating' AND recipient_employee_id = $1`,
      [employee.id],
    );
    return result.rows[0].n;
  });
}

test.describe("[v2-19] N+1 rates performance and potential", () => {
  test.describe.configure({ mode: "serial", timeout: TEST_TIMEOUT_MS });
  let team: Team;

  test.beforeAll(async () => {
    // Read once: the index must name the same team for the whole run.
    team = (await findTeams(TEAM_INDEX + 1))[TEAM_INDEX];
  });

  test.afterAll(async () => {
    await resetDocuments([team.employee]);
    await closeTestData();
  });

  test("N+1 saves the rating; the employee sees it at once; N+2 reads it; audit + one N8 mail", async ({ browser }) => {
    const { documentId } = await prepareCompleteDocument(team, "ZATWIERDZONY", "v2-19");
    const mailsBefore = await ratingMails(team.employee);

    const manager = await signIn(browser, team.manager);
    await manager.goto(`/goal-centre/team/${documentId}`);
    const panel = manager.getByRole("region", { name: RATINGS, exact: true });
    await expect(panel).toContainText("Jeszcze nie oceniono");
    await panel.getByRole("button", { name: `Oceń: ${team.employee.name}` }).click();

    const dialog = manager.getByRole("dialog", { name: "Ocena za wyniki i potencjał" });
    await dialog.getByRole("button", { name: "Skala ocen" }).click();
    await expect(dialog.getByText("Wybitny potencjał").first()).toBeVisible();
    await dialog.getByRole("combobox", { name: "Ocena za wyniki" }).selectOption({ label: "4 – Przekracza oczekiwania" });
    await dialog.getByRole("combobox", { name: "Ocena za potencjał" }).selectOption({ label: "5 – Wybitny potencjał" });

    // A potential rating needs a comment: the first save is refused next to the field.
    await dialog.getByRole("button", { name: "Zapisz" }).click();
    await expect(dialog.getByText("Ta ocena wymaga komentarza.")).toBeVisible();
    await dialog.getByRole("textbox", { name: "Komentarz do oceny za potencjał" }).fill(POTENTIAL_COMMENT);
    await dialog.getByRole("button", { name: "Zapisz" }).click();
    await expect(dialog).toBeHidden();
    await expect(panel).toContainText("4 – Przekracza oczekiwania");
    await expect(panel).toContainText(POTENTIAL_COMMENT);

    const audits = (await documentAudits(documentId, "CREATE")).filter((audit) => audit.entity === "rating");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: team.manager.id, after: { performanceRating: 4, potentialRating: 5 } });
    expect(await ratingMails(team.employee)).toBe(mailsBefore + 1);

    // The team list row carries the badge.
    await manager.goto("/goal-centre/team");
    await expect(manager.getByText("W4 / P5", { exact: true })).toBeVisible();
    await manager.context().close();

    // The employee sees it straight away on their document page.
    const employee = await signIn(browser, team.employee);
    await employee.goto(`/document/${documentId}`);
    const section = employee.getByRole("group", { name: RATINGS, exact: true });
    await section.locator("summary").click();
    await expect(section).toContainText("5 – Wybitny potencjał");
    await expect(section).toContainText(POTENTIAL_COMMENT);
    await employee.context().close();

    // N+2 reads the rating on the review page, without the rating window.
    const seniorManager = await signIn(browser, team.managerOfManager);
    await seniorManager.goto(`/goal-centre/team/${documentId}`);
    const seniorPanel = seniorManager.getByRole("region", { name: RATINGS, exact: true });
    await expect(seniorPanel).toContainText("4 – Przekracza oczekiwania");
    await expect(seniorPanel.getByRole("button", { name: /^(Oceń|Zmień ocenę):/ })).toHaveCount(0);
    await seniorManager.context().close();
  });
});
