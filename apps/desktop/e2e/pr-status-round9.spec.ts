/**
 * Round 9: the pull request status and status line leftovers, end to end on the real engine.
 *
 * - A gitlab.com project whose merge request's pipeline has 150 jobs (two pages), a trigger job
 *   and the child pipeline it started, and approvals still missing: the header reads "review
 *   required", every job and the child pipeline's jobs are checks, and the child's failed job's
 *   log goes into the composer. A fake `glab` first on the PATH answers; nothing leaves the
 *   machine.
 * - The status line runs as soon as `~/.dawg/settings.json` is saved, before anything is sent.
 * - With `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` in that file, a GitHub project shows no
 *   pull request badge and gh is never run.
 *
 * The model is the scripted mock model server (as pull-request.spec.ts). Both themes.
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

const MERGE_REQUEST = {
  iid: 7,
  project_id: 42,
  title: "Fix the ledger totals",
  web_url: "https://gitlab.com/group/ledger/-/merge_requests/7",
  state: "opened",
  draft: false,
  source_branch: "fix-ledger",
  target_branch: "main",
  detailed_merge_status: "not_approved",
  head_pipeline: {
    id: 900,
    project_id: 42,
    status: "failed",
    web_url: "https://gitlab.com/group/ledger/-/pipelines/900",
  },
};

/** 150 passing jobs: a full first page of 100 and a second of 50. */
const JOBS = Array.from({ length: 150 }, (_, i) => ({
  id: 1000 + i,
  name: `shard ${i + 1}`,
  stage: "test",
  status: "success",
  web_url: null,
}));

const TRIGGERS = [
  {
    id: 3000,
    name: "deploy-child",
    stage: "deploy",
    status: "failed",
    downstream_pipeline: {
      id: 901,
      status: "failed",
      web_url: "https://gitlab.com/group/ledger/-/pipelines/901",
    },
  },
];

const CHILD_JOBS = [{ id: 3100, name: "smoke", stage: "verify", status: "failed", web_url: null }];

const APPROVALS = { approvals_required: 2, approvals_left: 1, approved: false, approved_by: [] };

const CHILD_FAILURE = "smoke: the ledger total is 12, expected 120";

/**
 * Records each call's arguments (a line each, a blank line after) and answers `glab api` from
 * files named after the endpoint (`/ ? & = %` as `_`); anything else is a 404.
 */
const FAKE_GLAB = `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE_GLAB_DIR/calls"; done
echo >> "$FAKE_GLAB_DIR/calls"
if [ "$1 $2" = "mr view" ]; then cat "$FAKE_GLAB_DIR/mr.json"; exit 0; fi
if [ "$1" = "api" ]; then
  name=$(printf '%s' "$2" | tr '/?&=%' '_____')
  [ -f "$FAKE_GLAB_DIR/api/$name" ] && { cat "$FAKE_GLAB_DIR/api/$name"; exit 0; }
  echo 'glab: 404 Not Found (HTTP 404)' >&2
  exit 1
fi
echo "fake glab: unexpected call" >&2
exit 1
`;

/** gh records its calls and says there is no pull request; it must not be run at all here. */
const FAKE_GH = `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE_GH_DIR/calls"; done
echo >> "$FAKE_GH_DIR/calls"
echo 'no pull requests found for branch "fix-split"' >&2
exit 1
`;

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  replies: [{ text: "Noted." }],
  lanes: { title: { match: { system: "short title" }, replies: [{ text: "Ledger" }] } },
};

let root: string;
let home: string;
let ledger: string;
let tally: string;
let ghDir: string;
let glabDir: string;
let mock: ChildProcess | null = null;
let app: ElectronApplication | null = null;
let page: Page;
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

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

/** A fake CLI's calls so far, each as its list of arguments. */
async function callsIn(dir: string): Promise<string[][]> {
  const text = await readFile(path.join(dir, "calls"), "utf8").catch(() => "");
  return text
    .split("\n\n")
    .filter((call) => call.trim() !== "")
    .map((call) => call.split("\n").filter((arg) => arg !== ""));
}

async function apiAnswer(endpoint: string, value: unknown): Promise<void> {
  await mkdir(path.join(glabDir, "api"), { recursive: true });
  const name = endpoint.replace(/[/?&=%]/g, "_");
  const body = typeof value === "string" ? value : JSON.stringify(value);
  await writeFile(path.join(glabDir, "api", name), body);
}

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-pr9-"));
  home = path.join(root, "home");
  const bin = path.join(root, "bin");
  ghDir = path.join(root, "gh");
  glabDir = path.join(root, "glab");
  ledger = path.join(root, "ledger");
  tally = path.join(root, "tally");
  for (const dir of [home, bin, ghDir, glabDir, ledger, tally]) await mkdir(dir);
  await writeFile(path.join(bin, "glab"), FAKE_GLAB, { mode: 0o755 });
  await writeFile(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  await writeFile(path.join(glabDir, "mr.json"), JSON.stringify(MERGE_REQUEST));
  await apiAnswer("projects/42/pipelines/900/jobs?per_page=100", JOBS.slice(0, 100));
  await apiAnswer("projects/42/pipelines/900/jobs?per_page=100&page=2", JOBS.slice(100));
  await apiAnswer("projects/42/pipelines/900/trigger_jobs?per_page=100", TRIGGERS);
  await apiAnswer("projects/42/pipelines/901/jobs?per_page=100", CHILD_JOBS);
  await apiAnswer("projects/42/merge_requests/7/approvals", APPROVALS);
  await apiAnswer("projects/42/jobs/3100/trace", `$ pnpm smoke\n${CHILD_FAILURE}\n`);

  const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const repository = (dir: string, branch: string, origin: string) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: gitEnv });
    git("-c", "init.defaultBranch=main", "init", "-q");
    git("checkout", "-q", "-b", branch);
    git("remote", "add", "origin", origin);
  };
  await writeFile(path.join(ledger, "README.md"), "# ledger\n");
  await writeFile(path.join(tally, "README.md"), "# tally\n");
  repository(ledger, "fix-ledger", "https://gitlab.com/group/ledger.git");
  repository(tally, "fix-split", "https://github.com/me/tally.git");

  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(GH_|GITHUB_|GITLAB_|GLAB_|CLAUDE_CODE_)/.test(key)) {
      env[key] = value;
    }
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE;
  delete env.DAWG_MOCK_SPEED;
  env.DAWG_HOME = path.join(root, "data");
  env.HOME = home;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  env.FAKE_GH_DIR = ghDir;
  env.FAKE_GLAB_DIR = glabDir;
  env.DAWG_TEST_SERVER_URL = serverUrl;

  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  app.process().stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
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

async function openSession(folder: string, name: string): Promise<void> {
  await app?.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
  }, folder);
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  // A repository offers a worktree first; these sessions work in the folder itself.
  const start = page.getByRole("dialog", { name: `New session in ${name}` });
  await start.getByRole("button", { name: /^Start session/ }).click();
  await expect(composer()).toBeVisible();
}

const mrHeader = () => page.getByRole("button", { name: /^Merge request !7/ });
const composer = () => page.getByRole("textbox", { name: "Message to dawg" });
const statusLine = () => page.getByRole("group", { name: "Status line" });

test("the whole pipeline: every page, the child pipeline, and approvals as the review", async () => {
  await openSession(ledger, "ledger");
  await expect(mrHeader()).toHaveAccessibleName(
    "Merge request !7, open, checks 2 failing, review required",
  );
  await expect(mrHeader()).toContainText("review required");
  await mrHeader().click();
  const popover = page.getByRole("dialog", { name: /Fix the ledger totals/ });
  // 150 jobs, the trigger job, and the child pipeline's job.
  await expect(popover.getByRole("list", { name: "Checks" }).getByRole("listitem")).toHaveCount(
    152,
  );
  await expect(popover.getByText("deploy-child › verify")).toBeVisible();
  await popover.getByRole("button", { name: "Send log to agent: smoke" }).click();
  const attached = page
    .getByRole("region", { name: "Composer" })
    .getByRole("list", { name: "Attached CI logs" });
  await expect(attached).toContainText(
    "CI log · smoke (deploy-child › verify) on merge request !7",
  );

  const api = (await callsIn(glabDir)).filter((call) => call[0] === "api");
  // Every call names the merge request's host and numeric ids only.
  for (const call of api)
    expect(call).toEqual(["api", expect.any(String), "--hostname=gitlab.com"]);
  expect(api.map((call) => call[1])).toEqual(
    expect.arrayContaining([
      "projects/42/pipelines/900/jobs?per_page=100&page=2",
      "projects/42/pipelines/901/jobs?per_page=100",
      "projects/42/merge_requests/7/approvals",
      "projects/42/jobs/3100/trace",
    ]),
  );
  await page
    .getByRole("button", {
      name: "Remove the CI log of smoke (deploy-child › verify) on merge request !7",
    })
    .click();
  await expect(attached).toHaveCount(0);
});

for (const theme of ["dark", "light"] as const) {
  test(`the merge request's approvals and downstream jobs in ${theme}`, async () => {
    await page.evaluate(
      (appearance) =>
        (window as Window & { dawgPreload?: PreloadApi }).dawgPreload?.settings.update({
          appearance,
        }),
      theme,
    );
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
    await mrHeader().click();
    const popover = page.getByRole("dialog", { name: /Fix the ledger totals/ });
    await expect(popover).toBeVisible();
    const colours = await popover.evaluate((element) => {
      const style = getComputedStyle(element);
      return { text: style.color, background: style.backgroundColor };
    });
    expect(colours.text).not.toBe(colours.background);
    await test.info().attach(`merge-request-round9-${theme}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
  });
}

test("the status line runs as soon as the settings file is saved", async () => {
  await expect(statusLine()).toHaveCount(0);
  const script = path.join(home, ".dawg", "line.sh");
  await mkdir(path.dirname(script), { recursive: true });
  await writeFile(
    script,
    "#!/bin/sh\ninput=$(cat)\nprintf 'round nine %s\\n' \"$(printf '%s' \"$input\" | sed -n 's/.*\"total_lines_added\":\\([0-9]*\\).*/\\1/p')\"\n",
    { mode: 0o755 },
  );
  await writeFile(
    path.join(home, ".dawg", "settings.json"),
    JSON.stringify({ statusLine: { type: "command", command: script } }),
  );
  // Nothing was sent: the save alone ran it.
  await expect(statusLine()).toContainText("round nine 0");
  await expect(page.getByRole("log", { name: "Transcript" }).getByText("Noted.")).toHaveCount(0);
});

test("with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC set, gh is never run", async () => {
  const settings = path.join(home, ".dawg", "settings.json");
  const current = JSON.parse(await readFile(settings, "utf8")) as Record<string, unknown>;
  await writeFile(
    settings,
    JSON.stringify({ ...current, env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } }),
  );
  await openSession(tally, "tally");
  // The status line still runs; the pull request badge never shows.
  await expect(statusLine()).toContainText("round nine");
  await page.waitForTimeout(1500);
  await expect(page.getByRole("button", { name: /^(Pull request|No pull request)/ })).toHaveCount(
    0,
  );
  expect(await callsIn(ghDir)).toEqual([]);
});
