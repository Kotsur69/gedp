import { expect as baseExpect, test } from "@playwright/test";
import {
  closeTestData,
  documentStatus,
  findTeams,
  prepareCompleteDocument,
  resetDocuments,
  type Team,
} from "./support/workflow-data";

// Sending a document with unfinished drafts: drafts never block "Wyślij do walidacji", but sending
// locks them, so the owner sees a warning and must confirm ("Wyślij mimo to"). Dev login on the
// synthetic seed; the document is written by support/workflow-data.ts, so the test repeats.
// Team index 8: workflow.spec.ts owns teams 0-7 (one per scenario), so the two never share a
// document. Raise this index when workflow.spec.ts takes more teams.

const expect = baseExpect.configure({ timeout: 20_000 });
const DRAFT_WARNING_TEAM = 8;
const TEST_TIMEOUT_MS = 120_000;

async function ownTeam(): Promise<Team> {
  return (await findTeams(DRAFT_WARNING_TEAM + 1))[DRAFT_WARNING_TEAM];
}

test.describe("[WF-01] unfinished drafts before sending", () => {
  test.describe.configure({ timeout: TEST_TIMEOUT_MS });
  test.afterAll(async () => {
    await resetDocuments([(await ownTeam()).employee]);
    await closeTestData();
  });

  test("the owner is warned, can cancel, and sends only after confirming", async ({ page }) => {
    const team = await ownTeam();
    const { documentId } = await prepareCompleteDocument(team, "SZKIC", "drafts");

    await page.goto("/login");
    await page.locator("select#employeeId:visible").selectOption(String(team.employee.id));
    await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
    await expect(page.locator("h1#greeting:visible")).toBeVisible();

    // A title-only draft, saved with "Zapisz i zamknij" (G2-20).
    const draftTitle = "E2E drafts: szkolenie operatorów suwnicy";
    await page.goto("/goal-centre/performance");
    await page.getByRole("button", { name: "Dodaj cel wydajnościowy" }).click();
    const dialog = page.getByRole("dialog", { name: "Nowy cel wydajnościowy" });
    await dialog.locator("#performance-goal-title").fill(draftTitle);
    await dialog.getByRole("button", { name: "Zapisz i zamknij" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("article").filter({ hasText: draftTitle })).toContainText("Szkic");
    // v2-08: focus is back on "+" first, then the list says why the goal stayed a draft and what the
    // plan still needs (in that order, so a screen reader reads the notice after the button).
    await expect(page.getByRole("button", { name: "Dodaj cel wydajnościowy" })).toBeFocused();
    await expect(page.getByRole("status").filter({ hasText: `„${draftTitle}” zapisano jako szkic` })).toContainText(
      "uzupełnij lub popraw: Opis celu",
    );

    await page.goto("/goal-centre");
    const panel = page.getByRole("region", { name: "Status dokumentu" });
    await expect(panel).toContainText("Wszystkie warunki wysłania są spełnione.");
    await expect(panel).toContainText("Masz niedokończone szkice: 1 cel wydajnościowy.");

    const send = panel.getByRole("button", { name: "Wyślij do walidacji" });
    await send.click();
    const confirm = panel.getByRole("group", { name: /^Wysłać dokument z niedokończonymi szkicami\?/ });
    await expect(confirm).toBeFocused();
    await confirm.getByRole("button", { name: "Anuluj" }).click();
    await expect(confirm).toBeHidden();
    expect(await documentStatus(documentId)).toBe("SZKIC");

    await send.click();
    await confirm.getByRole("button", { name: "Wyślij mimo to" }).click();
    await expect(panel).toContainText("Dokument wysłany do walidacji.");
    expect(await documentStatus(documentId)).toBe("DO_WALIDACJI");
  });
});
