/**
 * Restarting a failed language server (Phase 5, round 9), end to end on the mock engine, from
 * the keyboard.
 *
 * The mock's `~/code/gopher` is a Go project whose gopls is approved but failed (it exits as it
 * starts). Settings → Project setup shows it as Failed with why, and a Restart button. Reached
 * with Tab and pressed with Enter, it starts the server again (`lsp.restart`): the page says so,
 * focus moves to that sentence, and the server shows as running, with no Restart left.
 *
 * HOME and DAWG_HOME are temporary folders; the mock engine reads no files and runs nothing.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";

const appDir = path.resolve(import.meta.dirname, "..");

let app: ElectronApplication;
let page: Page;
let root: string;
let gopher: string;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-lsp-restart-"));
  const home = path.join(root, "home");
  gopher = path.join(home, "code", "gopher");
  await mkdir(gopher, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  env.HOME = home;
  env.DAWG_HOME = path.join(root, "data");
  env.DAWG_ENGINE = "mock";
  env.DAWG_MOCK_SPEED = "Infinity";
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  page = await app.firstWindow();
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  // The folder picker is the system's; it answers with the mock's Go project.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, gopher);
});

test.afterAll(async () => {
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const sidebar = () => page.getByRole("navigation", { name: "Sessions" });

/** Presses `key` until `target` has focus, at most `limit` times. */
async function pressUntilFocused(target: Locator, key: string, limit: number): Promise<void> {
  for (let i = 0; i < limit; i++) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}

test("a failed language server is restarted from Settings → Project setup with the keyboard", async () => {
  // A session in the project, so Project setup opens on it.
  await sidebar().getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New session" })).toBeVisible();

  await page.keyboard.press("Meta+Comma");
  const nav = page.getByRole("navigation", { name: "Settings pages" });
  await expect(nav.locator("[aria-current='page']")).toBeFocused();
  await pressUntilFocused(
    nav.getByRole("button", { name: "Project setup", exact: true }),
    "Tab",
    16,
  );
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("main").getByRole("heading", { level: 1, name: "Project setup" }),
  ).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Project" })).toHaveValue(gopher);

  const row = page
    .getByRole("region", { name: /^Loaded/ })
    .getByRole("listitem")
    .filter({ hasText: "Language server: gopls" })
    .first();
  await expect(row.getByText("Failed", { exact: true })).toBeVisible();
  await expect(row.getByText(/go\.mod requires go >= 1\.24/)).toBeVisible();

  const restart = row.getByRole("button", { name: "Restart gopls" });
  await pressUntilFocused(restart, "Tab", 60);
  await page.keyboard.press("Enter");

  const said = page.getByRole("status").filter({ hasText: "gopls is running again." });
  await expect(said).toBeVisible();
  await expect(said).toBeFocused();
  await expect(row.getByText("Running", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "Restart gopls" })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
