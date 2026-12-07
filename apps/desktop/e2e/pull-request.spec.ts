/**
 * Round 6: a session's pull request in its header, end to end on the real engine. The session's
 * folder is a git repository with a GitHub `origin`; a fake `gh` first on the PATH answers for
 * the branch's pull request and a failing job's log, so the real gh is never run and nothing
 * leaves the machine. The model is the scripted mock model server (as real-engine.spec.ts).
 *
 * The header shows the number and the failing check; "Send log to agent" puts the log into the
 * composer as an attachment, nothing goes until the person sends, and what the model gets has
 * the token in the log taken out.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

/** Made up, in the shape a real one has; joined here so no key-shaped text sits in the file. */
const TOKEN = ["ghp_", "E2EFAKETOKEN0123456789ABCDEFGHIJKLMN"].join("");
const FAILURE = "Expected 0.33, got 0.3";
const REPLY = "The split rounds too early; I will fix the rounding.";
const LEAKED = "The token reached the model.";

/** The branch's pull request, in the shape `gh pr view --json …` prints. */
const PULL_REQUEST = {
  number: 12,
  title: "Fix the split view",
  url: "https://github.com/me/tally/pull/12",
  state: "OPEN",
  isDraft: false,
  reviewDecision: "REVIEW_REQUIRED",
  headRefName: "fix-split",
  baseRefName: "main",
  statusCheckRollup: [
    {
      __typename: "CheckRun",
      name: "test",
      status: "COMPLETED",
      conclusion: "FAILURE",
      detailsUrl: "https://github.com/me/tally/actions/runs/123/job/456",
      workflowName: "CI",
      startedAt: "2026-12-01T10:00:00Z",
    },
    // A commit status anyone who can post one sets, naming another host: no log is offered.
    {
      __typename: "StatusContext",
      context: "ci/forged",
      state: "FAILURE",
      targetUrl: "https://attacker.example/me/tally/actions/runs/1/job/2",
    },
    {
      __typename: "CheckRun",
      name: "lint",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      detailsUrl: "https://github.com/me/tally/actions/runs/123/job/457",
      workflowName: "CI",
      startedAt: "2026-12-01T10:00:00Z",
    },
  ],
};

/** The failed job's log, as `gh run view --log-failed` prints it: job, step, time and line. */
const LOG = [
  "##[group]Run pnpm test",
  "pnpm test",
  "##[endgroup]",
  "FAIL src/split.test.ts > splits three ways",
  FAILURE,
  `GITHUB_TOKEN=${TOKEN}`,
  "##[error]Process completed with exit code 1.",
]
  .map((line, i) => `test\tRun tests\t2026-12-01T10:00:0${i}.1234567Z ${line}`)
  .join("\n");

/** Records each call's arguments (a line each, a blank line after) and answers by them. */
const FAKE_GH = `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE_GH_DIR/calls"; done
echo >> "$FAKE_GH_DIR/calls"
case "$1 $2" in
  "pr view") cat "$FAKE_GH_DIR/pr.json" ;;
  "run view") cat "$FAKE_GH_DIR/log.txt" ;;
  *) echo "fake gh: unexpected call" >&2; exit 1 ;;
esac
`;

/** Title first; then a reply that says whether the token reached the model, or the log did. */
const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  replies: [{ text: "No log came with this message." }],
  lanes: {
    title: { match: { system: "short title" }, replies: [{ text: "Fixing the split" }] },
    leaked: { match: { bodyIncludes: TOKEN }, replies: [{ text: LEAKED }] },
    log: { match: { bodyIncludes: FAILURE }, replies: [{ text: REPLY }] },
  },
};

let root: string;
let project: string;
let ghDir: string;
let mock: ChildProcess | null = null;
let app: ElectronApplication | null = null;
let page: Page;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

/** Starts the mock model server and resolves with its OpenAI root (`http://127.0.0.1:n/v1`). */
async function startMockServer(scriptFile: string): Promise<string> {
  const child = spawn(process.execPath, [mockCli, "--script", scriptFile, "--port", "0"], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  mock = child;
  createInterface({ input: child.stderr as NodeJS.ReadableStream }).on("line", (line) =>
    process.stdout.write(`[mock-model] ${line}\n`),
  );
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

/** gh's calls so far, each as its list of arguments. */
async function ghCalls(): Promise<string[][]> {
  const text = await readFile(path.join(ghDir, "calls"), "utf8").catch(() => "");
  return text
    .split("\n\n")
    .filter((call) => call.trim() !== "")
    .map((call) => call.split("\n").filter((arg) => arg !== ""));
}

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-pr-"));
  project = path.join(root, "tally");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  ghDir = path.join(root, "gh");
  await Promise.all([mkdir(project), mkdir(home), mkdir(bin), mkdir(ghDir)]);
  await writeFile(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  await writeFile(path.join(ghDir, "pr.json"), JSON.stringify(PULL_REQUEST));
  await writeFile(path.join(ghDir, "log.txt"), `${LOG}\n`);
  await writeFile(path.join(project, "README.md"), "# tally\n");

  // A repository on the pull request's branch, with a GitHub origin; git sees no one's config.
  const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, env: gitEnv });
  git("-c", "init.defaultBranch=main", "init", "-q");
  git("checkout", "-q", "-b", "fix-split");
  git("remote", "add", "origin", "https://github.com/me/tally.git");

  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(GH_|GITHUB_)/.test(key)) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL; // Always the built page, even when run from a dev shell.
  delete env.DAWG_ENGINE; // The real engine.
  delete env.DAWG_MOCK_SPEED;
  env.DAWG_HOME = path.join(root, "data");
  env.HOME = home;
  env.GIT_CONFIG_NOSYSTEM = "1";
  // The fake gh comes before any real one.
  env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  env.FAKE_GH_DIR = ghDir;
  env.DAWG_TEST_SERVER_URL = serverUrl;

  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  app.process().stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, project);
  // The header looks up only while the window has focus, which a test window may not have.
  await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event("focus"));
  });
});

test.afterAll(async () => {
  await app?.close();
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
  if (pageErrors.length > 0) console.log(`Errors in the page:\n${pageErrors.join("\n")}`);
});

const header = () => page.getByRole("button", { name: /^Pull request #12/ });
const composer = () => page.getByRole("textbox", { name: "Message to dawg" });
const transcript = () => page.getByRole("log", { name: "Transcript" });

test("the header shows the branch's pull request and its failing check", async () => {
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  // A repository offers a worktree first; this session works in the folder itself.
  const start = page.getByRole("dialog", { name: "New session in tally" });
  await start.getByRole("button", { name: /^Start session/ }).click();
  await expect(composer()).toBeVisible();
  await expect(header()).toBeVisible();
  await expect(header()).toHaveAccessibleName(
    "Pull request #12, open, checks 2 failing, review required",
  );
  await expect(header()).toContainText("2 failing");

  // gh ran only for the lookup, with its own arguments.
  const calls = await ghCalls();
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) expect(call.slice(0, 3)).toEqual(["pr", "view", "--json"]);
});

test("a failing check's log goes into the composer, and to the model only when sent", async () => {
  await header().click();
  const popover = page.getByRole("dialog", { name: /Fix the split view/ });
  await expect(popover.getByRole("list", { name: "Checks" }).getByRole("listitem")).toHaveCount(3);
  // Only the failing job of the pull request's own repository offers its log.
  await expect(popover.getByRole("button", { name: /^Send log to agent/ })).toHaveCount(1);
  await popover.getByRole("button", { name: "Send log to agent: test" }).click();

  const attached = page
    .getByRole("region", { name: "Composer" })
    .getByRole("list", { name: "Attached CI logs" });
  await expect(attached).toContainText("CI log · test (CI) on pull request #12");
  await expect(composer()).toHaveValue(
    "This check failed on the pull request. Find the cause and fix it.",
  );
  await expect(composer()).toBeFocused();
  // The log came from the failed job, read only by ids taken from its page's address.
  const calls = await ghCalls();
  expect(calls.at(-1)).toEqual([
    "run",
    "view",
    "123",
    "--job",
    "456",
    "--log-failed",
    "--repo=github.com/me/tally",
  ]);
  // The person can read what would be sent: the token is already out.
  await page
    .getByRole("button", { name: "Show the CI log of test (CI) on pull request #12" })
    .click();
  const preview = page.getByRole("region", { name: "CI log of test (CI) on pull request #12" });
  await expect(preview).toContainText(FAILURE);
  await expect(preview).toContainText("GITHUB_TOKEN=[redacted]");
  await expect(preview).not.toContainText(TOKEN);
  await expect(preview).toContainText("look before you send");
  // Nothing has gone to the agent yet.
  await expect(transcript().getByText(FAILURE)).toHaveCount(0);

  await composer().press("Enter");
  // The message shows the log as a chip, not as text; the model got the log without the token.
  await expect(transcript().getByRole("list", { name: "Attached CI logs" })).toContainText(
    "test (CI) on pull request #12",
  );
  await expect(transcript().getByText(REPLY)).toBeVisible();
  await expect(transcript().getByText(LEAKED)).toHaveCount(0);
  await expect(attached).toHaveCount(0);
});
