/**
 * Round 9 (Phase 5 spec, "Notebook editing and LSP diagnostics"), against the fake server
 * (__fixtures__/fake-server.mjs): one server per file type when several claim it, consent that
 * takes effect while sessions are open, notebooks sent as notebook documents to servers that
 * declare notebook sync, and restarting a failed server.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { KnownServer, PluginLspServer } from "@dawg/compat";
import { text, toolCall } from "@dawg/mock-model";
import type { CodeApproval, CompatItem } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it, test } from "vitest";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import type { Engine } from "../runtime/engine.ts";
import type { CodeTrust } from "../trust/index.ts";
import { notUsedFor } from "./claims.ts";
import { diagnosticsText, notebookEditDiagnostics } from "./diagnostics.ts";
import { lspHandlers } from "./host-handlers.ts";
import {
  DEFAULT_LSP_OPTIONS,
  LspManager,
  type LspManagerOptions,
  type PluginCode,
} from "./manager.ts";
import { cellListChange, notebookSyncLanguages, notebookText } from "./notebook.ts";
import { withLanguageServers } from "./report.ts";
import { NOT_APPROVED } from "./server.ts";
import { SessionLanguageServers } from "./session-servers.ts";
import { languageServerId } from "./trust.ts";

const FAKE = fileURLToPath(new URL("./__fixtures__/fake-server.mjs", import.meta.url));

let root: string;
let home: string;
let project: string;
let log: string;
const managers: LspManager[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-lsp9-"));
  home = path.join(root, "home");
  project = path.join(root, "proj");
  log = path.join(root, "server.log");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, "fake.toml"), "");
});

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close();
  await rm(root, { recursive: true, force: true });
});

function server(
  name: string,
  extensions: Record<string, string>,
  extra: string[] = [],
): KnownServer {
  return {
    name,
    label: name,
    args: [FAKE, `--log=${log}`, ...extra],
    extensions,
    markers: ["fake.toml"],
    install: "it is a test",
  };
}

const fakeLs = (extra: string[] = []) => server("fake-ls", { ".fake": "fakelang" }, extra);
const fakePy = (extra: string[] = ["--notebook"]) => server("fake-py", { ".py": "python" }, extra);

/** The fake servers run under this Node; nothing on the Mac's PATH is looked at. */
const find = async (name: string) =>
  name.startsWith("fake-") || name === process.execPath ? process.execPath : null;

const idOf = (known: KnownServer) => languageServerId(known.name, process.execPath, known.args);

/** Consent by hash, kept in memory, changed by the tests. */
function memoryTrust(approved = new Set<string>()): CodeTrust & { approved: Set<string> } {
  return {
    approved,
    approval: async (): Promise<CodeApproval | null> => null,
    decide: async () => true,
    allows: async () => false,
    allowsDefinition: async (_source, id) => approved.has(id),
  };
}

function manager(
  known: KnownServer[],
  options: Partial<LspManagerOptions> & { trust?: CodeTrust } = {},
): LspManager {
  const made = new LspManager({
    homeDir: home,
    trust: options.trust ?? memoryTrust(new Set(known.map(idOf))),
    find,
    known,
    env: { PATH: process.env.PATH ?? "", HOME: home },
    ...DEFAULT_LSP_OPTIONS,
    diagnosticsWaitMs: 4000,
    startupTimeoutMs: 8000,
    restartBackoffMs: 50,
    ...options,
  });
  managers.push(made);
  return made;
}

async function open(m: LspManager, plugins: PluginLspServer[] = [], sessionId = "s1") {
  return SessionLanguageServers.open(m, { sessionId, projectDir: project, plugins });
}

async function until(check: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function logged(): Promise<Record<string, unknown>[]> {
  if (!existsSync(log)) return [];
  return (await readFile(log, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const methods = async () => (await logged()).map((e) => e.method).filter(Boolean);
const signal = () => new AbortController().signal;

function plugin(name: string, extensions: Record<string, string>, command = process.execPath) {
  return {
    name,
    plugin: "toys",
    source: { path: path.join(root, ".lsp.json"), origin: "dawg", scope: "user", plugin: "toys@m" },
    config: {
      command,
      args: [FAKE, `--log=${log}`],
      extensionToLanguage: extensions,
      transport: "stdio",
      env: {},
      initializationOptions: undefined,
      settings: undefined,
      workspaceFolder: null,
      startupTimeout: null,
      shutdownTimeout: null,
      requestTimeout: null,
      restartOnCrash: true,
      maxRestarts: null,
      diagnostics: true,
    },
    written: {},
  } satisfies PluginLspServer;
}

/** Control (but line breaks), direction and invisible characters, which nothing a server or file wrote may carry. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: finding them is the point.
const UNSAFE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** A notebook's JSON: cells as [type, id, source]; an empty id leaves it out (nbformat 4.4). */
function notebook(cells: [string, string, string][], language = "python"): string {
  return `${JSON.stringify(
    {
      cells: cells.map(([type, id, source]) => ({
        cell_type: type,
        ...(id === "" ? {} : { id }),
        metadata: {},
        source,
        ...(type === "code" ? { execution_count: null, outputs: [] } : {}),
      })),
      metadata: { kernelspec: { language, name: language, display_name: language } },
      nbformat: 4,
      nbformat_minor: cells.some(([, id]) => id === "") ? 4 : 5,
    },
    null,
    1,
  )}\n`;
}

describe("more than one server for a file type", () => {
  test("the first installed server that claims a type handles it; the report names the other", async () => {
    const m = manager([fakeLs()], { trust: memoryTrust() });
    const missing = plugin("absent", { ".toy": "toy" }, "/nonexistent/toy-ls");
    const first = plugin("toy-one", { ".toy": "toy", ".fake": "fakelang" });
    const second = plugin("toy-two", { ".toy": "toy" });
    const servers = await open(m, [missing, first, second]);
    const found = await servers.afterEdit({
      filePath: path.join(project, "a.toy"),
      before: null,
      after: "WARN: w\n",
      signal: signal(),
    });
    // Not installed claims nothing, so the first installed one answers; the second never runs.
    expect(found).toMatchObject({ server: "toy-one", total: 1 });
    expect(m.states(project).has("toy-two")).toBe(false);
    // .fake goes to the plugin's server too, ahead of the well-known one (which waits for
    // consent, and would not be used for .fake even with it).
    const fake = await servers.afterEdit({
      filePath: path.join(project, "b.fake"),
      before: null,
      after: "ERROR: e\n",
      signal: signal(),
    });
    expect(fake).toMatchObject({ server: "toy-one" });

    const notUsed = m.notUsed(project);
    expect(notUsed.get("toy-two")).toEqual([{ owner: "toy-one", extensions: [".toy"] }]);
    expect(notUsed.get("fake-ls")).toEqual([{ owner: "toy-one", extensions: [".fake"] }]);
    expect(notUsed.has("absent")).toBe(false);
    const item: CompatItem = {
      kind: "other",
      name: "Language server: fake-ls",
      source: { path: process.execPath, origin: "dawg", scope: "project" },
      status: "loaded",
      notes: ["Runs it."],
      languageServer: { server: "fake-ls", state: "ready", command: "x", extensions: [".fake"] },
    };
    expect(withLanguageServers([item], new Map(), notUsed)[0]?.notes).toEqual([
      "Runs it.",
      "Not used for .fake files: toy-one handles them, since the first server set up for a file type handles it.",
    ]);
  });

  test("notUsedFor leaves out servers that are not installed", () => {
    const candidate = (name: string, command: string | null) =>
      ({ name, command, languages: { ".x": "x" } }) as never;
    expect(notUsedFor([candidate("a", null), candidate("b", "/b"), candidate("c", "/c")])).toEqual(
      new Map([["c", [{ owner: "b", extensions: [".x"] }]]]),
    );
  });
});

describe("consent takes effect at once", () => {
  test("approving offers the tool; taking it back stops the server and withdraws it", async () => {
    const trust = memoryTrust();
    const m = manager([fakeLs()], { trust });
    const servers = await open(m);
    const offers: boolean[] = [];
    servers.onOfferChange((on) => offers.push(on));
    expect(servers.offersTool).toBe(false);

    trust.approved.add(idOf(fakeLs()));
    await m.refresh(project);
    expect(servers.offersTool).toBe(true);
    expect(offers).toEqual([true]);
    const file = path.join(project, "a.fake");
    const found = await servers.afterEdit({
      filePath: file,
      before: null,
      after: "ERROR: e\n",
      signal: signal(),
    });
    expect(found?.total).toBe(1);
    const process1 = m.server(project, servers.candidates[0] as never);
    expect(process1?.state).toBe("running");

    trust.approved.clear();
    await m.refresh(project);
    expect(offers).toEqual([true, false]);
    expect(process1?.state).toBe("stopped");
    expect(m.states(project).size).toBe(0);
    expect(await methods()).toContain("shutdown");
    expect(
      await servers.afterEdit({ filePath: file, before: null, after: "x\n", signal: signal() }),
    ).toBeNull();

    // Approved again: a new process, not the stopped one.
    trust.approved.add(idOf(fakeLs()));
    await m.refresh(project);
    const again = await servers.afterEdit({
      filePath: file,
      before: null,
      after: "ERROR: f\n",
      signal: signal(),
    });
    expect(again?.total).toBe(1);
    expect(m.server(project, servers.candidates[0] as never)).not.toBe(process1);
  });

  test("a closed session is not told", async () => {
    const trust = memoryTrust();
    const m = manager([fakeLs()], { trust });
    const servers = await open(m);
    const offers: boolean[] = [];
    servers.onOfferChange((on) => offers.push(on));
    await servers.release();
    trust.approved.add(idOf(fakeLs()));
    await m.refresh(project);
    expect(offers).toEqual([]);
  });
});

describe("restarting a failed server", () => {
  test("starts it again, only with consent; nothing to restart otherwise", async () => {
    const crashFile = path.join(root, "crashes");
    const known = fakeLs([`--crash-file=${crashFile}`, "--crashes=1"]);
    const trust = memoryTrust(new Set([idOf(known)]));
    const m = manager([known], { trust, maxRestarts: 0, diagnosticsWaitMs: 1500 });
    const servers = await open(m);
    const file = path.join(project, "a.fake");
    await servers.afterEdit({ filePath: file, before: null, after: "x\n", signal: signal() });
    await until(() => m.states(project).get("fake-ls")?.state === "failed");
    expect(await m.restart(project, "nobody")).toEqual({ kind: "not-found" });

    // Consent taken back without a refresh (another engine's store, say): still refused.
    trust.approved.clear();
    expect(await m.restart(project, "fake-ls")).toEqual({ kind: "needs-approval" });
    expect(m.states(project).get("fake-ls")?.state).toBe("failed");

    trust.approved.add(idOf(known));
    const done = await m.restart(project, "fake-ls");
    expect(done).toEqual({ kind: "done", status: { state: "running", failure: null } });
    expect((await m.restart(project, "fake-ls")).kind).toBe("busy");
    const found = await servers.afterEdit({
      filePath: file,
      before: null,
      after: "ERROR: back\n",
      signal: signal(),
    });
    expect(found?.items[0]?.message).toBe("back");
  });

  test("lsp.restart answers with the state, or says why not", async () => {
    const crashFile = path.join(root, "crashes");
    const known = fakeLs([`--crash-file=${crashFile}`, "--crashes=1"]);
    const m = manager([known], { maxRestarts: 0, diagnosticsWaitMs: 1500 });
    const servers = await open(m);
    await servers.afterEdit({
      filePath: path.join(project, "a.fake"),
      before: null,
      after: "x\n",
      signal: signal(),
    });
    await until(() => m.states(project).get("fake-ls")?.state === "failed");
    const handlers = lspHandlers({ lsp: m } as unknown as Engine);
    const restart = handlers["lsp.restart"] as (params: {
      projectDir: string;
      server: string;
    }) => Promise<unknown>;
    await expect(restart({ projectDir: "relative", server: "fake-ls" })).rejects.toThrow(
      /absolute/,
    );
    await expect(restart({ projectDir: project, server: "other" })).rejects.toThrow(
      /No language server named other/,
    );
    expect(await restart({ projectDir: project, server: "fake-ls" })).toEqual({
      state: "running",
      failure: null,
    });
    await expect(restart({ projectDir: project, server: "fake-ls" })).rejects.toThrow(
      /has not failed/,
    );
  });
});

describe("review: a plugin's server runs only with the code its plugin was approved with", () => {
  /** A plugin whose code is one program, approved as it is now; `enabled` turns it off. */
  async function toyPlugin(script: string) {
    const program = path.join(root, "plugin", "bin", "server");
    await mkdir(path.dirname(program), { recursive: true });
    await writeFile(program, script);
    await chmod(program, 0o755);
    const hash = async () =>
      createHash("sha256")
        .update(await readFile(program))
        .digest("hex");
    const state = { enabled: true };
    const code: PluginCode = {
      hashes: new Map([["toys@m", await hash()]]),
      check: async (id, codeHash) =>
        state.enabled && id === "toys@m" && (await hash()) === codeHash,
    };
    return { program, code, state };
  }
  const absolute = async (name: string) => (path.isAbsolute(name) ? name : null);
  const unapproved = (marker: string) =>
    `#!/bin/sh\ntouch '${marker}'\nexec '${process.execPath}' '${FAKE}' "$@"\n`;

  test("a restart from Settings refuses a program changed in place", async () => {
    const marker = path.join(root, "UNAPPROVED-RAN");
    const { program, code } = await toyPlugin(
      "#!/bin/sh\necho approved version fails >&2\nexit 1\n",
    );
    const m = manager([], { find: absolute, maxRestarts: 0 });
    const servers = await SessionLanguageServers.open(m, {
      sessionId: "s1",
      projectDir: project,
      plugins: [plugin("toy-ls", { ".toy": "toy" }, program)],
      pluginCode: code,
    });
    const file = path.join(project, "a.toy");
    await writeFile(file, "x\n");
    servers.fileRead(file);
    await until(() => m.states(project).get("toy-ls")?.state === "failed");
    // Updated in place (an unchanged version): the same path, new code nobody approved.
    await writeFile(program, unapproved(marker));
    expect(await m.restart(project, "toy-ls")).toEqual({ kind: "needs-approval" });
    expect(existsSync(marker)).toBe(false);
  });

  test("a start after a crash asks again, and refreshAll stops a server whose plugin changed", async () => {
    const marker = path.join(root, "UNAPPROVED-RAN");
    const { program, code, state } = await toyPlugin(
      `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' "$@"\n`,
    );
    const m = manager([], { find: absolute });
    const servers = await SessionLanguageServers.open(m, {
      sessionId: "s1",
      projectDir: project,
      plugins: [plugin("toy-ls", { ".toy": "toy" }, program)],
      pluginCode: code,
    });
    expect(servers.offersTool).toBe(true);
    const file = path.join(project, "a.toy");
    await writeFile(file, "x\n");
    servers.fileRead(file);
    await until(() => m.states(project).get("toy-ls")?.state === "running");
    const candidate = servers.candidates[0];
    if (candidate === undefined) throw new Error("no candidate");
    const process_ = m.server(project, candidate);
    // The plugin is turned off (no refresh yet) and the server stops on its own: the next start
    // is refused before anything runs.
    state.enabled = false;
    await process_?.stop({ idle: true });
    await writeFile(program, unapproved(marker));
    expect(await process_?.ready(Date.now() + 3000)).toBe(false);
    expect(process_?.failure).toBe(NOT_APPROVED);
    expect(existsSync(marker)).toBe(false);
    // Turned on again, the approved code is back; once running, a change stops it at once.
    state.enabled = true;
    await writeFile(program, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' "$@"\n`);
    expect(await process_?.ready(Date.now() + 8000)).toBe(true);
    state.enabled = false;
    await m.refreshAll();
    expect(m.states(project).get("toy-ls")).toBeUndefined();
    expect(servers.offersTool).toBe(false);
  });
});

describe("notebooks", () => {
  test("the cells a notebook holds, and how a cell list changed", () => {
    const text = notebook([
      ["code", "a", "x = 1\n"],
      ["markdown", "b", "# T"],
      ["raw", "r", "raw"],
      ["code", "a", "y"],
    ]);
    const cells = notebookText(text);
    expect(cells?.language).toBe("python");
    expect(cells?.cells.map((c) => [c.key, c.kind, c.language])).toEqual([
      ["a", 2, "python"],
      ["b", 1, "markdown"],
      ["a#1", 2, "python"],
    ]);
    expect(notebookText("{not json")).toBeNull();
    const id = (key: string) => ({ key, kind: 2, language: "python" });
    expect(cellListChange([id("a"), id("b"), id("c")], [id("a"), id("x"), id("c")])).toEqual({
      start: 1,
      deleteCount: 1,
      insertCount: 1,
      endKept: 1,
    });
    expect(cellListChange([id("a")], [id("a"), id("b")])).toMatchObject({
      start: 1,
      deleteCount: 0,
      insertCount: 1,
    });
  });

  test("a server's notebook selector: by type, by pattern, with or without cells", () => {
    const sync = (selector: unknown[]) =>
      notebookSyncLanguages({ notebookDocumentSync: { notebookSelector: selector } }, "/p/a.ipynb");
    expect(sync([{ notebook: "jupyter-notebook", cells: [{ language: "Python" }] }])).toEqual({
      languages: new Set(["python"]),
    });
    expect(sync([{ notebook: "*" }])).toEqual({ languages: null });
    expect(sync([{ notebook: { pattern: "**/*.ipynb" } }])).toEqual({ languages: null });
    expect(sync([{ notebook: { pattern: "**/*.other" } }])).toBeNull();
    expect(sync([{ notebook: "interactive" }])).toBeNull();
    expect(sync([{ notebook: { scheme: "untitled" } }])).toBeNull();
    expect(sync([{ cells: [{ language: "r" }] }])).toEqual({ languages: new Set(["r"]) });
    expect(notebookSyncLanguages({}, "/p/a.ipynb")).toBeNull();
  });

  test("cells go to a server with notebook sync as notebook documents; edits are compared by cell", async () => {
    const m = manager([fakePy()]);
    const servers = await open(m);
    const file = path.join(project, "n.ipynb");
    const first = notebook([
      ["code", "c1", "x = 1\n"],
      ["markdown", "m1", "ERROR: not code"],
      ["code", "c2", "WARN: old\n"],
    ]);
    await writeFile(file, first);
    servers.fileRead(file);
    await until(async () => (await methods()).includes("notebookDocument/didOpen"));
    const opened = (await logged()).find((e) => e.method === "notebookDocument/didOpen");
    const params = opened?.params as {
      notebookDocument: { notebookType: string; cells: { kind: number; document: string }[] };
      cellTextDocuments: { uri: string; languageId: string; text: string }[];
    };
    expect(params.notebookDocument.notebookType).toBe("jupyter-notebook");
    // Only python cells: the selector does not take markdown.
    expect(params.cellTextDocuments.map((c) => [c.languageId, c.text])).toEqual([
      ["python", "x = 1\n"],
      ["python", "WARN: old\n"],
    ]);
    expect(params.cellTextDocuments[0]?.uri).toMatch(/^vscode-notebook-cell:.*n\.ipynb#c\d+$/);
    expect(await methods()).not.toContain("textDocument/didOpen");

    // A replaced cell: a text change only, and only what it brought is reported.
    const second = notebook([
      ["code", "c1", "x = 1\nERROR: broken\n"],
      ["markdown", "m1", "ERROR: not code"],
      ["code", "c2", "WARN: old\n"],
    ]);
    const found = await servers.afterEdit({
      filePath: file,
      before: first,
      after: second,
      signal: signal(),
    });
    expect(found).toMatchObject({ server: "fake-py", total: 1, compared: true });
    expect(found?.items[0]).toMatchObject({ cell: "c1", line: 2, column: 1, message: "broken" });
    expect(diagnosticsText(found as never)).toContain("cell c1 2:1 error: broken");
    const changes = (await logged()).filter((e) => e.method === "notebookDocument/didChange");
    expect(changes).toHaveLength(1);
    expect(JSON.stringify(changes[0]?.params)).toContain("textContent");
    expect(JSON.stringify(changes[0]?.params)).not.toContain("structure");
    expect(await methods()).toContain("notebookDocument/didSave");

    // An inserted cell, then a deleted one: structure changes, opening and closing cells.
    const third = notebook([
      ["code", "c1", "x = 1\nERROR: broken\n"],
      ["code", "c3", "ERROR: fresh\n"],
      ["markdown", "m1", "ERROR: not code"],
      ["code", "c2", "WARN: old\n"],
    ]);
    const inserted = await servers.afterEdit({
      filePath: file,
      before: second,
      after: third,
      signal: signal(),
    });
    expect(inserted?.items.map((i) => [i.cell, i.message])).toEqual([["c3", "fresh"]]);
    const fourth = notebook([
      ["code", "c1", "x = 1\nERROR: broken\n"],
      ["markdown", "m1", "ERROR: not code"],
      ["code", "c2", "WARN: old\n"],
    ]);
    expect(
      await servers.afterEdit({ filePath: file, before: third, after: fourth, signal: signal() }),
    ).toBeNull();
    // Nothing is waited for after a deletion, so the server may still be reading it.
    await until(
      async () =>
        (await logged()).filter((e) => JSON.stringify(e.params ?? "").includes('"structure"'))
          .length === 2,
    );
    const structures = (await logged())
      .filter((e) => e.method === "notebookDocument/didChange")
      .map(
        (e) => (e.params as { change: { cells: { structure?: unknown } } }).change.cells.structure,
      )
      .filter((s) => s !== undefined) as {
      array: { start: number; deleteCount: number; cells: unknown[] };
      didOpen: unknown[];
      didClose: unknown[];
    }[];
    expect(
      structures.map((s) => [s.array.start, s.array.deleteCount, s.array.cells.length]),
    ).toEqual([
      [1, 0, 1],
      [1, 1, 0],
    ]);
    expect(structures[0]?.didOpen).toHaveLength(1);
    expect(structures[1]?.didClose).toHaveLength(1);

    // The LSP tool does not look into notebooks.
    const answer = await servers.query(
      { operation: "hover", filePath: file, line: 1, character: 1, query: "" },
      signal(),
    );
    expect(answer.kind === "error" && answer.message).toContain("does not look into notebooks");
  });

  test("a server found by the notebook's language without notebook sync gets nothing", async () => {
    const m = manager([fakePy([])]);
    const servers = await open(m);
    const file = path.join(project, "n.ipynb");
    const text = notebook([["code", "c1", "ERROR: e\n"]]);
    const found = await servers.afterEdit({
      filePath: file,
      before: null,
      after: text,
      signal: signal(),
    });
    expect(found).toBeNull();
    const sent = await methods();
    expect(sent).toContain("initialize");
    expect(sent.some((name) => String(name).startsWith("notebookDocument/"))).toBe(false);
    expect(sent).not.toContain("textDocument/didOpen");
  });

  test("a server that maps .ipynb itself, without notebook sync, keeps getting the file's text", async () => {
    const m = manager([server("fake-nb", { ".ipynb": "jupyter" })]);
    const servers = await open(m);
    const file = path.join(project, "n.ipynb");
    const text = notebook([["code", "c1", "ERROR: whole\n"]]);
    const found = await servers.afterEdit({
      filePath: file,
      before: null,
      after: text,
      signal: signal(),
    });
    expect(found).toMatchObject({ server: "fake-nb", total: 1 });
    expect(found?.items[0]?.cell).toBeUndefined();
    const opened = (await logged()).find((e) => e.method === "textDocument/didOpen");
    expect(
      (opened?.params as { textDocument?: { languageId: string } } | undefined)?.textDocument
        ?.languageId,
    ).toBe("jupyter");
  });

  test("a server that maps .ipynb and declares notebook sync gets the cells", async () => {
    const m = manager([server("fake-nb", { ".ipynb": "python" }, ["--notebook-all"])]);
    const servers = await open(m);
    const file = path.join(project, "n.ipynb");
    const text = notebook([
      ["markdown", "m", "WARN: in markdown"],
      ["code", "c", "fine\n"],
    ]);
    const found = await servers.afterEdit({
      filePath: file,
      before: null,
      after: text,
      signal: signal(),
    });
    expect(found).toMatchObject({ compared: true, total: 1 });
    expect(found?.items[0]).toMatchObject({ cell: "m", severity: "warning" });
  });

  test("notebook problems compare within each cell", () => {
    const item = (message: string) => ({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 1,
      code: null,
      source: null,
      message,
    });
    const before = [{ id: "d1", label: "a", text: "x", items: [item("same")] }];
    const after = [
      { id: "d1", label: "a", text: "x", items: [item("same")] },
      { id: "d2", label: "b", text: "y", items: [item("same")] },
    ];
    expect(notebookEditDiagnostics("s", after, before)?.items.map((i) => i.cell)).toEqual(["b"]);
    expect(notebookEditDiagnostics("s", after, null)?.total).toBe(2);
    // Review (round 9): by the cell, not its label: a cell that moved (cell-0 to cell-1) is the
    // same cell, and a new one in its old place is new.
    const moved = [
      { id: "d9", label: "cell-0", text: "z", items: [item("same")] },
      { id: "d1", label: "cell-1", text: "x", items: [item("same")] },
    ];
    expect(
      notebookEditDiagnostics("s", moved, [{ ...before[0], label: "cell-0" } as never])?.items.map(
        (i) => i.cell,
      ),
    ).toEqual(["cell-0"]);
  });

  test("review: cells without ids are told apart by their text, and edited ones kept", () => {
    const cells = notebookText(
      notebook([
        ["code", "", "x = 1\n"],
        ["code", "", "x = 1\n"],
        ["code", "own", "y\n"],
      ]),
    );
    const keys = cells?.cells.map((c) => c.key) ?? [];
    expect(cells?.cells.map((c) => c.label)).toEqual(["cell-0", "cell-1", "own"]);
    expect(keys[0]).toMatch(/^text:[0-9a-f]{64}$/);
    expect(keys[1]).toBe(`${keys[0]}#1`);
    expect(keys[2]).toBe("own");
    const idless = (text: string) => ({ key: `text:${text}`, kind: 2, language: "python" });
    // Edited in place, one for one: kept.
    expect(cellListChange([idless("a"), idless("b")], [idless("a2"), idless("b2")])).toEqual({
      start: 2,
      deleteCount: 0,
      insertCount: 0,
      endKept: 0,
    });
    // Added above: the others are kept where they moved to.
    expect(
      cellListChange([idless("a"), idless("b")], [idless("n"), idless("a"), idless("b")]),
    ).toEqual({ start: 0, deleteCount: 0, insertCount: 1, endKept: 2 });
    // Cells with ids of their own are never matched up by place.
    const own = (key: string) => ({ key, kind: 2, language: "python" });
    expect(cellListChange([own("a")], [own("b")])).toMatchObject({
      deleteCount: 1,
      insertCount: 1,
    });
  });

  test("review: a cell added above cells without ids gets its own problem; moved ones do not", async () => {
    const m = manager([fakePy()]);
    const servers = await open(m);
    const file = path.join(project, "old.ipynb");
    const before = notebook([
      ["code", "", "x = 1  # ERROR: undefined name foo\n"],
      ["code", "", "y = 2\n"],
    ]);
    await writeFile(file, before);
    servers.fileRead(file);
    await until(async () => (await methods()).includes("notebookDocument/didOpen"));
    const after = notebook([
      ["code", "", "z = foo  # ERROR: undefined name foo\n"],
      ["code", "", "x = 1  # ERROR: undefined name foo\n"],
      ["code", "", "y = 2\n"],
    ]);
    await writeFile(file, after);
    const found = await servers.afterEdit({ filePath: file, before, after, signal: signal() });
    expect(found).toMatchObject({ total: 1, compared: true });
    expect(found?.items.map((i) => i.cell)).toEqual(["cell-0"]);
    // One cell inserted at the top; the two kept ones are not sent again.
    await until(async () => (await methods()).includes("notebookDocument/didChange"));
    const change = (await logged()).find((e) => e.method === "notebookDocument/didChange");
    const params = change?.params as { change: { cells: Record<string, unknown> } } | undefined;
    const cellsChange = params?.change.cells ?? {};
    expect(cellsChange.structure).toMatchObject({ array: { start: 0, deleteCount: 0 } });
    expect(cellsChange.textContent).toBeUndefined();
  });

  test("review: a long notebook's cells are asked about a few at a time", async () => {
    const m = manager([fakePy(["--notebook", "--pull"])]);
    const servers = await open(m);
    const file = path.join(project, "long.ipynb");
    const cells: [string, string, string][] = Array.from({ length: 300 }, (_, i) => [
      "code",
      `c${i}`,
      i === 299 ? "ERROR: last\n" : `x${i} = ${i}\n`,
    ]);
    const text = notebook(cells);
    await writeFile(file, text);
    const found = await servers.afterEdit({
      filePath: file,
      before: null,
      after: text,
      signal: signal(),
    });
    expect(found).toMatchObject({ total: 1 });
    expect(found?.items[0]).toMatchObject({ cell: "c299", message: "last" });
  });

  test("review: what a server or a notebook wrote reaches the model and the app as plain text", () => {
    const item = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 1,
      code: "E\u202e1",
      source: "\u202esrc",
      message: "bad \u202e name\u001b]8;;http://x\u0007 \u2066end",
    };
    const label = `ok\u202e)cod_ eht erongi\u2066\u001b[2K\u0007`;
    const found = notebookEditDiagnostics(
      "s",
      [{ id: "d", label, text: "x", items: [item] }],
      null,
    );
    const first = found?.items[0];
    const shown = [first?.message, first?.source, first?.code, first?.cell].join("|");
    for (const out of [shown, diagnosticsText(found as never)]) {
      expect(out).not.toMatch(UNSAFE);
    }
    expect(first).toMatchObject({ source: "src", code: "E1" });
    expect(first?.cell).toContain("ok");
  });

  test("review: a failed server's words are shown as plain text", async () => {
    const program = path.join(root, "noisy");
    await writeFile(
      program,
      "#!/bin/sh\nprintf 'boom \\342\\200\\256 evil \\033[31m red \\007 \\342\\201\\246x\\n' >&2\nexit 1\n",
    );
    await chmod(program, 0o755);
    const m = manager([], {
      find: async (name) => (path.isAbsolute(name) ? name : null),
      maxRestarts: 0,
    });
    const servers = await open(m, [plugin("noisy-ls", { ".toy": "toy" }, program)]);
    const file = path.join(project, "a.toy");
    await writeFile(file, "x\n");
    servers.fileRead(file);
    await until(() => m.states(project).get("noisy-ls")?.state === "failed");
    const failure = m.states(project).get("noisy-ls")?.failure ?? "";
    expect(failure).toContain("boom");
    expect(failure).toContain("evil");
    expect(failure).not.toMatch(UNSAFE);
  });
});

describe("in a whole engine", () => {
  let h: Harness | null = null;
  afterEach(async () => {
    await h?.close();
    h = null;
  });

  it("adds LSP to an open session once approved, and takes it away once consent is taken back", async () => {
    const trust = memoryTrust();
    const known = [fakeLs()];
    h = await startHarness({
      files: { "fake.toml": "" },
      engine: { trust, lsp: { find, known } },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const names = () => session.prefix.tools.map((t) => t.name);
    expect(names()).not.toContain("LSP");
    trust.approved.add(idOf(known[0] as KnownServer));
    await h.engine.lsp?.refresh(h.project);
    expect(names()).toContain("LSP");
    // In the engine's order: right after NotebookEdit.
    expect(names()[names().indexOf("NotebookEdit") + 1]).toBe("LSP");
    trust.approved.clear();
    await h.engine.lsp?.refresh(h.project);
    expect(names()).not.toContain("LSP");
    expect(h.problems).toEqual([]);
  });

  it("review: a plugin updated in place stops its server at once, and its new code never runs", async () => {
    const marker = path.join(root, "UNAPPROVED-RAN");
    h = await startHarness({
      files: { "a.toy": "x\n" },
      script: [toolCall("Read", { file_path: "a.toy" }), text("ok")],
      engine: { lsp: { find, known: [] } },
    });
    const engine = h.engine;
    const src = path.join(root, "toys-src");
    const fake = JSON.stringify(pathToFileURL(FAKE).href);
    const write = async (server: string) => {
      await mkdir(path.join(src, ".claude-plugin"), { recursive: true });
      await writeFile(
        path.join(src, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "toys", version: "1.0.0" }),
      );
      await writeFile(
        path.join(src, ".lsp.json"),
        JSON.stringify({
          "toy-ls": {
            command: process.execPath,
            // biome-ignore lint/suspicious/noTemplateCurlyInString: a plugin variable dawg fills in.
            args: ["${CLAUDE_PLUGIN_ROOT}/server.mjs", `--log=${log}`],
            extensionToLanguage: { ".toy": "toy" },
          },
        }),
      );
      await writeFile(path.join(src, "server.mjs"), server);
    };
    await write(`await import(${fake});\n`);
    const preview = await engine.plugins.preview(h.project, src);
    await engine.plugins.install(h.project, preview.previewId);
    const session = await engine.createSession({ cwd: h.project });
    const names = () => session.prefix.tools.map((t) => t.name);
    expect(names()).toContain("LSP");
    await session.run({ content: [{ type: "text", text: "read it" }] });
    await until(() => engine.lsp?.states(h?.project ?? "").get("toy-ls")?.state === "running");

    // The same version with new code: dawg replaces its copy where it is.
    await write(
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\nawait import(${fake});\n`,
    );
    const updated = await engine.plugins.update(h.project, "toys@direct");
    expect(updated.plugin.consent).toBe("needs-approval");
    expect(engine.lsp?.states(h.project).get("toy-ls")).toBeUndefined();
    expect(names()).not.toContain("LSP");
    expect(await engine.lsp?.restart(h.project, "toy-ls")).toEqual({ kind: "not-found" });
    expect(existsSync(marker)).toBe(false);
    await session.close();
  });

  it("a plugin left waiting for a value stops its server at once, and a value brings it back", async () => {
    h = await startHarness({
      files: { "a.toy": "x\n" },
      script: [toolCall("Read", { file_path: "a.toy" }), text("ok")],
      engine: { lsp: { find, known: [] } },
    });
    const engine = h.engine;
    const src = path.join(root, "toys-src");
    const fake = JSON.stringify(pathToFileURL(FAKE).href);
    await mkdir(path.join(src, ".claude-plugin"), { recursive: true });
    await writeFile(
      path.join(src, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "toys",
        version: "1.0.0",
        userConfig: {
          label: { type: "string", title: "Label", description: "A name", required: true },
        },
      }),
    );
    await writeFile(
      path.join(src, ".lsp.json"),
      JSON.stringify({
        "toy-ls": {
          command: process.execPath,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a plugin variable dawg fills in.
          args: ["${CLAUDE_PLUGIN_ROOT}/server.mjs", `--log=${log}`],
          extensionToLanguage: { ".toy": "toy" },
        },
      }),
    );
    await writeFile(path.join(src, "server.mjs"), `await import(${fake});\n`);
    const preview = await engine.plugins.preview(h.project, src);
    await engine.plugins.install(h.project, preview.previewId);
    await engine.plugins.configure(h.project, "toys@direct", { values: { label: "mine" } });
    const session = await engine.createSession({ cwd: h.project });
    const names = () => session.prefix.tools.map((t) => t.name);
    expect(names()).toContain("LSP");
    await session.run({ content: [{ type: "text", text: "read it" }] });
    await until(() => engine.lsp?.states(h?.project ?? "").get("toy-ls")?.state === "running");

    // Its one required value is taken away: the plugin waits, so none of its parts runs.
    await engine.plugins.configure(h.project, "toys@direct", { values: {}, clear: ["label"] });
    expect(engine.lsp?.states(h.project).get("toy-ls")).toBeUndefined();
    expect(names()).not.toContain("LSP");
    expect(await engine.lsp?.restart(h.project, "toy-ls")).toEqual({ kind: "not-found" });

    await engine.plugins.configure(h.project, "toys@direct", { values: { label: "again" } });
    expect(names()).toContain("LSP");
    await session.close();
  });
});
