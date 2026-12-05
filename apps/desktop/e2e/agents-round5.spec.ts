/**
 * Phase 4, round 5, end to end on the real engine with the scripted mock model server (as in
 * subagents.spec.ts). The project is a git repository, so New session opens its dialog.
 *
 * - An agent as the main session: the person's own `reviewer` agent is chosen in the New session
 *   dialog. The title bar names it, and its initialPrompt runs as the first turn, answered by a
 *   lane that matches the agent's prompt and the initialPrompt together.
 * - Typing into a stopped agent's transcript: a session's `Agent` call starts the `worker` agent
 *   in the background, where its request stalls. The person stops it from Tasks, opens its
 *   transcript and sends it a message; it goes on with that message, finishes, and the idle
 *   session wakes to hear of it.
 *
 * Git runs with the test's own HOME and without the system config, so the person's git settings
 * are never read.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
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

/** In each agent's own prompt only, so a lane matching it answers that agent's requests. */
const REVIEWER_MARKER = "REVIEWER-MARKER";
const WORKER_MARKER = "WORKER-MARKER";
const INITIAL = "INITIAL-MARKER Review the README first";
const REVIEW_ANSWER = "REVIEW-DONE: the README reads well.";

const WORKER_PROMPT = "WORKER-PROMPT Start the worker on the TODOs";
const DESCRIPTION = "Count the TODOs";
const PARENT_WENT_ON = "PARENT-WENT-ON: the worker runs in the background.";
const FOLLOW_UP = "PERSON-FOLLOW-UP List them by file";
const WORKER_RESUMED = "WORKER-RESUMED: three TODOs, listed by file.";
const PARENT_HEARD = "PARENT-HEARD: the worker counted three TODOs.";
/** In the note the session gets once an agent the person sent a message to finishes. */
const FROM_PERSON_NOTE = "which the user sent a message to";

/** Lanes are tried in order: titles, then each agent's, then the sessions'. */
const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  replies: [],
  lanes: {
    title: {
      match: { system: "short title" },
      replies: [{ text: "Review" }, { text: "Worker" }, { text: "Third" }, { text: "Fourth" }],
    },
    reviewer: {
      match: { system: REVIEWER_MARKER, lastUser: "INITIAL-MARKER" },
      replies: [{ text: REVIEW_ANSWER }],
    },
    resumed: {
      match: { system: WORKER_MARKER, lastUser: "PERSON-FOLLOW-UP" },
      replies: [{ text: WORKER_RESUMED }],
    },
    // The worker's first request never ends, so it is still running when the person stops it.
    worker: {
      match: { system: WORKER_MARKER },
      replies: [{ text: "Counting the TODOs", fault: { type: "stall", afterEvents: 1 } }],
    },
    woke: { match: { bodyIncludes: FROM_PERSON_NOTE }, replies: [{ text: PARENT_HEARD }] },
    ask: {
      match: { lastUser: "WORKER-PROMPT" },
      replies: [
        {
          toolCalls: [
            {
              id: "call_worker",
              name: "Agent",
              arguments: {
                description: DESCRIPTION,
                prompt: "Count the TODO comments in this project",
                subagent_type: "worker",
              },
            },
          ],
        },
        { text: PARENT_WENT_ON },
      ],
    },
  },
};

let root: string;
let project: string;
let home: string;
let env: Record<string, string>;
let mock: ChildProcess | null = null;
/** Requests the mock server logged (`--verbose`): which lane answered each. */
const served: { path: string; lane?: string }[] = [];
let app: ElectronApplication | null = null;
let page: Page;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

/** Git with the test's HOME and no system config: the person's settings stay out. */
function git(...args: string[]): string {
  return execFileSync("git", ["-C", project, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
}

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

async function put(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-agents-r5-"));
  project = path.join(root, "tally");
  home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  await put(path.join(project, "README.md"), "# Tally\n\nTODO: say what it does.\n");
  git("init", "-q", "-b", "main");
  git("config", "user.name", "dawg e2e");
  git("config", "user.email", "e2e@example.invalid");
  git("add", ".");
  git("commit", "-q", "-m", "Start");

  // The person's own agents (`~/.dawg/agents`), which need no approval.
  const agents = path.join(home, ".dawg", "agents");
  await put(
    path.join(agents, "reviewer.md"),
    `---\nname: reviewer\ndescription: Reviews the latest change\ntools: Read, Grep\ninitialPrompt: ${INITIAL}\n---\n${REVIEWER_MARKER} You review the project's latest change and say what to fix.\n`,
  );
  await put(
    path.join(agents, "worker.md"),
    `---\nname: worker\ndescription: Counts things in the project\ntools: Read, Grep\nbackground: true\n---\n${WORKER_MARKER} You count things in the project and report the numbers.\n`,
  );

  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE; // The real engine.
  delete env.DAWG_MOCK_SPEED;
  env.DAWG_HOME = path.join(root, "data");
  // A home of its own, so the person's agents, settings and git config stay out of the test.
  env.HOME = home;
  env.GIT_CONFIG_NOSYSTEM = "1";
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
const dialog = () => page.getByRole("dialog");
const alert = () => page.getByRole("alertdialog");
const paneButtons = () => page.getByRole("navigation", { name: "Side panes" });
const dock = () => page.getByRole("complementary", { name: "Side panes" });
const lanes = () => served.filter((r) => r.path === "/v1/chat/completions").map((r) => r.lane);
const WORKER_TITLE = `worker agent: ${DESCRIPTION}`;

async function showTasks(): Promise<void> {
  if (await dock().isVisible()) {
    await dock()
      .getByRole("tab", { name: /^Tasks/ })
      .click();
  } else {
    await paneButtons()
      .getByRole("button", { name: /^Tasks/ })
      .click();
  }
  await expect(dock().getByRole("tab", { name: /^Tasks/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

test("a session chosen to run as an agent names it, and starts with its initialPrompt", async () => {
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  const agent = dialog().getByRole("combobox", { name: "Agent" });
  await expect(agent).toBeVisible();
  await expect(dialog()).toContainText("The session runs as dawg itself.");
  await agent.selectOption("reviewer");
  await expect(dialog()).toContainText("Reviews the latest change");
  await dialog()
    .getByRole("button", { name: /^Start session/ })
    .click();
  await expect(dialog()).toHaveCount(0);

  await expect(page.getByText("agent · reviewer")).toBeVisible();
  // Nobody typed anything: the agent's initialPrompt is the first turn.
  await expect(transcript().getByText(INITIAL)).toBeVisible({ timeout: 20_000 });
  await expect(transcript().getByText(REVIEW_ANSWER)).toBeVisible({ timeout: 30_000 });
  await expect.poll(lanes).toContain("reviewer");
  expect(pageErrors).toEqual([]);
});

test("a stopped agent goes on with the message the person types into its transcript", async () => {
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  await expect(dialog().getByRole("combobox", { name: "Agent" })).toHaveValue("");
  await dialog()
    .getByRole("button", { name: /^Start session/ })
    .click();
  await expect(dialog()).toHaveCount(0);
  await expect(page.getByText("agent · reviewer")).toHaveCount(0);

  await composer().fill(WORKER_PROMPT);
  await composer().press("Enter");
  // The worker runs in the background, so the session's turn ends while it works.
  await expect(transcript().getByText(PARENT_WENT_ON)).toBeVisible({ timeout: 30_000 });
  await expect.poll(lanes).toContain("worker");

  // Stopped from Tasks while its request hangs.
  await showTasks();
  const stop = dock().getByRole("button", { name: `Stop ${WORKER_TITLE}` });
  await expect(stop).toBeVisible({ timeout: 15_000 });
  await stop.click();
  await alert().getByRole("button", { name: "Stop the agent" }).click();
  await expect(dock().getByRole("button", { name: `Stop ${WORKER_TITLE}` })).toHaveCount(0, {
    timeout: 15_000,
  });

  // Its transcript takes a message, saying it was stopped.
  await dock()
    .getByRole("button", { name: `Open the transcript of ${WORKER_TITLE}` })
    .click();
  await expect(page.getByRole("heading", { level: 2, name: WORKER_TITLE })).toBeVisible();
  const form = page.getByRole("form", { name: "Message to the worker agent" });
  await expect(form).toContainText("You stopped it. A message lets it go on, in the background.");
  const field = form.getByRole("textbox", { name: "Message to the agent" });
  await field.fill(FOLLOW_UP);
  await field.press("Enter");

  // It goes on and finishes, in the transcript still shown.
  await expect(transcript().getByText(WORKER_RESUMED)).toBeVisible({ timeout: 30_000 });
  await expect.poll(lanes).toContain("resumed");
  await expect(
    page.getByRole("form", { name: "Message to the worker agent" }).getByRole("textbox"),
  ).toHaveValue("");

  // The idle session woke to hear of it.
  await page.getByRole("button", { name: /^Back to the session/ }).click();
  await expect(transcript().getByText(PARENT_HEARD)).toBeVisible({ timeout: 30_000 });
  expect(lanes()).toContain("woke");
  expect(pageErrors).toEqual([]);
});
