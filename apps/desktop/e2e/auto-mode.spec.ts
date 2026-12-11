/**
 * Auto mode (Phase 5, round 7), end to end on the mock engine.
 *
 * - The mode menu offers auto mode, labelled experimental, saying it needs the sandbox; Shift+Tab
 *   in the message box cycles default, accept edits, plan, then auto.
 * - In auto mode the mock's scripted turn (src/mock-engine/auto-mode.ts) runs the tests, which
 *   the safety check lets through: the card is marked and says why. It then writes a CI
 *   workflow, which the check sends to the person: the permission card says so. Allowing it ends
 *   the turn.
 * - Settings → Permissions says what auto mode does, that it needs the sandbox, and that its
 *   accuracy is not measured yet.
 * - Round 8: Settings → Permissions shows auto mode's rules (the mock engine's answer to
 *   `autoMode.inspect`, src/mock-engine/auto-mode-rules.ts): the lists in use with each rule's
 *   source, a project's unused autoMode, dawg's defaults alone, and the review, all from the
 *   keyboard.
 * - Round 9: the page says which model checks calls (the mock's helper model) and that the model
 *   CLAUDE_CODE_AUTO_MODE_MODEL names is mapped; a review that runs on (the mock's second) is
 *   stopped with Cancel, from the keyboard. In notes-cli, which has no sandbox in the mock, auto
 *   mode is refused with the engine's words: Shift+Tab and the menu both say why, the session
 *   keeps its mode, the next Shift+Tab goes on past auto, and the notice leads to Permissions.
 *
 * HOME and DAWG_HOME are temporary folders; the mock engine reads no files and runs nothing.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";

const appDir = path.resolve(import.meta.dirname, "..");

let app: ElectronApplication;
let page: Page;
let root: string;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-auto-mode-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  env.HOME = path.join(root, "home");
  env.DAWG_HOME = path.join(root, "data");
  env.DAWG_ENGINE = "mock";
  env.DAWG_MOCK_SPEED = "Infinity";
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  page = await app.firstWindow();
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(String(error)));
});

test.afterAll(async () => {
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const sidebar = () => page.getByRole("navigation", { name: "Sessions" });
const transcript = () => page.getByRole("log", { name: "Transcript" });
const composer = () => page.getByRole("textbox", { name: "Message to dawg" });

test("the mode menu offers auto mode as experimental, and Shift+Tab reaches it", async () => {
  await sidebar().getByRole("button", { name: "New session in tally" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New session" })).toBeVisible();

  await page.getByRole("button", { name: /^Permission mode: / }).click();
  const menu = page.getByRole("menu");
  const auto = menu.getByRole("menuitemradio", { name: /^Auto/ });
  await expect(auto).toContainText("Experimental");
  await expect(auto).toContainText("Needs the sandbox");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await composer().focus();
  await composer().press("Shift+Tab");
  await expect(page.getByRole("button", { name: "Permission mode: Accept edits" })).toBeVisible();
  await composer().press("Shift+Tab");
  await expect(page.getByRole("button", { name: "Permission mode: Plan" })).toBeVisible();
  await composer().press("Shift+Tab");
  await expect(page.getByRole("button", { name: "Permission mode: Auto" })).toBeVisible();
});

test("a call the check allows is marked with its reason; one it sends to you asks", async () => {
  await composer().fill("Make sure the tests run in CI");
  await composer().press("Enter");

  const tests = transcript().getByRole("button", {
    name: /^Ran uv run pytest -q.*allowed by auto mode/,
  });
  await expect(tests).toBeVisible();
  await expect(tests.getByText("allowed by auto mode")).toBeVisible();
  if ((await tests.getAttribute("aria-expanded")) !== "true") await tests.click();
  await expect(
    transcript().getByText(
      "Allowed by auto mode’s safety check: Running the project's tests is part of what you asked for.",
    ),
  ).toBeVisible();

  const card = page.getByRole("region", {
    name: "Permission needed: Create .github/workflows/test.yml",
  });
  await expect(card).toBeVisible();
  await expect(card.getByText("Auto mode’s safety check left this one to you.")).toBeVisible();
  await expect(
    card.getByText(/Changing CI configuration was not part of what you asked for\./),
  ).toBeVisible();
  await card.getByRole("button", { name: /^Allow once/, disabled: false }).click();
  await expect(card).toHaveCount(0);
  await expect(transcript().getByText(/That is as far as the recording goes/)).toBeVisible();
});

test("Settings → Permissions says what auto mode does and what it needs", async () => {
  await page.keyboard.press("Meta+Comma");
  const nav = page.getByRole("navigation", { name: "Settings pages" });
  await nav.getByRole("button", { name: "Permissions", exact: true }).click();
  const yours = page.getByRole("region", { name: "Yours everywhere" });
  const select = yours.getByRole("combobox", { name: "Default mode" });
  await expect(select.getByRole("option", { name: "Auto (experimental)" })).toHaveCount(1);
  // The note sits under the picker and is its description, so VoiceOver reads it with the picker.
  const note = yours.getByText(/Auto mode: a safety check/);
  await expect(note).toContainText("Experimental");
  await expect(note).toContainText("It needs the sandbox on.");
  await expect(note).toContainText("Its accuracy is not measured yet.");
  await expect(select).toHaveAccessibleDescription(/Auto mode: .*It needs the sandbox on\./);
  expect(pageErrors).toEqual([]);
});

/** Presses Tab (or `key`) until `target` has focus, within `limit` presses. */
async function tabTo(target: ReturnType<Page["locator"]>, key = "Tab", limit = 60): Promise<void> {
  for (let i = 0; i < limit; i++) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}

test("Settings → Permissions shows auto mode's rules, and the review, from the keyboard", async () => {
  const rules = page.getByRole("region", { name: "Auto mode’s rules" });
  await expect(rules).toBeVisible();
  const allow = rules.getByRole("list", { name: /^Allow/ });
  await expect(allow.getByRole("listitem")).toHaveCount(3);
  await expect(allow.getByRole("listitem").first()).toContainText("Restarting the dev server");
  await expect(allow.getByRole("listitem").first()).toContainText("Yours, ~/.dawg/settings.json");
  await expect(allow.getByRole("listitem").nth(1)).toContainText("dawg’s default");
  await expect(rules.getByRole("list", { name: "Your settings files" })).toContainText(
    "autoMode.colour is not an autoMode setting; ignored.",
  );
  await expect(rules.getByRole("list", { name: "Not used" })).toContainText(
    "~/code/tally/.claude/settings.json",
  );

  // dawg's defaults alone, then the lists in use again.
  const defaults = rules.getByRole("button", { name: "dawg’s defaults" });
  await tabTo(defaults);
  await page.keyboard.press("Enter");
  await expect(defaults).toHaveAttribute("aria-pressed", "true");
  await expect(allow.getByRole("listitem")).toHaveCount(2);
  await expect(rules.getByText("dawg’s default", { exact: true })).toHaveCount(0);
  const inUse = rules.getByRole("button", { name: "In use" });
  await tabTo(inUse, "Shift+Tab");
  await page.keyboard.press("Space");
  await expect(allow.getByRole("listitem")).toHaveCount(3);

  // The review is sent only on the person's word.
  const review = rules.getByRole("button", { name: "Review my rules" });
  await tabTo(review);
  await page.keyboard.press("Enter");
  const answer = rules.getByRole("region", { name: "Review" });
  await expect(answer).toContainText("mock-helper reviewed 2 entries.");
  await expect(answer).toContainText("is clear and narrow");
  await expect(rules.getByRole("button", { name: "Review again" })).toBeFocused();
  expect(pageErrors).toEqual([]);
});

test("round 9: Settings → Permissions says which model checks, and Cancel stops a review", async () => {
  const rules = page.getByRole("region", { name: "Auto mode’s rules" });
  await expect(
    rules.getByText(
      "The check runs on the helper model, MiniCPM5 1B (8-bit); when it cannot answer, on the session’s own model.",
    ),
  ).toBeVisible();
  await expect(
    rules.getByText(/asks for “claude-sonnet-4-6” in ~\/\.claude\/settings\.json/),
  ).toContainText("Model names are mapped, not obeyed");

  // The mock's second review runs until it is stopped.
  const again = rules.getByRole("button", { name: "Review again" });
  await expect(again).toBeFocused();
  await page.keyboard.press("Enter");
  const answer = rules.getByRole("region", { name: "Review" });
  await expect(answer).toContainText("Asking the model…");
  const cancel = rules.getByRole("button", { name: "Cancel" });
  await tabTo(cancel);
  await page.keyboard.press("Enter");
  await expect(answer).toContainText("Review stopped. Nothing more is sent.");
  await expect(cancel).toHaveCount(0);
  const review = rules.getByRole("button", { name: "Review my rules" });
  await expect(review).toBeFocused();
  expect(pageErrors).toEqual([]);
});

test("round 9: where the sandbox is off, auto mode is refused, says why and leads to Permissions", async () => {
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await sidebar().getByRole("button", { name: "New session in notes-cli" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New session" })).toBeVisible();
  const refusal =
    "Could not change the mode: Auto mode needs the sandbox on and working. The sandbox is off.";

  // Shift+Tab: accept edits, plan, then auto, which is refused; the mode stays Plan.
  await composer().focus();
  await composer().press("Shift+Tab");
  await composer().press("Shift+Tab");
  await expect(page.getByRole("button", { name: "Permission mode: Plan" })).toBeVisible();
  await composer().press("Shift+Tab");
  const notice = page.getByRole("alert").filter({ hasText: refusal });
  await expect(notice).toBeVisible();
  await expect(page.getByRole("button", { name: "Permission mode: Plan" })).toBeVisible();
  // The next press goes on past auto.
  await composer().press("Shift+Tab");
  await expect(page.getByRole("button", { name: "Permission mode: Ask first" })).toBeVisible();
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);

  // The menu says the same, and the notice leads to Settings → Permissions.
  await page.getByRole("button", { name: /^Permission mode: / }).click();
  await page.getByRole("menu").getByRole("menuitemradio", { name: /^Auto/ }).click();
  const again = page.getByRole("alert").filter({ hasText: refusal });
  await expect(again).toBeVisible();
  await expect(page.getByRole("button", { name: "Permission mode: Ask first" })).toBeVisible();
  await again.getByRole("button", { name: "Open Permissions" }).click();
  await expect(page.getByRole("region", { name: "Yours everywhere" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Auto mode’s rules" })).toBeVisible();
  expect(pageErrors).toEqual([]);
});
