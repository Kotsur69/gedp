import { expect as baseExpect, test, type Page } from "@playwright/test";

// NFR-03 smoke: the main screens render in Chrome, Edge and at phone width (projects in
// playwright.config.ts). Read-only on the synthetic seed: dev login, then a full navigation to each
// screen, checking its heading, no horizontal page overflow and no console errors.
// React <Activity> keeps the previous route in the DOM (hidden), hence the :visible selectors.

// Upper bound, not a delay: first-hit route compiles in `next dev`.
const expect = baseExpect.configure({ timeout: 20_000 });
const SMOKE_TIMEOUT_MS = 120_000;

/** Login picker flags (messages: login.flags), appended to the name as " (a, b)". */
const FLAG_HR = /\(HR[,)]/;
const FLAG_REPORTS = /podwładni: \d+/;
const FLAG_EXCLUDED = /nieaktywny|nie WC/;

type PickerRule = (label: string) => boolean;

const isTeamLead: PickerRule = (label) =>
  FLAG_REPORTS.test(label) && !FLAG_HR.test(label) && !FLAG_EXCLUDED.test(label);
const isHrAdmin: PickerRule = (label) => FLAG_HR.test(label) && !FLAG_EXCLUDED.test(label);

/** Collects console errors and uncaught exceptions for the whole test. */
function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  return errors;
}

/**
 * Signs in as the first picker entry matching `rule`. The first match (lowest last name) keeps the
 * smoke clear of the workflow spec, which takes its teams from the end of the seeded tree.
 */
async function signInAs(page: Page, rule: PickerRule, description: string): Promise<void> {
  await page.goto("/login");
  const select = page.locator("select#employeeId:visible");
  // The picker streams in behind a loading placeholder.
  await expect(select).toBeVisible();
  const labels = await select.locator("option").evaluateAll((options) =>
    options.map((o) => ({ value: (o as HTMLOptionElement).value, text: o.textContent ?? "" })),
  );
  const match = labels.find((o) => o.value !== "" && rule(o.text));
  expect(match, `seed has ${description}`).toBeDefined();
  await select.selectOption(match!.value);
  await page.locator("form:has(select#employeeId) button[type=submit]:visible").click();
  await expect(page.locator("h1#greeting:visible")).toBeVisible();
  await dismissStartAnnouncement(page);
}

// HOME-01: an unseen start announcement opens as a modal over the home page (see auth-i18n.spec.ts).
async function dismissStartAnnouncement(page: Page): Promise<void> {
  const dialog = page.locator("dialog").filter({ hasText: /^(Komunikat|Announcement)/ });
  if ((await dialog.count()) === 0) return;
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}

async function expectNoHorizontalOverflow(page: Page, screen: string): Promise<void> {
  const overflow = await page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth - root.clientWidth;
  });
  expect(overflow, `${screen}: page is wider than the viewport by ${overflow}px`).toBeLessThanOrEqual(0);
}

/** Full navigation to `path`, then the screen's h1 and the overflow check. */
async function openScreen(page: Page, path: string, headingId: string, name: string): Promise<void> {
  await page.goto(path);
  await expect(page.locator(`h1#${headingId}:visible`), name).toBeVisible();
  await expectNoHorizontalOverflow(page, name);
}

/** RPT-01..04: every report renders, with its scope line, inside the viewport. */
async function openReports(page: Page, scope: string): Promise<void> {
  for (const report of ["status", "completeness", "overdue", "progress"]) {
    await openScreen(page, `/reports?report=${report}`, "screen-title", `report ${report}`);
    await expect(page.locator("h2#report-title:visible")).toBeVisible();
    await expect(page.getByText(scope)).toBeVisible();
  }
}

test.describe("[NFR-03] cross-browser and phone-width smoke", () => {
  test.describe.configure({ timeout: SMOKE_TIMEOUT_MS });

  test("employee screens: home, Goal Centre parts 1-3, goal form, Mój zespół", async ({ page }) => {
    const errors = trackErrors(page);
    await signInAs(page, isTeamLead, "an active team lead without HR rights");
    await expectNoHorizontalOverflow(page, "home");

    await openScreen(page, "/goal-centre", "goal-centre-title", "Goal Centre");
    await expect(page.getByRole("heading", { level: 2, name: "Wspólne cele i oczekiwania całej Grupy" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Cele wydajnościowe" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Cele rozwojowe" })).toBeVisible();

    await openScreen(page, "/goal-centre/performance", "performance-goals-title", "performance goals");
    await page.getByRole("button", { name: "Dodaj cel wydajnościowy" }).click();
    const form = page.getByRole("dialog", { name: "Nowy cel wydajnościowy" });
    await expect(form).toBeVisible();
    await expect(form.getByRole("textbox").first()).toBeVisible();
    await expectNoHorizontalOverflow(page, "goal form");
    await page.keyboard.press("Escape");
    await expect(form).toBeHidden();

    await openScreen(page, "/goal-centre/development", "development-goals-title", "development goals");
    await openScreen(page, "/goal-centre/team", "team-title", "Mój zespół");
    await openReports(page, "Zakres: Twoja struktura");

    expect(errors, "no console errors").toEqual([]);
  });

  test("HR import screen and reports", async ({ page }) => {
    const errors = trackErrors(page);
    await signInAs(page, isHrAdmin, "an active HR admin");
    await openScreen(page, "/admin/import", "import-title", "HR import");
    await openReports(page, "Zakres: wszyscy");
    expect(errors, "no console errors").toEqual([]);
  });
});
