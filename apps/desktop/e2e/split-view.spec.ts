/**
 * Split view (docs/specs/phase-5-long-tail-and-release.md, "Browser preview, split view, PR
 * status"), on the real engine against the scripted mock model server (`packages/mock-model`).
 *
 * Two sessions, each in a folder of its own, each stop on a permission card. One opens beside
 * the other from the sidebar's menu. Focus moves between the sides with ⌥⌘\, and each side
 * answers its own card from the keyboard. The app quits and launches again with the same data
 * folder: the split, its sessions, the side with focus and the divider come back. ⇧⌘\ closes
 * the side with focus, ⌘\ opens the next session beside again, and a side's header closes it.
 *
 * Round 9: the sidebar marks both sessions, the one with focus as selected; and a transcript
 * scrolled up keeps its place when the sides swap.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";

const appDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(appDir, "..", "..");
const mockCli = path.join(repoRoot, "packages", "mock-model", "src", "cli.ts");

/** One folder, prompt and title per session. */
const SESSIONS = {
  alpha: { prompt: "Write the alpha note (kw-alpha).", title: "Alpha note" },
  beta: { prompt: "Write the beta note (kw-beta).", title: "Beta note" },
} as const;
type SessionKey = keyof typeof SESSIONS;

/** Each answer ends in this many lines, so a side's transcript is taller than the side. */
const ANSWER_LINES = 60;
const lastLine = (key: SessionKey) => `Line ${ANSWER_LINES} of the ${key} answer.`;

function answer(key: SessionKey): string {
  const lines = Array.from(
    { length: ANSWER_LINES },
    (_, index) => `Line ${index + 1} of the ${key} answer.`,
  );
  return [`Wrote the ${key} note.`, ...lines].join("\n\n");
}

function lane(key: SessionKey) {
  return {
    match: { bodyIncludes: `kw-${key}` },
    replies: [
      {
        toolCalls: [
          { name: "Write", arguments: { file_path: `${key}.md`, content: `The ${key} note.\n` } },
        ],
      },
      { text: answer(key) },
    ],
  };
}

const SCRIPT = {
  server: { model: "e2e-model", contextWindow: 32_768 },
  lanes: {
    // Titles first: their requests carry the first prompt too.
    "title-alpha": {
      match: { system: "short title", bodyIncludes: "kw-alpha" },
      replies: [{ text: SESSIONS.alpha.title }],
    },
    "title-beta": {
      match: { system: "short title", bodyIncludes: "kw-beta" },
      replies: [{ text: SESSIONS.beta.title }],
    },
    alpha: lane("alpha"),
    beta: lane("beta"),
  },
};

let root: string;
let env: Record<string, string>;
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
  child.stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[mock-model] ${chunk}`));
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

function folderOf(key: SessionKey): string {
  return path.join(root, key);
}

async function launch(): Promise<void> {
  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  app.process().stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
}

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-split-"));
  const home = path.join(root, "home");
  await mkdir(home);
  for (const key of Object.keys(SESSIONS) as SessionKey[]) {
    await mkdir(folderOf(key));
    await writeFile(path.join(folderOf(key), "README.md"), `# ${key}\n`);
  }
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(SCRIPT));
  const serverUrl = await startMockServer(scriptFile);

  env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RENDERER_URL; // Always the built page, even when run from a dev shell.
  delete env.DAWG_ENGINE; // The real engine.
  delete env.DAWG_MOCK_SPEED;
  env.DAWG_HOME = path.join(root, "data");
  // A home of its own, so the person's settings and instruction files stay out of the test.
  env.HOME = home;
  env.DAWG_TEST_SERVER_URL = serverUrl;
  await launch();
});

test.afterAll(async () => {
  await app?.close();
  mock?.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
  if (pageErrors.length > 0) console.log(`Errors in the page:\n${pageErrors.join("\n")}`);
});

const composer = () => page.getByRole("textbox", { name: "Message to dawg" });
const left = () => page.getByRole("region", { name: /^Left side: / });
const right = () => page.getByRole("region", { name: /^Right side: / });
const card = (side: Locator) => side.getByRole("region", { name: /^Permission needed/ });
const allow = (side: Locator) =>
  card(side).getByRole("button", { name: /^Allow once/, disabled: false });
const divider = () => page.getByRole("separator", { name: "Resize the split view" });
const titleBar = () => page.getByRole("banner");

/** The session's row: the only one in its folder's group. */
function row(key: SessionKey): Locator {
  return page
    .getByRole("list", { name: key, exact: true })
    .getByRole("button", { name: new RegExp(`^(New session|${SESSIONS[key].title}), `) });
}

/** Starts a session in the key's folder and sends its first prompt; it stops on a card. */
async function startSession(key: SessionKey): Promise<void> {
  if (!app) throw new Error("the app is not running");
  // The folder picker answers with this session's folder instead of opening.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, folderOf(key));
  await page.getByRole("button", { name: /^New session$/ }).click();
  await expect(row(key)).toBeVisible();
  await composer().fill(SESSIONS[key].prompt);
  await composer().press("Enter");
  await expect(page.getByRole("region", { name: /^Permission needed/ })).toBeVisible();
  await expect(row(key)).toHaveAccessibleName(/Needs you/);
}

test("two sessions each stop on a permission card", async () => {
  await startSession("alpha");
  await startSession("beta");
});

test("a session opens beside the one that shows, from the sidebar's menu", async () => {
  await row("alpha").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open beside" }).click();
  // The session opened last has focus; the title bar leaves the sessions to their sides.
  await expect(right()).toHaveAttribute("aria-current", "true");
  await expect(titleBar().getByRole("heading", { level: 1 })).toHaveText("Split view");
  await expect(left().getByText(SESSIONS.beta.prompt)).toBeVisible();
  await expect(right().getByText(SESSIONS.alpha.prompt)).toBeVisible();
  // Each side shows its own card; the side without focus says it needs the person.
  await expect(card(left())).toBeVisible();
  await expect(card(right())).toBeVisible();
  await expect(left().getByText("Needs you", { exact: true })).toBeVisible();
  await expect(right().getByText("Needs you", { exact: true })).toHaveCount(0);
  // The sidebar marks both: the side with focus as selected, the other as shown beside.
  await expect(row("alpha")).toHaveAttribute("aria-current", "true");
  await expect(row("beta")).not.toHaveAttribute("aria-current");
  await expect(row("beta")).toHaveAccessibleDescription("Shown beside");
  await expect(row("alpha")).toHaveAccessibleDescription("");
});

test("focus moves between the sides by keyboard, and each side answers its own card", async () => {
  await page.keyboard.press("Meta+Alt+Backslash");
  await expect(left()).toHaveAttribute("aria-current", "true");
  await expect(allow(left())).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(left().getByText("Wrote the beta note.")).toBeVisible();
  await expect(card(right())).toBeVisible();
  await expect(right().getByText("Needs you", { exact: true })).toBeVisible();

  await page.keyboard.press("Meta+Alt+Backslash");
  await expect(right()).toHaveAttribute("aria-current", "true");
  await expect(allow(right())).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(right().getByText("Wrote the alpha note.")).toBeVisible();
  // Named once their turns have finished, each side's region says which session it shows.
  await expect(left()).toHaveAccessibleName(new RegExp(`^Left side: ${SESSIONS.beta.title}`));
  await expect(right()).toHaveAccessibleName(new RegExp(`^Right side: ${SESSIONS.alpha.title}`));
  // Each answer reached its own session only.
  expect(await readFile(path.join(folderOf("alpha"), "alpha.md"), "utf8")).toBe(
    "The alpha note.\n",
  );
  expect(await readFile(path.join(folderOf("beta"), "beta.md"), "utf8")).toBe("The beta note.\n");
  await expect(left().getByText("Needs you", { exact: true })).toHaveCount(0);
  // Focus moved with the keyboard: so did the sidebar's marks.
  await expect(row("alpha")).toHaveAttribute("aria-current", "true");
  await expect(row("beta")).toHaveAccessibleDescription("Shown beside");
});

test("a side's transcript keeps its place when the sides swap (round 9)", async () => {
  const log = (side: Locator) => side.getByRole("log", { name: "Transcript" });
  const scrollTop = (side: Locator) => log(side).evaluate((element) => element.scrollTop);
  const jump = (side: Locator) => side.getByRole("button", { name: "Jump to latest" });
  // Both sides follow their newest output.
  await expect(right().getByText(lastLine("alpha"))).toBeInViewport();
  await expect(left().getByText(lastLine("beta"))).toBeInViewport();

  // Alpha's side scrolls up, part of the way.
  await log(right()).evaluate((element) => {
    element.scrollTop = 300;
  });
  await expect(jump(right())).toBeVisible();
  await expect(right().getByText(lastLine("alpha"))).not.toBeInViewport();
  expect(await scrollTop(right())).toBe(300);

  await right().getByRole("button", { name: "Swap the sides" }).click();
  await expect(left()).toHaveAccessibleName(new RegExp(`^Left side: ${SESSIONS.alpha.title}`));
  // Alpha, now on the left, is where it was left; beta, left at the bottom, follows its end.
  await expect.poll(() => scrollTop(left())).toBe(300);
  await expect(jump(left())).toBeVisible();
  await expect(left().getByText(lastLine("alpha"))).not.toBeInViewport();
  await expect(right().getByText(lastLine("beta"))).toBeInViewport();
  await expect(jump(right())).toHaveCount(0);
  // Focus stayed with alpha, and the sidebar's marks with it.
  await expect(left()).toHaveAttribute("aria-current", "true");
  await expect(row("alpha")).toHaveAttribute("aria-current", "true");
  await expect(row("beta")).toHaveAccessibleDescription("Shown beside");

  // Back as they were, for the tests that follow: alpha keeps its place again.
  await left().getByRole("button", { name: "Swap the sides" }).click();
  await expect(right()).toHaveAccessibleName(new RegExp(`^Right side: ${SESSIONS.alpha.title}`));
  await expect(right()).toHaveAttribute("aria-current", "true");
  await expect.poll(() => scrollTop(right())).toBe(300);
  await jump(right()).click();
  await expect(right().getByText(lastLine("alpha"))).toBeInViewport();
});

test("the divider moves from the keyboard", async () => {
  await divider().focus();
  await page.keyboard.press("End");
  await expect(divider()).toHaveAttribute(
    "aria-valuenow",
    (await divider().getAttribute("aria-valuemax")) ?? "",
  );
});

test("after quitting and launching again, the split comes back as it was", async () => {
  // The window saves its layout a moment after a change; quit once the split is on disk.
  const stateFile = path.join(env.DAWG_HOME as string, "state.json");
  await expect
    .poll(async () => readFile(stateFile, "utf8").catch(() => ""))
    .toMatch(/"split": \{[^}]*"focused": "right",[^}]*"ratio": 0\.75/);
  await app?.close();
  app = null;
  await launch();
  await expect(left()).toHaveAccessibleName(new RegExp(`^Left side: ${SESSIONS.beta.title}`));
  await expect(right()).toHaveAccessibleName(new RegExp(`^Right side: ${SESSIONS.alpha.title}`));
  await expect(right()).toHaveAttribute("aria-current", "true");
  await expect(left().getByText("Wrote the beta note.")).toBeVisible();
  await expect(right().getByText("Wrote the alpha note.")).toBeVisible();
  await expect(async () => {
    const max = await divider().getAttribute("aria-valuemax");
    expect(Number(max)).toBeGreaterThan(0);
    expect(await divider().getAttribute("aria-valuenow")).toBe(max);
  }).toPass();
});

test("⇧⌘\\ closes the side with focus, ⌘\\ splits again, and a side's header closes it", async () => {
  await right().getByRole("textbox", { name: "Message to dawg" }).click();
  await page.keyboard.press("Meta+Shift+Backslash");
  await expect(page.getByRole("region", { name: /side: / })).toHaveCount(0);
  await expect(titleBar().getByRole("heading", { level: 1 })).toHaveText(SESSIONS.beta.title);
  await expect(composer()).toBeFocused();

  await page.keyboard.press("Meta+Backslash");
  await expect(left()).toHaveAccessibleName(new RegExp(`^Left side: ${SESSIONS.beta.title}`));
  await expect(right()).toHaveAccessibleName(new RegExp(`^Right side: ${SESSIONS.alpha.title}`));
  await right().getByRole("button", { name: "Close the right side" }).click();
  await expect(page.getByRole("region", { name: /side: / })).toHaveCount(0);
  await expect(titleBar().getByRole("heading", { level: 1 })).toHaveText(SESSIONS.beta.title);
});

test("no errors in the page", () => {
  expect(pageErrors).toEqual([]);
});
