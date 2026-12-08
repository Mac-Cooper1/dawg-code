/**
 * Scheduled prompts, loops and monitors (Phase 5, round 6), end to end on the mock engine
 * (src/mock-engine/schedules.ts), played at once.
 *
 * - `/loop 5m check the deploy` runs the prompt, lists the loop in the Tasks pane with its next
 *   run and a line saying it runs only while dawg is open, and the loop's next run shows in the
 *   transcript as a scheduled prompt, not as the person's message. Cancel, once confirmed, takes
 *   it off the list.
 * - A prompt to watch the build starts a monitor: the Tasks pane marks it with its deadline, and
 *   the lines it printed show in the transcript under the monitor's name.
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
  root = await mkdtemp(path.join(tmpdir(), "dawg-schedules-"));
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

test("/loop: listed in Tasks, runs as a scheduled prompt, and Cancel takes it off", async () => {
  await sidebar().getByRole("button", { name: "New session in tally" }).click();
  // The newest session opens at startup, so a message box shows before this one is made: type
  // only once the new session's own heading is up.
  await expect(page.getByRole("heading", { level: 1, name: "New session" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(composer()).toBeVisible();
  await composer().fill("/loop 5m check the deploy");
  await composer().press("Enter");

  // The loop's next run, drawn as scheduled: not the person's message.
  const run = transcript().getByRole("article", { name: "Loop, every 5 minutes" });
  await expect(run).toBeVisible({ timeout: 15_000 });
  await expect(run).toContainText("check the deploy");
  await expect(transcript().getByText(/A scheduled run of loop/)).toBeVisible();

  await showTasks();
  const list = dock().getByRole("list", { name: "Scheduled prompts and loops" });
  const row = list.getByRole("listitem", { name: "Loop: check the deploy" });
  await expect(row).toBeVisible();
  await expect(row).toContainText(/every 5 minutes · next run \d\d:\d\d · ran once/);
  await expect(dock().getByText(/run only while dawg is open/)).toBeVisible();

  await row.getByRole("button", { name: /^Cancel loop / }).click();
  const confirm = page.getByRole("alertdialog", { name: "Cancel “check the deploy”?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel the loop" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(dock().getByRole("heading", { name: "Scheduled prompts and loops" })).toHaveCount(0);
});

test("a monitor: marked in Tasks with its deadline, its lines in the transcript", async () => {
  await composer().fill("Watch the build log and fix what breaks");
  await composer().press("Enter");

  const lines = transcript().getByRole("region", { name: "Monitor · build log · 2 new lines" });
  await expect(lines).toBeVisible({ timeout: 15_000 });
  await expect(lines).toContainText("error TS2322");
  await expect(
    transcript().getByText(/a string is passed where a number is expected/),
  ).toBeVisible();

  await showTasks();
  const monitor = dock().getByRole("listitem", { name: /^tail -F build\.log/ });
  await expect(monitor).toContainText(/Monitor · stops at \d\d:\d\d · build log/);
  await monitor.getByRole("button", { name: /^Stop / }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Stop the command" }).click();
  await expect(monitor.getByRole("button", { name: /^Stop / })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
