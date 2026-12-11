/**
 * Workflows (Phase 5, round 7), end to end on the mock engine (src/mock-engine/workflows.ts),
 * played at once.
 *
 * A prompt that asks for a workflow starts a run in the background. The Tasks pane lists it
 * under "Workflows" with its two phases, their counts and their agents: one done in Find, one
 * failed and one still running in Audit. Stop, once confirmed, stops the run and its running
 * agent. The run's agents are not listed again under "Background agents".
 *
 * Round 8, in dark then light, from the keyboard: Pause turns into Resume where focus is, an
 * agent at work restarts on its next attempt, and Save names the script, asks before replacing a
 * saved workflow of that name, and the new command shows in the / menu at once. Screenshots of
 * each theme go to e2e/screenshots/workflows.
 *
 * HOME and DAWG_HOME are temporary folders; the mock engine reads no files and runs nothing.
 */
import { mkdirSync } from "node:fs";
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
const shotDir = path.join(import.meta.dirname, "screenshots", "workflows");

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

/** Switches the app's appearance, as Settings → Appearance does, and waits for the window. */
async function useTheme(theme: "dark" | "light"): Promise<void> {
  await page.evaluate(
    (appearance) =>
      (
        window as unknown as {
          dawgPreload?: { settings: { update(patch: { appearance: string }): Promise<unknown> } };
        }
      ).dawgPreload?.settings.update({ appearance }),
    theme,
  );
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
}

/** A new session in tally that starts the scripted workflow; the run's row in Tasks. */
async function startWorkflow() {
  await sidebar().getByRole("button", { name: "New session in tally" }).click();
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
  const row = dock()
    .getByRole("list", { name: "Workflows" })
    .getByRole("listitem", { name: "Workflow audit-routes" });
  await expect(row).toContainText("Running · 3 agents");
  return row;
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

for (const theme of ["dark", "light"] as const) {
  test(`pause, resume, restart an agent and save the script from the keyboard (${theme})`, async () => {
    await useTheme(theme);
    const row = await startWorkflow();
    const name = `audit-${theme}`;

    // Pause turns into Resume where focus is, and back.
    const pause = row.getByRole("button", { name: "Pause the workflow audit-routes" });
    await pause.focus();
    await page.keyboard.press("Enter");
    await expect(row).toContainText("Paused · 3 agents");
    const resume = row.getByRole("button", { name: "Resume the workflow audit-routes" });
    await expect(resume).toBeFocused();
    // Save and Stop follow it in the tab order.
    await page.keyboard.press("Tab");
    await expect(
      row.getByRole("button", { name: "Save the workflow audit-routes…" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(row.getByRole("button", { name: "Stop the workflow audit-routes" })).toBeFocused();
    await resume.focus();
    await page.keyboard.press("Space");
    await expect(row).toContainText("Running · 3 agents");
    await expect(pause).toBeFocused();

    // The agent at work starts its next attempt; the failed one offers no Restart.
    const audit = row.getByRole("list", { name: "Agents in Audit" });
    await expect(
      audit.getByRole("listitem", { name: "src/routes/users.ts" }).getByRole("button", {
        name: /^Restart/,
      }),
    ).toHaveCount(0);
    await audit.getByRole("button", { name: "Restart src/routes/admin.ts" }).focus();
    await page.keyboard.press("Enter");
    await expect(audit.getByRole("listitem", { name: "src/routes/admin.ts" })).toContainText(
      "Running · attempt 2, restarted by you",
    );

    // Save: the dialog opens on the name, which Enter saves.
    const save = row.getByRole("button", { name: "Save the workflow audit-routes…" });
    await save.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Save the workflow “audit-routes”" });
    await expect(dialog).toBeVisible();
    const field = dialog.getByRole("textbox", { name: "Name" });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("audit-routes");
    await expect(dialog.getByRole("radio", { name: /This project/ })).toBeChecked();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(name);
    await expect(dialog).toContainText(`Runs as /${name}`);
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByText(
        `Saved the workflow to .dawg/workflows/${name}.js. Run it again with /${name}.`,
      ),
    ).toBeVisible();
    await expect(save).toBeFocused();

    // The same name again asks first, on Back; Replace writes over it.
    await page.keyboard.press("Enter");
    await expect(field).toBeFocused();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(name);
    await page.keyboard.press("Enter");
    const ask = page.getByRole("dialog", { name: `Replace the saved workflow “${name}”?` });
    await expect(ask).toBeVisible();
    await expect(ask).toContainText(`.dawg/workflows/${name}.js`);
    await expect(ask.getByRole("button", { name: "Back" })).toBeFocused();
    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, `replace-${theme}.png`) });
    await page.keyboard.press("Tab");
    await expect(ask.getByRole("button", { name: "Replace" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(ask).toHaveCount(0);

    // The saved workflow is a command of this session now: the / menu lists it.
    await composer().fill(`/${name}`);
    const menu = page.getByRole("listbox", { name: "Commands" });
    await expect(menu.getByRole("option", { name: new RegExp(`^/${name}`) })).toBeVisible();
    await composer().fill("");
    await page.screenshot({ path: path.join(shotDir, `tasks-${theme}.png`) });
    expect(pageErrors).toEqual([]);
  });
}
