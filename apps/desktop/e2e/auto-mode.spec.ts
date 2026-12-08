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
