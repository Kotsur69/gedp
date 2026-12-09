import { expect as baseExpect, test, type Browser, type Page } from "@playwright/test";
import {
  closeTestData,
  documentAudits,
  documentStatus,
  findHrAdmin,
  findTeams,
  prepareCompleteDocument,
  resetDocuments,
  withClient,
  type Person,
  type Team,
} from "./support/workflow-data";

// v2-17 end to end: on an APPROVED document HR makes one correction per part from the HR panel -
// removes the Leadership acknowledgement (Part 1), adds a performance goal (Part 2) and cancels the
// development goal (Part 3) - each with a required reason. The status stays, every save is audited
// with the reason, the new performance goal gets an HR_CORRECTION revision, and each save queues one
// N7 mail for the employee and one for their N+1. Dev login on the synthetic seed; the document is
// prepared by support/workflow-data.ts, so the test repeats.
// React <Activity> keeps the previous route in the DOM (hidden): role queries skip hidden elements.

const expect = baseExpect.configure({ timeout: 20_000 });
const TEST_TIMEOUT_MS = 180_000;

/** Teams 0-13 and 20 belong to the other specs (see development-goal-n1.spec.ts). */
const TEAM_INDEX = 21;
const REASON = "E2E v2-17: korekta uzgodniona z pracownikiem i przełożonym.";
const NEW_GOAL = "E2E v2-17: cel dodany przez HR";
const DEVELOPMENT_ACTION = "Szkolenie z metody SMED";

async function signIn(browser: Browser, person: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(person.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  return page;
}

/** N7 rows queued for the employee and their N+1. */
async function n7Mails(team: Team): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notification_outbox
        WHERE kind = 'n7.hrCorrection' AND recipient_employee_id = ANY($1::int[])`,
      [[team.employee.id, team.manager.id]],
    );
    return result.rows[0].n;
  });
}

async function hrRevisions(documentId: number): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM document_revision WHERE document_id = $1 AND kind = 'HR_CORRECTION'`,
      [documentId],
    );
    return result.rows[0].n;
  });
}

test.describe("[v2-17] HR corrects every part of an approved document", () => {
  test.describe.configure({ mode: "serial", timeout: TEST_TIMEOUT_MS });
  let team: Team;

  test.beforeAll(async () => {
    team = (await findTeams(TEAM_INDEX + 1))[TEAM_INDEX];
  });

  test.afterAll(async () => {
    await resetDocuments([team.employee]);
    await closeTestData();
  });

  test("one correction per part, each with a reason, an audit row and one mail to the employee and N+1", async ({ browser }) => {
    const { documentId } = await prepareCompleteDocument(team, "ZATWIERDZONY", "v2-17");
    const hrAdmin = await findHrAdmin();
    const mailsBefore = await n7Mails(team);

    const hr = await signIn(browser, hrAdmin);
    await hr.goto(`/admin/documents/${documentId}`);
    await expect(hr.getByRole("heading", { level: 1, name: `Dokument: ${team.employee.name}` })).toBeVisible();

    // Part 1: remove the Leadership acknowledgement. Without a reason the window refuses.
    const part1 = hr.getByRole("region", { name: "Wspólne cele i oczekiwania całej Grupy" });
    await part1.getByRole("button", { name: "Cofnij potwierdzenie: Cel przywództwa" }).click();
    const ackDialog = hr.getByRole("dialog", { name: "Cofnięcie potwierdzenia celu" });
    await ackDialog.getByRole("button", { name: "Cofnij potwierdzenie" }).click();
    await expect(ackDialog.getByText("Podaj powód korekty")).toBeVisible();
    await ackDialog.getByLabel("Powód korekty").fill(REASON);
    await ackDialog.getByRole("button", { name: "Cofnij potwierdzenie" }).click();
    await expect(ackDialog).toBeHidden();
    const leadership = part1.getByRole("listitem").filter({ hasText: "Cel przywództwa" });
    await expect(leadership).toContainText("Nie potwierdzono");
    await expect(leadership.getByRole("button", { name: "Oznacz jako potwierdzony: Cel przywództwa" })).toBeVisible();

    // Part 2: a new goal in the plan; the 100% total is a warning, not a refusal.
    const part2 = hr.getByRole("region", { name: "Cele wydajnościowe", exact: true });
    await part2.getByRole("button", { name: "Dodaj cel wydajnościowy" }).click();
    const goalDialog = hr.getByRole("dialog", { name: "Nowy cel wydajnościowy" });
    await goalDialog.locator("#performance-goal-title").fill(NEW_GOAL);
    await goalDialog.locator("#performance-goal-description").fill("Cel dopisany przez HR po korekcie zakresu.");
    await goalDialog.locator("#performance-goal-target").fill("Raport co kwartał");
    await goalDialog.locator("#performance-goal-measures").fill("Kwartalny raport działu");
    await goalDialog.locator("#performance-goal-weight").fill("20");
    for (const field of ["startDate", "dueDate"] as const) {
      const picker = goalDialog.locator(`#performance-goal-${field}`);
      await picker.click();
      await expect(goalDialog.locator("[role=grid] button:focus")).toHaveCount(1);
      await hr.keyboard.press("Enter");
      await expect(picker).not.toContainText("Wybierz datę");
    }
    await goalDialog.getByLabel("Powód korekty").fill(REASON);
    await goalDialog.getByRole("button", { name: "Zapisz i zamknij" }).click();
    await expect(goalDialog).toBeHidden();
    await expect(part2.getByRole("listitem").filter({ hasText: NEW_GOAL })).toContainText("Dodany do planu");
    await expect(part2.getByText(/Suma wag celów w planie: 120%/)).toBeVisible();

    // Part 3: cancel the development goal from its window; the reason is asked in the confirmation.
    const part3 = hr.getByRole("region", { name: "Cele rozwojowe", exact: true });
    await part3.getByRole("button", { name: `Zmień cel: ${DEVELOPMENT_ACTION}` }).click();
    const devDialog = hr.locator("dialog[open]");
    await devDialog.getByRole("button", { name: "Anuluj cel" }).click();
    await devDialog.getByLabel("Powód korekty").fill(REASON);
    await devDialog.getByRole("button", { name: "Anuluj cel" }).click();
    await expect(hr.locator("dialog[open]")).toHaveCount(0);
    await expect(part3.getByRole("listitem").filter({ hasText: DEVELOPMENT_ACTION })).toContainText("Anulowany");

    // Server side: status unchanged, one audit row per part with the reason, the revision, the mails.
    expect(await documentStatus(documentId)).toBe("ZATWIERDZONY");
    for (const action of ["UNACKNOWLEDGE_BY_HR", "CREATE_BY_HR", "CANCEL_BY_HR"]) {
      const audits = await documentAudits(documentId, action);
      expect(audits, action).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorId: hrAdmin.id, after: { reason: REASON } });
    }
    expect(await hrRevisions(documentId)).toBe(1);
    expect(await n7Mails(team)).toBe(mailsBefore + 6);

    // The employee sees HR's new goal in their approved plan.
    const employee = await signIn(browser, team.employee);
    await employee.goto("/goal-centre");
    await expect(employee.getByRole("article").filter({ hasText: NEW_GOAL })).toContainText("Dodany do planu");
  });
});
