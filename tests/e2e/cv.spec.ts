import { expect as baseExpect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { closeTestData, findTeams, withClient, type Person, type Team } from "./support/workflow-data";

// v2-21 end to end: the employee fills the CV header (address, phone) and adds one entry to each of
// the seven M2 sections, sees the native-language warning until a native language is set, reorders
// and deletes entries with the keyboard-reachable buttons, and marks the CV complete. Every change
// leaves a cv_* audit row; a colleague's CV page shows none of it.
// React <Activity> keeps the previous route in the DOM (hidden): role queries skip hidden elements.

const expect = baseExpect.configure({ timeout: 20_000 });
const TEST_TIMEOUT_MS = 180_000;

/** Teams 0-13 and 20-24 belong to the other specs (see my-information.spec.ts). */
const TEAM_INDEX = 25;
const ADDRESS = "ul. Testowa 21, 30-001 Kraków";
const PHONE = "+48 600 210 021";

/** Every table of a person's CV (migration 20261210090000_cv). */
const CV_TABLES = [
  "cv_experience",
  "cv_activity",
  "cv_language",
  "cv_education",
  "cv_executive_education",
  "cv_achievement",
  "cv_management_experience",
  "employee_profile",
] as const;

async function signIn(browser: Browser, person: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.locator("select#employeeId:visible").selectOption(String(person.id));
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  await dismissStartAnnouncement(page);
  return page;
}

/** HOME-01: the unseen start announcement makes the dashboard inert (as in my-information.spec.ts). */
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

/** Synthetic seed people only (findTeams): removes their CV rows; audit rows stay (append-only). */
async function clearCv(people: readonly Person[]): Promise<void> {
  const ids = people.map((person) => person.id);
  await withClient(async (client) => {
    for (const table of CV_TABLES) await client.query(`DELETE FROM ${table} WHERE employee_id = ANY($1::int[])`, [ids]);
  });
}

async function cvAuditCount(person: Person): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      `SELECT count(*) FROM audit_log
        WHERE entity LIKE 'cv\\_%' AND (after->>'employeeId' = $1 OR before->>'employeeId' = $1)`,
      [String(person.id)],
    );
    return Number(result.rows[0]?.count ?? 0);
  });
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function section(page: Page, name: string): Locator {
  return page.getByRole("region", { name, exact: true });
}

/** Expands an accordion section (its heading button) and returns the section. */
async function openSection(page: Page, name: string): Promise<Locator> {
  const region = section(page, name);
  const toggle = region.getByRole("button", { name: new RegExp(`^${escapeRegExp(name)}`) });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  return region;
}

/** "Dodaj wpis", fill the form, "Zapisz"; waits until the new entry is listed. */
async function addEntry(page: Page, name: string, fill: (form: Locator) => Promise<void>, shown: string): Promise<Locator> {
  const region = await openSection(page, name);
  await region.getByRole("button", { name: "Dodaj wpis" }).click();
  const form = region.getByRole("form", { name: `Nowy wpis: ${name}` });
  await fill(form);
  await form.getByRole("button", { name: "Zapisz" }).click();
  await expect(form).toBeHidden();
  await expect(region.getByRole("listitem").filter({ hasText: shown })).toBeVisible();
  return region;
}

test.describe("[v2-21] CV editor", () => {
  test.describe.configure({ mode: "serial", timeout: TEST_TIMEOUT_MS });
  let team: Team;

  test.beforeAll(async () => {
    // Read once: the index must name the same team for the whole run.
    team = (await findTeams(TEAM_INDEX + 1))[TEAM_INDEX];
    await clearCv([team.employee, team.peer]);
  });

  test.afterAll(async () => {
    await clearCv([team.employee, team.peer]);
    await closeTestData();
  });

  test("the employee fills the header and every section, reorders, deletes and completes", async ({ browser }) => {
    const page = await signIn(browser, team.employee);
    await page.goto("/my-information/cv");
    await expect(page.getByRole("heading", { level: 1, name: "CV" })).toBeVisible();
    await expect(page.getByText("CV nie było jeszcze aktualizowane.")).toBeVisible();
    // Import data, read-only.
    await expect(page.getByRole("main").getByText(team.employee.name, { exact: true })).toBeVisible();

    // Header: address and phone (personal data).
    const header = page.getByRole("form", { name: "Uzupełniasz Ty" });
    await header.getByLabel("Adres").fill(ADDRESS);
    await header.getByLabel("Telefon").fill(PHONE);
    await header.getByRole("button", { name: "Zapisz dane podstawowe" }).click();
    await expect(header.getByRole("status")).toHaveText("Zapisano dane podstawowe.");

    // M2: the warning stays until a native language exists.
    const nativeWarning = page.getByText("Wskaż swój język ojczysty.", { exact: true });
    await expect(nativeWarning).toBeVisible();

    await addEntry(
      page,
      "Doświadczenie zawodowe",
      async (form) => {
        await form.getByLabel("Firma").fill("Huta Testowa SA");
        await form.getByLabel("Stanowisko").fill("Kupiec");
        await form.getByLabel(/^Od/).fill("2020-03-01");
        await form.getByLabel("Pracuję tu obecnie").check();
      },
      "Huta Testowa SA",
    );
    const activity = await addEntry(
      page,
      "Działalność pozazawodowa",
      (form) => form.getByLabel("Działalność").fill("Wolontariat E2E"),
      "Wolontariat E2E",
    );

    // A language without a level is refused next to the field, then saved as native.
    const languages = await openSection(page, "Języki");
    await languages.getByRole("button", { name: "Dodaj wpis" }).click();
    const languageForm = languages.getByRole("form", { name: "Nowy wpis: Języki" });
    await languageForm.getByLabel("Język").fill("Polski");
    await languageForm.getByRole("button", { name: "Zapisz" }).click();
    await expect(languageForm.getByText("To pole jest obowiązkowe.")).toBeVisible();
    await languageForm.getByLabel("Poziom").selectOption("NATIVE");
    await languageForm.getByRole("button", { name: "Zapisz" }).click();
    await expect(languages.getByRole("listitem").filter({ hasText: "Język ojczysty" })).toBeVisible();
    await expect(nativeWarning).toBeHidden();

    await addEntry(page, "Wykształcenie", (form) => form.getByLabel("Uczelnia lub szkoła").fill("AGH E2E"), "AGH E2E");
    await addEntry(
      page,
      "Szkolenia menedżerskie (executive education)",
      async (form) => {
        await form.getByLabel("Program").fill("Program E2E");
        await form.getByLabel("Rok").fill("2024");
      },
      "Program E2E",
    );
    await addEntry(page, "Najważniejsze osiągnięcia", (form) => form.getByLabel("Osiągnięcie").fill("Nagroda E2E"), "Nagroda E2E");
    await addEntry(
      page,
      "Doświadczenie w zarządzaniu",
      async (form) => {
        await form.getByLabel("Rola").fill("Kierownik E2E");
        await form.getByLabel("Wielkość zespołu").fill("8");
      },
      "Kierownik E2E",
    );

    // Reorder: a second language moves above the first with "Przenieś wyżej".
    await addEntry(
      page,
      "Języki",
      async (form) => {
        await form.getByLabel("Język").fill("English");
        await form.getByLabel("Poziom").selectOption("B2");
      },
      "English",
    );
    await languages.getByRole("button", { name: "Przenieś wyżej: English" }).click();
    await expect(languages.getByRole("listitem").first()).toContainText("English");
    await expect(languages.getByRole("listitem").nth(1)).toContainText("Polski");

    // Delete asks first.
    await activity.getByRole("button", { name: "Usuń: Wolontariat E2E" }).click();
    await activity.getByRole("button", { name: "Tak, usuń" }).click();
    // The confirmation repeats the title, so count the entries rather than search the text.
    await expect(activity.getByRole("listitem")).toHaveCount(0);
    await expect(activity.getByText("Brak wpisów w tej sekcji.")).toBeVisible();

    // Complete: exactly one native language is there.
    await page.getByRole("button", { name: "Oznacz CV jako kompletne" }).click();
    await expect(page.getByText("CV oznaczone jako kompletne.")).toBeVisible();
    await expect(page.getByText(/^Oznaczone jako kompletne:/)).toBeVisible();
    await expect(page.getByText(/^Ostatnia aktualizacja:/)).toBeVisible();

    // The stored state survives a reload.
    await page.reload();
    await expect(page.getByRole("form", { name: "Uzupełniasz Ty" }).getByLabel("Telefon")).toHaveValue(PHONE);
    await openSection(page, "Doświadczenie zawodowe");
    await expect(section(page, "Doświadczenie zawodowe")).toContainText("Huta Testowa SA");
    await openSection(page, "Doświadczenie w zarządzaniu");
    await expect(section(page, "Doświadczenie w zarządzaniu")).toContainText("Wielkość zespołu (osoby): 8");

    // 1 header + 8 creates (two languages) + 1 reorder + 1 delete + 1 complete.
    expect(await cvAuditCount(team.employee)).toBe(12);
    await page.context().close();
  });

  test("a colleague's CV page shows none of it", async ({ browser }) => {
    const page = await signIn(browser, team.peer);
    await page.goto("/my-information/cv");
    await expect(page.getByRole("heading", { level: 1, name: "CV" })).toBeVisible();
    const main = page.getByRole("main");
    for (const text of ["Huta Testowa SA", "AGH E2E", ADDRESS]) await expect(main).not.toContainText(text);
    await expect(page.getByRole("form", { name: "Uzupełniasz Ty" }).getByLabel("Telefon")).toHaveValue("");
    await page.context().close();
  });
});
