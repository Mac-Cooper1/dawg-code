/**
 * Workflows (Phase 5, round 7), end to end on the mock engine (src/mock-engine/workflows.ts),
 * played at once.
 *
 * A prompt that asks for a workflow starts a run in the background. The Tasks pane lists it
 * under "Workflows" with its two phases, their counts and their agents: one done in Find, one
 * failed and one still running in Audit. Stop, once confirmed, stops the run and its running
 * agent. The run's agents are not listed again under "Background agents".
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
  root = await mkdtemp(path.join(tmpdir(), "dawg-workflows-"));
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
const paneButtons = () => page.getByRole("navigation", { name: "Side panes" });
const dock = () => page.getByRole("complementary", { name: "Side panes" });

async function showTasks(): Promise<void> {
  if (!(await dock().isVisible())) {
    await paneButtons()
      .getByRole("button", { name: /^Tasks/ })
      .click();
  } else {
    await dock()
      .getByRole("tab", { name: /^Tasks/ })
      .click();
  }
  await expect(dock().getByRole("tab", { name: /^Tasks/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

test("a workflow run: its phases and agents in Tasks, and Stop once confirmed", async () => {
  await sidebar().getByRole("button", { name: "New session in tally" }).click();
  // The newest session opens at startup, so a message box shows before this one is made: type
  // only once the new session's own heading is up.
  await expect(page.getByRole("heading", { level: 1, name: "New session" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(composer()).toBeVisible();
  await composer().fill("Run a workflow that audits the route handlers");
  await composer().press("Enter");
  await expect(
    transcript().getByText(/runs in the background; follow it in the Tasks pane/),
  ).toBeVisible({ timeout: 15_000 });

  await showTasks();
  const list = dock().getByRole("list", { name: "Workflows" });
  const row = list.getByRole("listitem", { name: "Workflow audit-routes" });
  await expect(row).toBeVisible();
  await expect(row).toContainText("Audit every route handler for missing auth checks");
  await expect(row).toContainText("Running · 3 agents");
  await expect(row).toContainText("Found 2 route files.");

  // Both phases, with their counts and their agents.
  await expect(row.getByRole("button", { name: /^Find/ })).toContainText("1 done");
  await expect(row.getByRole("button", { name: /^Audit/ })).toContainText("1 running · 1 failed");
  const find = row.getByRole("list", { name: "Agents in Find" });
  await expect(find.getByRole("listitem", { name: "List the route files" })).toContainText(
    "Done · src/routes/users.ts, src/routes/admin.ts",
  );
  const audit = row.getByRole("list", { name: "Agents in Audit" });
  await expect(audit.getByRole("listitem", { name: "src/routes/users.ts" })).toContainText(
    "Failed · The model's server stopped answering.",
  );
  const running = audit.getByRole("listitem", { name: "src/routes/admin.ts" });
  await expect(running).toContainText("Running · Read src/routes/admin.ts");
  await expect(dock().getByRole("heading", { name: "Background agents" })).toHaveCount(0);

  // Stop asks first; keeping it changes nothing.
  const stop = row.getByRole("button", { name: "Stop the workflow audit-routes" });
  await stop.click();
  const confirm = page.getByRole("alertdialog", { name: "Stop the workflow “audit-routes”?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row).toContainText("Running · 3 agents");

  await stop.click();
  await page
    .getByRole("alertdialog", { name: "Stop the workflow “audit-routes”?" })
    .getByRole("button", { name: "Stop the workflow" })
    .click();
  await expect(row).toContainText("Stopped · 3 agents");
  await expect(row).toContainText("Stopped by you.");
  await expect(running).toContainText("Stopped");
  await expect(row.getByRole("button", { name: /^Audit/ })).toContainText("1 failed · 1 stopped");
  await expect(row.getByRole("button", { name: /^Stop the workflow/ })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
