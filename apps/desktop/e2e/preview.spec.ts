/**
 * The Preview pane (docs/specs/phase-5-long-tail-and-release.md, "Browser preview, split view, PR
 * status"), on the real engine against the scripted mock model server (`packages/mock-model`).
 *
 * The test's own server is a small Node HTTP server on 127.0.0.1 and an ephemeral port. The agent
 * starts it as a background command; the pane offers it (never opening it by itself), opens it in
 * the isolated page, shows its console, and puts picked lines in the message field. Links and
 * addresses off this Mac are refused with "Open in browser", stubbed here so no browser opens.
 * The project's launch file waits for the person's approval before its server may start. A server
 * started in the terminal is offered too, and offers go away when their servers do.
 *
 * Nothing reaches the network: refused addresses never load, and "Open in browser" is a stub.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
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

const PROMPT = "Start the dev server so we can look at the page.";
const FINAL = "The dev server is running in the background.";
const TITLE = "Preview test";

/** The page each server answers with; the label says which server it is. */
const SERVER_SOURCE = `
const http = require("node:http");
const label = process.argv[2] || "background";
const port = Number(process.env.PORT || 0);
const page = [
  "<!doctype html>",
  "<title>Preview e2e (" + label + ")</title>",
  "<h1>Hello from the " + label + " server</h1>",
  '<p id="greeting">' + (process.env.GREETING || "") + "</p>",
  '<a id="away" href="https://example.invalid/away">Elsewhere</a>',
  '<script>console.log("hello from the ' + label + ' page")</script>',
].join("\\n");
const server = http.createServer((request, response) => {
  if (request.url === "/") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(page);
  } else {
    response.writeHead(404);
    response.end();
  }
});
server.listen(port, "127.0.0.1", () => {
  console.log("  ready in 12 ms");
  console.log("  Local: http://127.0.0.1:" + server.address().port + "/");
});
process.on("SIGTERM", () => process.exit(0));
`;

let root: string;
let project: string;
let serverFile: string;
let launchPort: number;
let backgroundUrl = "";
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

/** A loopback port free right now, for the launch file's server. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** Whether anything answers on a loopback port. */
function portAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** A command line for zsh: the path single-quoted, so spaces in it are safe. */
function shellWord(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-preview-"));
  project = path.join(root, "project");
  const home = path.join(root, "home");
  await mkdir(path.join(project, ".dawg"), { recursive: true });
  await mkdir(home);
  await writeFile(path.join(home, ".zshrc"), "");
  await writeFile(path.join(project, "README.md"), "# Preview test\n");
  // The server lives outside the project, so the project holds no code of a language of its own.
  serverFile = path.join(root, "server.cjs");
  await writeFile(serverFile, SERVER_SOURCE);
  launchPort = await freePort();
  // dawg's own launch file (`.dawg/launch.json`), read the same way as Claude Code's.
  await writeFile(
    path.join(project, ".dawg", "launch.json"),
    JSON.stringify({
      version: "0.0.1",
      configurations: [
        {
          name: "web",
          runtimeExecutable: process.execPath,
          runtimeArgs: [serverFile, "launch"],
          port: launchPort,
          url: `http://127.0.0.1:${launchPort}`,
          autoPort: true,
          // Shown before the person approves it, and set only after the shell's startup files.
          env: { GREETING: "hello from the launch file" },
        },
      ],
    }),
  );

  const script = {
    server: { model: "e2e-model", contextWindow: 32_768 },
    replies: [
      {
        toolCalls: [
          {
            name: "Bash",
            arguments: {
              command: `${shellWord(process.execPath)} ${shellWord(serverFile)}`,
              description: "The dev server",
              run_in_background: true,
            },
          },
        ],
      },
      { text: FINAL },
    ],
    lanes: { title: { match: { system: "short title" }, replies: [{ text: TITLE }] } },
  };
  const scriptFile = path.join(root, "script.json");
  await writeFile(scriptFile, JSON.stringify(script));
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
  env.SHELL = "/bin/zsh";
  env.DAWG_TEST_SERVER_URL = serverUrl;

  app = await electron.launch({ args: [appDir], cwd: appDir, env, timeout: 30_000 });
  app.process().stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  app.process().stderr?.on("data", (chunk: Buffer) => process.stdout.write(`[app] ${chunk}`));
  page = await app.firstWindow();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await app.evaluate(({ dialog, shell }, folder) => {
    // The folder picker answers with the test's project instead of opening.
    dialog.showOpenDialog = (() =>
      Promise.resolve({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
    // No browser opens: the addresses main is asked to open are kept for the test.
    const opened: string[] = [];
    (globalThis as { openedUrls?: string[] }).openedUrls = opened;
    shell.openExternal = (async (url: string) => {
      opened.push(url);
    }) as typeof shell.openExternal;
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
const trustDialog = () => page.getByRole("dialog", { name: /^Approve the .* in project\?$/ });
const offers = () => dock().getByRole("list", { name: "Servers found" });
const pageArea = () => dock().getByRole("region", { name: /^Page/ });

async function showPane(name: "Terminal" | "Tasks" | "Preview") {
  if (await dock().isVisible()) {
    await dock()
      .getByRole("tab", { name: new RegExp(`^${name}`) })
      .click();
  } else {
    await paneButtons()
      .getByRole("button", { name: new RegExp(`^${name}`) })
      .click();
  }
  await expect(dock().getByRole("tab", { name: new RegExp(`^${name}`) })).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

/** Shows the pane's list of servers, over an open page or not. */
async function showServers() {
  // One button, "Servers" over a page and "Back to the page" over the list. The pane may still be
  // drawing after a switch: a read can find neither button and skip the click, or a click can land
  // before the pane is ready. So try again until the list shows.
  const toggle = dock().getByRole("button", { name: "Servers", exact: true });
  const back = dock().getByRole("button", { name: "Back to the page" });
  await expect(async () => {
    if (!(await back.isVisible()) && (await toggle.isVisible())) await toggle.click();
    await expect(back).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

/** The views main lays over the window: each page's address, place and whether it shows. */
function overlays() {
  if (!app) throw new Error("the app is not running");
  return app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (!window) return [];
    return window.contentView.children.map((view) => {
      const contents = (view as unknown as { webContents?: { getURL(): string } }).webContents;
      return {
        url: contents?.getURL() ?? null,
        bounds: view.getBounds(),
        visible: view.getVisible(),
      };
    });
  });
}

/** Runs a script in the preview's page at `origin`, as the page itself would. */
function inPreview(origin: string, script: string): Promise<unknown> {
  if (!app) throw new Error("the app is not running");
  return app.evaluate(
    async ({ webContents }, [from, source]) => {
      const target = webContents.getAllWebContents().find((each) => each.getURL().startsWith(from));
      if (!target) throw new Error(`No page at ${from}`);
      return target.executeJavaScript(source, true);
    },
    [origin, script] as const,
  );
}

test("the project's launch file asks first; Not now leaves its server waiting", async () => {
  await page
    .getByRole("button", { name: /^New session/ })
    .first()
    .click();
  await expect(trustDialog()).toBeVisible({ timeout: 20_000 });
  await expect(trustDialog().getByText("Preview server: web")).toBeVisible();
  await trustDialog().getByRole("button", { name: "Not now" }).click();
  await expect(trustDialog()).toHaveCount(0);
  await expect(composer()).toBeVisible();
});

test("a server a background command starts is offered, and opens in the pane", async () => {
  await composer().fill(PROMPT);
  await composer().press("Enter");
  await expect(transcript().getByText(PROMPT)).toBeVisible();
  // The command may ask first.
  const allow = page.getByRole("button", { name: /^Allow once/, disabled: false });
  const final = transcript().getByText(FINAL);
  await expect(allow.or(final)).toBeVisible({ timeout: 20_000 });
  if (await allow.isVisible()) await allow.click();
  await expect(final).toBeVisible({ timeout: 30_000 });

  // ⌥⌘6 shows the pane. It offers the server; nothing opens by itself.
  await page.keyboard.press("Alt+Meta+Digit6");
  await expect(dock().getByRole("tab", { name: "Preview" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const offer = offers()
    .getByRole("listitem")
    .filter({ hasText: /^http:\/\/127\.0\.0\.1:\d+\// });
  await expect(offer).toBeVisible({ timeout: 20_000 });
  await expect(offer).not.toContainText("not confirmed");
  backgroundUrl = /http:\/\/127\.0\.0\.1:\d+\//.exec((await offer.textContent()) ?? "")?.[0] ?? "";
  expect(backgroundUrl).not.toBe("");
  expect((await overlays()).filter((view) => view.visible)).toEqual([]);
  // The launch file's server waits for approval.
  const server = dock().getByRole("list", { name: "Preview servers" }).getByRole("listitem");
  await expect(server).toContainText("Waits for your approval");

  await offer.getByRole("button", { name: "Open" }).click();
  await expect(pageArea()).toHaveAccessibleName("Page: Preview e2e (background)", {
    timeout: 20_000,
  });
  await expect(dock().getByRole("textbox", { name: "Address" })).toHaveValue(backgroundUrl);
  // Main lays the page over the pane's page area.
  await expect
    .poll(async () =>
      (await overlays()).filter((view) => view.visible && view.url === backgroundUrl),
    )
    .toHaveLength(1);
  const [view] = (await overlays()).filter((each) => each.url === backgroundUrl);
  const area = await pageArea().boundingBox();
  expect(view?.bounds.width).toBeGreaterThan(100);
  expect(Math.abs((view?.bounds.x ?? 0) - Math.round(area?.x ?? 0))).toBeLessThanOrEqual(1);
});

test("the console shows the page's lines; Send to agent puts them in the message field", async () => {
  await dock()
    .getByRole("button", { name: /^Console/ })
    .click();
  const lines = dock().getByRole("listbox", { name: "Console lines" });
  const line = lines.getByRole("option", { name: /hello from the background page/ });
  await expect(line).toBeVisible({ timeout: 15_000 });
  await line.click();
  await dock().getByRole("button", { name: "Send to agent" }).click();
  await expect(composer()).toBeFocused();
  await expect(composer()).toHaveValue(
    new RegExp(`^Console output from the preview \\(${backgroundUrl.replaceAll(".", "\\.")}\\):`),
  );
  await expect(composer()).toHaveValue(/hello from the background page/);
  // It waits there for the person: nothing was sent.
  await expect(transcript().getByText(/Console output from the preview/)).toHaveCount(0);
  await composer().fill("");

  // A page's dialog never shows as the app's own: it returns at once, and the console says so.
  const windowsBefore = await app?.evaluate(
    ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
  );
  expect(await inPreview(backgroundUrl, `confirm("Delete it?")`)).toBe(false);
  await expect(
    lines.getByRole("option", {
      name: /The page tried to show a dialog \(confirm: “Delete it\?”\)\. The preview shows no dialogs, so confirm\(\) returned false\./,
    }),
  ).toBeVisible();
  expect(await app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(
    windowsBefore,
  );
});

test("pages off this Mac are refused, and Open in browser hands them to the browser", async () => {
  const windowsBefore = await app?.evaluate(
    ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
  );
  await inPreview(backgroundUrl, `document.getElementById("away").click()`);
  const notice = dock().getByRole("status").filter({ hasText: "Not opened" });
  await expect(notice).toContainText("Not opened: https://example.invalid/away");
  await expect(notice).toContainText("only pages served from this Mac");
  await expect(dock().getByRole("textbox", { name: "Address" })).toHaveValue(backgroundUrl);
  await notice.getByRole("button", { name: "Open in browser" }).click();
  await expect
    .poll(() => app?.evaluate(() => (globalThis as { openedUrls?: string[] }).openedUrls ?? []))
    .toEqual(["https://example.invalid/away"]);
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);

  // A window the page opens elsewhere is refused the same way; no window opens.
  await inPreview(backgroundUrl, `window.open("https://example.invalid/popup"); 1`);
  await expect(notice).toContainText("Not opened: https://example.invalid/popup");
  expect(await app?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(
    windowsBefore,
  );
  await notice.getByRole("button", { name: "Dismiss" }).click();

  // An address typed in the bar is checked too.
  const address = dock().getByRole("textbox", { name: "Address" });
  await address.fill("https://example.com/");
  await address.press("Enter");
  await expect(notice).toContainText("Not opened: https://example.com/");
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(pageArea()).toHaveAccessibleName("Page: Preview e2e (background)");
  // Nothing went anywhere the person did not choose.
  expect(await app?.evaluate(() => (globalThis as { openedUrls?: string[] }).openedUrls)).toEqual([
    "https://example.invalid/away",
  ]);
});

test("the launch file's server starts once the person approves the project", async () => {
  await showServers();
  const server = dock().getByRole("list", { name: "Preview servers" }).getByRole("listitem");
  // Every variable the entry sets is shown before it may run.
  const greeting = 'with GREETING="hello from the launch file" set';
  await expect(server).toContainText(greeting);
  await server.getByRole("button", { name: "Review the project’s code…" }).click();
  await expect(trustDialog()).toBeVisible({ timeout: 15_000 });
  await expect(trustDialog().getByText("Preview server: web")).toBeVisible();
  await expect(trustDialog()).toContainText(greeting);
  await trustDialog().getByRole("button", { name: "Approve" }).click();
  await expect(trustDialog()).toHaveCount(0);

  await server.getByRole("button", { name: "Start" }).click();
  await expect(pageArea()).toHaveAccessibleName("Page: Preview e2e (launch)", { timeout: 30_000 });
  await expect(dock().getByRole("textbox", { name: "Address" })).toHaveValue(
    `http://127.0.0.1:${launchPort}/`,
  );
  // The variable reached the server.
  expect(
    await inPreview(
      `http://127.0.0.1:${launchPort}/`,
      `document.getElementById("greeting").textContent`,
    ),
  ).toBe("hello from the launch file");

  await showServers();
  await expect(server).toContainText("Running");
  await server.getByRole("button", { name: "Stop" }).click();
  await expect(server.getByRole("button", { name: "Start again" })).toBeVisible({
    timeout: 15_000,
  });
  // Stopped means its whole process group is gone: nothing holds the port.
  expect(await portAnswers(launchPort)).toBe(false);
});

test("a server started in the terminal is offered, until it stops", async () => {
  await showPane("Terminal");
  // The page steps aside while another pane shows.
  await expect.poll(async () => (await overlays()).filter((view) => view.visible)).toEqual([]);
  await dock().getByRole("button", { name: "New terminal" }).click();
  const screen = dock().locator(".xterm-rows");
  await expect(screen).toBeVisible();
  await dock().locator(".xterm").first().click();
  await page.keyboard.type(`${shellWord(process.execPath)} ${shellWord(serverFile)} terminal`);
  await page.keyboard.press("Enter");
  await expect(screen).toContainText("Local: http://127.0.0.1:", { timeout: 15_000 });

  await showPane("Preview");
  await showServers();
  const fromTerminal = offers()
    .getByRole("listitem")
    .filter({ hasText: /in the terminal/ });
  await expect(fromTerminal).toBeVisible({ timeout: 20_000 });
  await expect(fromTerminal).not.toContainText("not confirmed");

  await showPane("Terminal");
  await dock().locator(".xterm").first().click();
  await page.keyboard.press("Control+c");
  await showPane("Preview");
  await showServers();
  await expect(fromTerminal).toHaveCount(0, { timeout: 20_000 });
});

test("stopping the background command takes its offer away", async () => {
  await showPane("Preview");
  await showServers();
  const offer = offers().getByRole("listitem").filter({ hasText: backgroundUrl });
  await expect(offer).toBeVisible();

  await showPane("Tasks");
  await dock()
    .getByRole("button", { name: /^Stop / })
    .click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Stop the command" }).click();
  await expect(dock().getByRole("button", { name: /^Stop / })).toHaveCount(0, {
    timeout: 15_000,
  });

  await showPane("Preview");
  await showServers();
  await expect(offer).toHaveCount(0, { timeout: 15_000 });
});

test("no errors in the page", () => {
  expect(pageErrors).toEqual([]);
});
