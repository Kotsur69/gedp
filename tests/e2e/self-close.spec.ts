import { expect as baseExpect, test, type Browser, type Page } from "@playwright/test";
import {
  closeTestData,
  documentMailCount,
  documentStatus,
  documentStatusAudits,
  findHrAdmin,
  findTopLevelPerson,
  prepareCompleteOwnDocument,
  resetDocuments,
  type Person,
} from "./support/workflow-data";

// WF-09 (Q-05, answered 2.12.2026): a person with nobody above them in the structure - no manager,
// no HR-set substitute validator - closes their own document without validation, and HR can still
// revert it (WF-08). Dev login on the synthetic seed: the seed's root (the managing director) is that
// person. The document is written by support/workflow-data.ts, so the scenario repeats; no other spec
// signs in as the root. Kept out of workflow.spec.ts, which is past the file-size limit already.

const expect = baseExpect.configure({ timeout: 20_000 });
const TEST_TIMEOUT_MS = 150_000;

const STATUS = { draft: "Szkic", inValidation: "Do walidacji", approved: "Zatwierdzony" } as const;

async function signIn(browser: Browser, person: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(person.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  return page;
}

test.describe("[WF-09] self-close for a person nobody validates", () => {
  test.describe.configure({ timeout: TEST_TIMEOUT_MS });
  test.afterAll(async () => {
    await resetDocuments([await findTopLevelPerson()]);
    await closeTestData();
  });

  test("the owner closes the document without validation; HR reverts it and it is closed again", async ({ browser }) => {
    const owner = await findTopLevelPerson();
    const { documentId } = await prepareCompleteOwnDocument(owner, "SZKIC", "WF-09");

    // Goal Centre offers "Zamknij dokument" instead of "Wyślij do walidacji" and says why.
    const page = await signIn(browser, owner);
    await page.goto("/goal-centre");
    const panel = page.getByRole("region", { name: "Status dokumentu" });
    await expect(panel.getByText(STATUS.draft, { exact: true })).toBeVisible();
    await expect(panel).toContainText("Twój dokument nie wymaga walidacji – zamykasz go samodzielnie.");
    await expect(panel).toContainText("Wszystkie warunki zamknięcia są spełnione.");
    await expect(panel.getByRole("button", { name: "Wyślij do walidacji" })).toHaveCount(0);

    await panel.getByRole("button", { name: "Zamknij dokument" }).click();
    await expect(panel.getByText("Dokument zamknięty.")).toBeVisible();
    await expect(panel.getByText(STATUS.approved, { exact: true })).toBeVisible();
    await expect(panel.getByText(`${STATUS.draft} → ${STATUS.approved}`)).toBeVisible();
    await expect(panel.getByRole("button", { name: "Zamknij dokument" })).toHaveCount(0);

    // Straight to ZATWIERDZONY on the server, audited as the owner's close, with no WF-07 mail.
    expect(await documentStatus(documentId)).toBe("ZATWIERDZONY");
    expect(await documentStatusAudits(documentId)).toEqual([
      expect.objectContaining({
        actorId: owner.id,
        action: "STATUS_CLOSE",
        before: { status: "SZKIC", pendingManagerChanges: false },
      }),
    ]);
    expect(await documentMailCount(documentId)).toBe(0);

    // WF-08 still works: HR reverts it, and "Do walidacji" is not offered - nobody would act on it.
    const hr = await signIn(browser, await findHrAdmin());
    await hr.goto(`/admin/documents?q=${owner.amei}`);
    const row = hr.getByRole("row").filter({ hasText: owner.amei });
    await expect(row.getByText(STATUS.approved, { exact: true })).toBeVisible();
    await row.getByRole("button", { name: `Cofnij status dokumentu: ${owner.name}` }).click();
    const dialog = hr.getByRole("dialog", { name: owner.name });
    await expect(dialog.getByRole("radio", { name: STATUS.draft })).toBeVisible();
    await expect(dialog.getByRole("radio", { name: STATUS.inValidation })).toHaveCount(0);
    await dialog.getByRole("radio", { name: STATUS.draft }).check();
    await dialog.getByLabel("Powód cofnięcia").fill("E2E WF-09: cele do ponownego ustalenia.");
    await dialog.getByRole("button", { name: "Cofnij status" }).click();
    await expect(row.getByText(STATUS.draft, { exact: true })).toBeVisible();
    expect(await documentStatus(documentId)).toBe("SZKIC");

    // The owner gets the plan back and closes it again.
    await page.goto("/goal-centre");
    await expect(panel.getByText(STATUS.draft, { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Zamknij dokument" }).click();
    await expect(panel.getByText("Dokument zamknięty.")).toBeVisible();
    expect(await documentStatus(documentId)).toBe("ZATWIERDZONY");
    expect((await documentStatusAudits(documentId)).map((audit) => audit.action)).toEqual([
      "STATUS_CLOSE",
      "STATUS_REVERT",
      "STATUS_CLOSE",
    ]);
  });
});
