/**
 * Round 6: a session's pull request in its header, end to end on the real engine. The session's
 * folder is a git repository with a GitHub `origin`; a fake `gh` first on the PATH answers for
 * the branch's pull request and a failing job's log, so the real gh is never run and nothing
 * leaves the machine. The model is the scripted mock model server (as real-engine.spec.ts).
 *
 * The header shows the number and the failing check; "Send log to agent" puts the log into the
 * composer as an attachment, nothing goes until the person sends, and what the model gets has
 * the token in the log taken out.
 *
 * Round 8: a second project with a gitlab.com `origin`, answered by a fake `glab` beside the fake
 * gh: the header shows its merge request as "!7", its pipeline's jobs as checks, and a failed
 * job's log goes into the composer the same way, in both themes.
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
import type { PreloadApi } from "../src/shared/bridge.ts";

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

/** Round 8: the merge request, as `glab mr view --output json` prints GitLab's object. */
const MERGE_REQUEST = {
  iid: 7,
  project_id: 42,
  title: "Fix the ledger totals",
  web_url: "https://gitlab.com/group/ledger/-/merge_requests/7",
  state: "opened",
  draft: false,
  source_branch: "fix-ledger",
  target_branch: "main",
  detailed_merge_status: "mergeable",
  head_pipeline: {
    id: 900,
    project_id: 42,
    status: "failed",
    web_url: "https://gitlab.com/group/ledger/-/pipelines/900",
  },
};

/** The pipeline's jobs, as `glab api projects/42/pipelines/900/jobs` prints them. */
const JOBS = [
  { id: 11, name: "build", stage: "build", status: "success", web_url: null },
  { id: 12, name: "unit", stage: "test", status: "failed", web_url: null },
  { id: 13, name: "lint", stage: "test", status: "running", web_url: null },
];

/** Made up, in the shape a real one has; joined here so no key-shaped text sits in the file. */
const GITLAB_TOKEN = ["glpat-", "E2EFAKETOKEN0123456789"].join("");
const JOB_FAILURE = "Expected 120, got 12";

/** The failed job's log, as GitLab's trace endpoint gives it: sections, colour and all. */
const TRACE = [
  "\u001b[0KRunning with gitlab-runner 17.0.0",
  'section_start:1700000000:step_script\r\u001b[0K\u001b[36;1mExecuting "step_script" stage of the job script\u001b[0;m',
  "$ pnpm test",
  `export GITLAB_TOKEN=${GITLAB_TOKEN}`,
  JOB_FAILURE,
  "section_end:1700000001:step_script\r\u001b[0K",
  "\u001b[31;1mERROR: Job failed: exit code 1\u001b[0;m",
].join("\n");

/** Records each call's arguments, like the fake gh, and answers by them. */
const FAKE_GLAB = `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE_GLAB_DIR/calls"; done
echo >> "$FAKE_GLAB_DIR/calls"
case "$1 $2" in
  "mr view") cat "$FAKE_GLAB_DIR/mr.json" ;;
  "api projects/42/pipelines/900/jobs?per_page=100") cat "$FAKE_GLAB_DIR/jobs.json" ;;
  "api projects/42/jobs/12/trace") cat "$FAKE_GLAB_DIR/trace.txt" ;;
  *) echo "fake glab: unexpected call" >&2; exit 1 ;;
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
let glabDir: string;
let ledger: string;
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
async function ghCalls(dir = ghDir): Promise<string[][]> {
  const text = await readFile(path.join(dir, "calls"), "utf8").catch(() => "");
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
  glabDir = path.join(root, "glab");
  ledger = path.join(root, "ledger");
  await Promise.all([mkdir(project), mkdir(home), mkdir(bin), mkdir(ghDir), mkdir(glabDir)]);
  await mkdir(ledger);
  await writeFile(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  await writeFile(path.join(bin, "glab"), FAKE_GLAB, { mode: 0o755 });
  await writeFile(path.join(glabDir, "mr.json"), JSON.stringify(MERGE_REQUEST));
  await writeFile(path.join(glabDir, "jobs.json"), JSON.stringify(JOBS));
  await writeFile(path.join(glabDir, "trace.txt"), `${TRACE}\n`);
  await writeFile(path.join(ledger, "README.md"), "# ledger\n");
  await writeFile(path.join(ghDir, "pr.json"), JSON.stringify(PULL_REQUEST));
  await writeFile(path.join(ghDir, "log.txt"), `${LOG}\n`);
  await writeFile(path.join(project, "README.md"), "# tally\n");

  // A repository on the pull request's branch, with a GitHub origin; git sees no one's config.
  const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, env: gitEnv });
  git("-c", "init.defaultBranch=main", "init", "-q");
  git("checkout", "-q", "-b", "fix-split");
  git("remote", "add", "origin", "https://github.com/me/tally.git");
  // Round 8: a second repository, its origin on gitlab.com.
  const inLedger = (...args: string[]) => execFileSync("git", args, { cwd: ledger, env: gitEnv });
  inLedger("-c", "init.defaultBranch=main", "init", "-q");
  inLedger("checkout", "-q", "-b", "fix-ledger");
  inLedger("remote", "add", "origin", "https://gitlab.com/group/ledger.git");

  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(GH_|GITHUB_|GITLAB_|GLAB_)/.test(key)) env[key] = value;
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
  env.FAKE_GLAB_DIR = glabDir;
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

// ---------------------------------------------------------------------------------------------
// Round 8: a GitLab merge request
// ---------------------------------------------------------------------------------------------

const mrHeader = () => page.getByRole("button", { name: /^Merge request !7/ });

test("a GitLab project's header shows its merge request and the pipeline's jobs", async () => {
  await app?.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, ledger);
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  const start = page.getByRole("dialog", { name: "New session in ledger" });
  await start.getByRole("button", { name: /^Start session/ }).click();
  await expect(mrHeader()).toBeVisible();
  await expect(mrHeader()).toHaveAccessibleName(
    "Merge request !7, open, checks 1 failing, 1 pending, mergeable",
  );
  await expect(mrHeader()).toContainText("!7");

  // glab ran with its own words and numeric ids only; gh was never asked about this project.
  const calls = await ghCalls(glabDir);
  expect(calls[0]).toEqual(["mr", "view", "--output", "json"]);
  expect(calls).toContainEqual([
    "api",
    "projects/42/pipelines/900/jobs?per_page=100",
    "--hostname=gitlab.com",
  ]);
  // gh was asked only for tally's pull request: its lookups and its job's log.
  for (const call of await ghCalls())
    expect([
      ["pr", "view"],
      ["run", "view"],
    ]).toContainEqual(call.slice(0, 2));
});

test("a failed job's log goes into the composer, with the token out", async () => {
  await mrHeader().click();
  const popover = page.getByRole("dialog", { name: /Fix the ledger totals/ });
  await expect(popover.getByRole("list", { name: "Checks" }).getByRole("listitem")).toHaveCount(3);
  await expect(popover.getByRole("button", { name: "Open on GitLab" })).toBeVisible();
  // The running job offers what it printed so far.
  await expect(
    popover.getByRole("button", { name: "Send log so far to agent: lint" }),
  ).toBeVisible();
  await popover.getByRole("button", { name: "Send log to agent: unit" }).click();

  const attached = page
    .getByRole("region", { name: "Composer" })
    .getByRole("list", { name: "Attached CI logs" });
  await expect(attached).toContainText("CI log · unit (test) on merge request !7");
  await expect(composer()).toHaveValue(
    "This job failed on the merge request. Find the cause and fix it.",
  );
  expect((await ghCalls(glabDir)).at(-1)).toEqual([
    "api",
    "projects/42/jobs/12/trace",
    "--hostname=gitlab.com",
  ]);
  await page
    .getByRole("button", { name: "Show the CI log of unit (test) on merge request !7" })
    .click();
  const preview = page.getByRole("region", { name: "CI log of unit (test) on merge request !7" });
  await expect(preview).toContainText(JOB_FAILURE);
  await expect(preview).toContainText('== Executing "step_script" stage of the job script ==');
  await expect(preview).toContainText("GITLAB_TOKEN=[redacted]");
  await expect(preview).not.toContainText(GITLAB_TOKEN);
  await expect(transcript().getByText(JOB_FAILURE)).toHaveCount(0);
  // Take it off again: nothing is sent in this spec.
  await page
    .getByRole("button", { name: "Remove the CI log of unit (test) on merge request !7" })
    .click();
  await expect(attached).toHaveCount(0);
});

for (const theme of ["dark", "light"] as const) {
  test(`the merge request's header and popover in ${theme}`, async () => {
    await page.evaluate(
      (appearance) =>
        (window as Window & { dawgPreload?: PreloadApi }).dawgPreload?.settings.update({
          appearance,
        }),
      theme,
    );
    // As app.spec.ts: should the shell not follow at once, set the theme the setting names.
    const followed = await page
      .waitForFunction((value) => document.documentElement.dataset.theme === value, theme, {
        timeout: 3_000,
      })
      .then(() => true)
      .catch(() => false);
    if (!followed) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
    }
    await expect(mrHeader()).toBeVisible();
    await mrHeader().click();
    const popover = page.getByRole("dialog", { name: /Fix the ledger totals/ });
    await expect(popover).toBeVisible();
    // The text reads against its own background in this theme.
    const colours = await popover.evaluate((element) => {
      const style = getComputedStyle(element);
      return { text: style.color, background: style.backgroundColor };
    });
    expect(colours.text).not.toBe(colours.background);
    await test.info().attach(`merge-request-${theme}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
  });
}
