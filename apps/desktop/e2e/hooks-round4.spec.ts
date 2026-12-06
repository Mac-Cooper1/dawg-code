/**
 * A tier 3 hook added in Phase 4 round 4, end to end on the real engine: the person's own
 * `~/.dawg/settings.json` has a PreSkillShellCommand hook on Bash (a `.sh` script that blocks a
 * command naming "beta", as the reference's blocking example does), and `~/.dawg/commands/check.md`
 * runs two injected commands. Typing `/check` loads the command: the first command's output goes
 * to the model, the second is replaced by the documented `[not run: blocked by hook: …]` marker,
 * and the transcript says the hook blocked it. Settings → Hooks lists the hook as one that runs,
 * and MessageDisplay (which dawg does not run) with why.
 *
 * The scripted mock model server stands in for a model (as in hooks-tier2.spec.ts).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

const ANSWER = "Checked: alpha ran, and the hook kept beta from running.";

/** Reads the command on stdin and blocks one that names "beta"; anything else runs. */
const BLOCK_BETA = `#!/bin/sh
input=$(cat)
case "$input" in
  *beta*) echo "Destructive command blocked by hook" >&2; exit 2 ;;
esac
exit 0
`;

const CHECK = [
  "---",
  "description: Check both sides",
  "allowed-tools: Bash(echo *)",
  "---",
  "First: !`echo alpha-out`",
  "Second: !`echo beta-out`",
  "",
].join("\n");

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  replies: [],
  lanes: {
    title: { match: { system: "short title" }, replies: [{ text: "Checking" }] },
    // Answered only when the expansion holds the first output and the marker for the second.
    checked: {
      match: { bodyIncludes: "[not run: blocked by hook: Destructive command blocked by hook]" },
      replies: [{ text: ANSWER }],
    },
  },
};

let root: string;
let script: string;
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
  createInterface({ input: child.stderr as NodeJS.ReadableStream }).on("line", (line) => {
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
  root = await mkdtemp(path.join(tmpdir(), "dawg-hooks-round4-"));
  const project = path.join(root, "tally");
  const home = path.join(root, "home");
  await put(path.join(project, "README.md"), "# tally\n");
  script = path.join(home, ".dawg", "hooks", "block-beta.sh");
  await put(script, BLOCK_BETA);
  await chmod(script, 0o755);
  await put(
    path.join(home, ".dawg", "settings.json"),
    JSON.stringify({
      hooks: {
        PreSkillShellCommand: [{ matcher: "Bash", hooks: [{ type: "command", command: script }] }],
        // Listed with why dawg does not run it.
        MessageDisplay: [{ hooks: [{ type: "command", command: "./plain.sh" }] }],
      },
    }),
  );
  await put(path.join(home, ".dawg", "commands", "check.md"), CHECK);
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL;
  delete env.DAWG_ENGINE; // The real engine, with its hook runner.
  delete env.DAWG_MOCK_SPEED;
  env.DAWG_HOME = path.join(root, "data");
  // A home of its own: the hook and the command are this test's, not the person's.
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

test("a PreSkillShellCommand hook blocks one of /check's commands, and the transcript says so", async () => {
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  await expect(composer()).toBeVisible();
  await composer().fill("/check now");
  await composer().press("Enter");
  // The mock answers only a request that holds the marker in place of the blocked command.
  await expect(transcript().getByText(ANSWER)).toBeVisible({ timeout: 30_000 });
  const line = transcript().getByRole("button", {
    name: "PreSkillShellCommand hook blocked a skill's command: Destructive command blocked by hook",
  });
  await expect(line).toBeVisible();
  await line.click();
  await expect(line).toHaveAttribute("aria-expanded", "true");
  await expect(transcript().getByText(script).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /^Stop/ })).toHaveCount(0);
});

test("Settings → Hooks lists the new event as one that runs, and MessageDisplay with why", async () => {
  await page.keyboard.press("Meta+K");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await palette
    .getByRole("combobox", { name: "Search actions and sessions" })
    .fill("Settings: Hooks");
  await expect(palette.getByRole("option", { name: /^Settings: Hooks/ })).toBeVisible();
  await page.keyboard.press("Enter");
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("Hooks");
  const list = main.getByRole("list", { name: "Hooks" });
  const shell = list.getByRole("listitem").filter({ hasText: "PreSkillShellCommand on Bash" });
  await expect(shell.getByText("Runs", { exact: true })).toBeVisible();
  const display = list.getByRole("listitem").filter({ hasText: "MessageDisplay" });
  await expect(display.getByText("Not supported yet", { exact: true })).toBeVisible();
  // Round 5: the reason now says what MessageDisplay would replace, and why dawg cannot.
  await expect(display.getByText(/show the streamed text itself/)).toBeVisible();
  expect(pageErrors).toEqual([]);
});
