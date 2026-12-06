/**
 * Notebook editing and language servers (Phase 5, round 6), end to end on the mock engine.
 *
 * - A prompt about a notebook plays the mock's scripted turn (src/mock-engine/notebook.ts): a
 *   NotebookEdit card names the cell it replaced above the cell's diff, and the Edit after it
 *   lists the problems the language server reported, counted in the card's header.
 * - The mock's `~/code/dawg-console` calls for typescript-language-server, which waits for
 *   consent. A new session there opens the trust dialog by itself, listing the server; put off,
 *   Settings → Project setup lists it under Needs approval with its state, its own Review…
 *   opens the dialog again, and once approved the page shows it ready to start when needed.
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
  type Page,
  test,
} from "@playwright/test";

const appDir = path.resolve(import.meta.dirname, "..");

let app: ElectronApplication;
let page: Page;
let root: string;
let consoleProject: string;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-notebook-lsp-"));
  const home = path.join(root, "home");
  consoleProject = path.join(home, "code", "dawg-console");
  await mkdir(consoleProject, { recursive: true });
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
  // The folder picker is the system's; it answers with the mock's TypeScript project.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, consoleProject);
});

test.afterAll(async () => {
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const sidebar = () => page.getByRole("navigation", { name: "Sessions" });
const transcript = () => page.getByRole("log", { name: "Transcript" });
const composer = () => page.getByRole("textbox", { name: "Message to dawg" });

test("a NotebookEdit card and the problems after an edit show in the transcript", async () => {
  await sidebar().getByRole("button", { name: "New session in tally" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New session" })).toBeVisible();
  await composer().fill("Use report.py in the notebook");
  await composer().press("Enter");

  const cell = transcript().getByRole("button", { name: /^Edited analysis\.ipynb, \+2 −1/ });
  await expect(cell).toBeVisible();
  await expect(cell).toHaveAttribute("aria-expanded", "true");
  await expect(transcript().getByText("Replaced code cell totals (cell 3)")).toBeVisible();

  const edit = transcript().getByRole("button", {
    name: "Edited report.py, +4 −0, 2 new problems",
  });
  await expect(edit).toBeVisible();
  const problems = transcript().getByRole("region", {
    name: "2 new problems from pyright-langserver",
  });
  await expect(problems).toBeVisible();
  await expect(problems.getByRole("listitem")).toHaveCount(2);
  await expect(problems.getByRole("listitem").first()).toContainText('"df_totals" is not defined');
  await expect(problems.getByRole("listitem").first()).toContainText("Line 6, column 12");
  await expect(problems.getByRole("listitem").nth(1)).toContainText("Warning");
  await expect(transcript().getByText(/is not defined in report\.py/)).toBeVisible();
});

test("a language server waiting for approval shows in Project setup and can be approved", async () => {
  // A session in the project: its code waits, so the trust dialog opens by itself.
  await sidebar().getByRole("button", { name: "New session", exact: true }).click();
  const asked = page.getByRole("dialog", {
    name: "Approve the language servers in dawg-console?",
  });
  await expect(asked).toBeVisible();
  await expect(asked.getByText("Language server: typescript-language-server")).toBeVisible();
  await asked.getByRole("button", { name: "Not now" }).click();
  await expect(asked).toHaveCount(0);

  await page.keyboard.press("Meta+Comma");
  const nav = page.getByRole("navigation", { name: "Settings pages" });
  await nav.getByRole("button", { name: "Project setup", exact: true }).click();
  await expect(
    page.getByRole("main").getByRole("heading", { level: 1, name: "Project setup" }),
  ).toBeVisible();
  // The page opens on the selected session's project.
  await expect(page.getByRole("combobox", { name: "Project" })).toHaveValue(consoleProject);

  const waiting = page.getByRole("region", { name: /^Needs approval/ });
  const server = waiting.getByRole("listitem").filter({
    hasText: "Language server: typescript-language-server",
  });
  await expect(server.first()).toBeVisible();
  await expect(server.first().getByText("Needs approval")).toBeVisible();
  await expect(
    page.getByText("1 language server from this setup waits for your consent before it runs."),
  ).toBeVisible();

  await server
    .first()
    .getByRole("button", { name: "Review Language server: typescript-language-server…" })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Approve the language servers in dawg-console?",
  });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Language server", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Approve" }).click();
  await expect(dialog).toHaveCount(0);

  // The page reads the report again once the dialog closes.
  await expect(page.getByRole("region", { name: /^Needs approval/ })).toHaveCount(0);
  const loaded = page.getByRole("region", { name: /^Loaded/ });
  const ready = loaded.getByRole("listitem").filter({
    hasText: "Language server: typescript-language-server",
  });
  await expect(ready.first().getByText("Starts when needed")).toBeVisible();
  await expect(
    page.getByText(/You approved the code this setup supplies: 1 language server\./),
  ).toBeVisible();
  expect(pageErrors).toEqual([]);
});
