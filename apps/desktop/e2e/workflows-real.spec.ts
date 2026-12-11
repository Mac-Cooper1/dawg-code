/**
 * Round 8 review: a workflow on the real engine, end to end, with the scripted mock model server
 * (as in subagents.spec.ts). The interpreter runs on its worker thread, as in the built app.
 *
 * - The person asks for a workflow; the parent's lane answers with a `Workflow` call whose script
 *   has a comment ended by U+2028, which JavaScript takes for a line break, and code after it.
 * - The permission card's script view shows that code on a line of its own, the break written
 *   out, as the interpreter runs it. The person allows it once.
 * - The run's one agent has a lane of its own, matched on the agent's system prompt and task.
 * - The run ends; the Tasks pane shows it done, with the message the code after the break logged
 *   (so the worker ran it) and the description's zero-width space written out.
 * - The idle parent is woken with the run's result, and answers.
 *
 * HOME and DAWG_HOME are temporary folders.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");

const PROMPT = "Run the e2e workflow";
const TASK = "Count the files for the e2e test";
/** In a workflow agent's system prompt only. */
const WORKER = "You are a general-purpose agent";
const AGENT_ANSWER = "There are 3 files.";
const STARTED = "Started the workflow.";
const WOKEN = "The workflow counted 3 files.";

/** The comment ends at U+2028 for the interpreter, so the log() after it runs. */
const SCRIPT = [
  "export const meta = { name: 'count-files', description: 'Counts\\u200b the files.', phases: ['Count'] }",
  "// counts only\u2028log('after the break')",
  "phase('Count')",
  `const counted = await agent('${TASK}')`,
  "return counted",
  "",
].join("\n");

/**
 * Lanes are tried in order: the title; the run's agent; the parent woken when the run ends (its
 * last message names the run); the person's prompt, which calls Workflow and then says so.
 */
const MODEL_SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  replies: [],
  lanes: {
    title: {
      match: { system: "short title" },
      replies: [{ text: "Counting files" }, { text: "Counting files" }],
    },
    agent: { match: { system: WORKER, lastUser: TASK }, replies: [{ text: AGENT_ANSWER }] },
    woken: { match: { lastUser: "Workflow wf-" }, replies: [{ text: WOKEN }] },
    ask: {
      match: { lastUser: PROMPT },
      replies: [
        { toolCalls: [{ id: "call_workflow", name: "Workflow", arguments: { script: SCRIPT } }] },
        { text: STARTED },
      ],
    },
  },
};

let root: string;
let project: string;
let mock: ChildProcess | null = null;
/** Requests the mock server logged (`--verbose`): which lane answered each. */
const served: { path: string; lane?: string }[] = [];
let app: ElectronApplication | null = null;
let page: Page;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

async function startMockServer(scriptFile: string): Promise<string> {
  const child = spawn(
    process.execPath,
    [mockCli, "--script", scriptFile, "--port", "0", "--verbose"],
    { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  mock = child;
  createInterface({ input: child.stderr as NodeJS.ReadableStream }).on("line", (line) => {
    try {
      const entry = JSON.parse(line) as { event?: string; path?: string; lane?: string };
      if (entry.event === "request" && entry.path !== undefined) {
        served.push({
          path: entry.path,
          ...(entry.lane === undefined ? {} : { lane: entry.lane }),
        });
        return;
      }
    } catch {
      // Not a request line.
    }
    process.stdout.write(`[mock-model] ${line}\n`);
  });
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The mock model server did not start")),
      15_000,
    );
    child.once("exit", (code) => reject(new Error(`The mock model server exited (${code})`)));
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).once("line", (line) => {
      clearTimeout(timer);
      const listening = JSON.parse(line) as { event: string; baseUrl: string };
      if (listening.event === "listening") resolve(listening.baseUrl);
      else reject(new Error(`Unexpected first line from the mock model server: ${line}`));
    });
  });
}

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-workflows-real-"));
  project = path.join(root, "tally");
  const home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, "README.md"), "# Tally\n");
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(MODEL_SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE; // The real engine.
  delete env.DAWG_MOCK_SPEED;
  delete env.DAWG_DISABLE_WORKFLOWS;
  env.DAWG_HOME = path.join(root, "data");
  // A home of its own, so the person's settings and saved workflows stay out of the test.
  env.HOME = home;
  env.DAWG_TEST_SERVER_URL = serverUrl;

  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  app.process().stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  // The folder picker answers with the project instead of opening.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, project);
});

test.afterAll(async () => {
  await app?.close();
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
  if (pageErrors.length > 0) console.log(`Errors in the page:\n${pageErrors.join("\n")}`);
});

const transcript = () => page.getByRole("log", { name: "Transcript" });
const composer = () => page.getByRole("textbox", { name: "Message to dawg" });
const paneButtons = () => page.getByRole("navigation", { name: "Side panes" });
const dock = () => page.getByRole("complementary", { name: "Side panes" });
const lanes = () => served.filter((r) => r.path === "/v1/chat/completions").map((r) => r.lane);

test("a workflow runs on the interpreter's thread as its script view shows it", async () => {
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  await expect(composer()).toBeVisible();
  await composer().fill(PROMPT);
  await composer().press("Enter");

  // The card shows the plan; the script view writes the break out and starts a line after it.
  const card = page.getByRole("region", { name: /^Permission needed/ });
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText("count-files");
  await expect(card).toContainText("Counts\\u{200b} the files.");
  await card.getByRole("button", { name: /^View script/ }).click();
  const view = card.getByRole("region", { name: /^Script of count-files/ });
  const shown = (await view.textContent()) ?? "";
  expect(shown.split("\n")).toEqual(
    expect.arrayContaining(["// counts only\\u{2028}", "log('after the break')"]),
  );
  expect(shown).not.toContain("\u2028");
  await card.getByRole("button", { name: /^Allow once/, disabled: false }).click();

  // The call returns at once; the run's agent answers; the parent is woken with the result.
  await expect(transcript().getByText(STARTED)).toBeVisible({ timeout: 30_000 });
  await expect(transcript().getByText(WOKEN)).toBeVisible({ timeout: 60_000 });
  await expect.poll(lanes).toEqual(expect.arrayContaining(["ask", "agent", "woken"]));

  // Tasks: the run done, the message logged after the break, the zero-width space written out.
  if (!(await dock().isVisible())) {
    await paneButtons()
      .getByRole("button", { name: /^Tasks/ })
      .click();
  } else {
    await dock()
      .getByRole("tab", { name: /^Tasks/ })
      .click();
  }
  const row = dock()
    .getByRole("list", { name: "Workflows" })
    .getByRole("listitem", { name: "Workflow count-files" });
  await expect(row).toContainText(/Done · 1 agent/);
  await expect(row).toContainText("Counts\\u{200b} the files.");
  await expect(row.getByRole("list", { name: "Messages from count-files" })).toContainText(
    "after the break",
  );
  await expect(row).toContainText(AGENT_ANSWER);
  expect(pageErrors).toEqual([]);
});
