/**
 * Language servers (Phase 5 spec, "Notebook editing and LSP diagnostics"), against a small fake
 * server that speaks LSP over stdio (__fixtures__/fake-server.mjs): framing, the problems an edit
 * brought, definitions and references, crash and restart, a server that never answers, consent
 * asked and remembered, a plugin's server, the environment servers get, and the report.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { KnownServer, PluginLspServer } from "@dawg/compat";
import { text, toolCall } from "@dawg/mock-model";
import type { CodeApproval, CompatItem } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it, test } from "vitest";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import { createTestToolContext } from "../testing/context.ts";
import { formatAnswer } from "../tools/lsp/format.ts";
import { lspTool } from "../tools/lsp/lsp.ts";
import type { CodeTrust } from "../trust/index.ts";
import { createTrustStore } from "../trust/index.ts";
import { withDiagnostics } from "./after-edit.ts";
import { characterColumn, editDiagnostics, introduced, utf16Offset } from "./diagnostics.ts";
import { encodeMessage, FrameError, FrameReader } from "./jsonrpc.ts";
import { DEFAULT_LSP_OPTIONS, LspManager, type LspManagerOptions } from "./manager.ts";
import { withLanguageServers } from "./report.ts";
import { type LspDiagnostic, readDiagnostics } from "./server.ts";
import { SessionLanguageServers } from "./session-servers.ts";
import { languageServerDefinitions, languageServerId } from "./trust.ts";

const FAKE = fileURLToPath(new URL("./__fixtures__/fake-server.mjs", import.meta.url));

let root: string;
let home: string;
let project: string;
let log: string;
const managers: LspManager[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-lsp-"));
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

function known(extra: string[] = []): KnownServer[] {
  return [
    {
      name: "fake-ls",
      label: "Fake",
      args: [FAKE, `--log=${log}`, ...extra],
      extensions: { ".fake": "fakelang" },
      markers: ["fake.toml"],
      install: "it is a test",
    },
  ];
}

/** The fake server runs under this Node; nothing on the Mac's PATH is looked at. */
const find = async (name: string) =>
  name === "fake-ls" || name === process.execPath ? process.execPath : null;

/** Consent by hash, kept in memory. */
function memoryTrust(approved = new Set<string>()): CodeTrust & { approved: Set<string> } {
  return {
    approved,
    approval: async (): Promise<CodeApproval | null> => null,
    decide: async () => true,
    allows: async () => false,
    allowsDefinition: async (_source, id) => approved.has(id),
  };
}

const fakeId = (extra: string[] = []) =>
  languageServerId("fake-ls", process.execPath, known(extra)[0]?.args ?? []);

function manager(options: Partial<LspManagerOptions> & { trust?: CodeTrust } = {}): LspManager {
  const made = new LspManager({
    homeDir: home,
    trust: options.trust ?? memoryTrust(new Set([fakeId()])),
    find,
    known: known(),
    env: { PATH: process.env.PATH ?? "", HOME: home, SECRET_TOKEN: "do-not-pass", GOPATH: "/go" },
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

const signal = () => new AbortController().signal;

describe("framing", () => {
  test("messages split across chunks, and several in one chunk, are read whole", () => {
    const reader = new FrameReader();
    const one = encodeMessage({ id: 1, result: "é" });
    const two = encodeMessage({ method: "x" });
    const both = Buffer.concat([one, two]);
    expect(reader.push(both.subarray(0, 5))).toEqual([]);
    expect(reader.push(both.subarray(5, one.length + 3))).toEqual([{ id: 1, result: "é" }]);
    expect(reader.push(both.subarray(one.length + 3))).toEqual([{ method: "x" }]);
  });

  test("what is not LSP is refused: no length, a length too large, headers without end", () => {
    expect(() => new FrameReader().push(Buffer.from("Foo: 1\r\n\r\n{}"))).toThrow(FrameError);
    expect(() => new FrameReader().push(Buffer.from("Content-Length: 999999999\r\n\r\n"))).toThrow(
      /larger/,
    );
    expect(() => new FrameReader().push(Buffer.alloc(70 * 1024, 65))).toThrow(/too long/);
    expect(() => new FrameReader().push(Buffer.from("Content-Length: 2\r\n\r\nno"))).toThrow(
      /not JSON/,
    );
  });
});

describe("problems after an edit", () => {
  const item = (message: string, severity: number | null, line = 0): LspDiagnostic => ({
    range: { start: { line, character: 0 }, end: { line, character: 1 } },
    severity,
    code: null,
    source: "t",
    message,
  });

  test("only the problems the edit brought, counted; information and hints left out", () => {
    const before = [item("a", 1), item("b", 2)];
    const after = [item("a", 1, 5), item("a", 1, 6), item("b", 2, 7), item("c", 3), item("d", 4)];
    expect(introduced(after, before).map((d) => d.message)).toEqual(["a", "c", "d"]);
    const found = editDiagnostics("srv", after, before, "x\n".repeat(10));
    expect(found).toMatchObject({ server: "srv", total: 1, compared: true });
    expect(found?.items.map((d) => [d.message, d.line])).toEqual([["a", 7]]);
    expect(editDiagnostics("srv", [item("c", 3)], [], "x")).toBeNull();
    // Not known before: every error and warning.
    expect(editDiagnostics("srv", after, null, "x")?.total).toBe(3);
  });

  test("columns count characters, as Read does, not UTF-16 units", () => {
    const line = "🎉🎉 x";
    expect(characterColumn(line, 5)).toBe(4);
    expect(utf16Offset(line, 4)).toBe(5);
    const many = Array.from({ length: 30 }, (_, i) => item(`m${i}`, 1, i));
    const found = editDiagnostics("srv", many, [], "y\n".repeat(40));
    expect(found?.items).toHaveLength(20);
    expect(found?.total).toBe(30);
  });

  test("an edit's result gets the problems as text and on the diff", async () => {
    const { ctx, cleanup } = await createTestToolContext();
    const withServers = {
      ...ctx,
      lsp: {
        fileRead: () => {},
        query: async () => ({ kind: "error" as const, message: "no" }),
        afterEdit: async () => ({
          server: "srv",
          items: [
            {
              line: 2,
              column: 3,
              severity: "error" as const,
              message: "boom",
              source: "ts",
              code: "2304",
            },
          ],
          total: 1,
          compared: true,
        }),
      },
    };
    const out = await withDiagnostics(
      withServers,
      { filePath: "/x.ts", before: "a", after: "b" },
      {
        content: [{ type: "text", text: "Edited." }],
        display: {
          kind: "diff",
          filePath: "/x.ts",
          created: false,
          hunks: [],
          additions: 0,
          deletions: 0,
        },
      },
    );
    const text = out.content[0]?.type === "text" ? out.content[0].text : "";
    expect(text).toContain("Edited.\n\nThe language server srv reports 1 new problem");
    expect(text).toContain("2:3 error: boom [ts 2304]");
    expect(out.display?.kind === "diff" && out.display.diagnostics?.total).toBe(1);
    // A failing server leaves the result alone.
    const failing = {
      ...withServers,
      lsp: { ...withServers.lsp, afterEdit: async () => Promise.reject(new Error("x")) },
    };
    const same = await withDiagnostics(
      failing,
      { filePath: "/x", before: null, after: "" },
      {
        content: [{ type: "text", text: "Created." }],
      },
    );
    expect(same.content).toEqual([{ type: "text", text: "Created." }]);
    await cleanup();
  });
});

describe("the fake server", () => {
  test("diagnostics after an edit: only the new ones, once the file was read", async () => {
    const m = manager();
    const servers = await open(m);
    expect(servers.offersTool).toBe(true);
    const file = path.join(project, "a.fake");
    const before = "function foo() {}\nWARN: old one\nINFO: noise\n";
    await writeFile(file, before);
    servers.fileRead(file);
    const server = m.server(project, servers.candidates[0] as never);
    await until(() => server?.known(file, before) != null);
    const after = `${before}ERROR: something broke\n`;
    await writeFile(file, after);
    const found = await servers.afterEdit({ filePath: file, before, after, signal: signal() });
    expect(found).toEqual({
      server: "fake-ls",
      items: [
        {
          line: 4,
          column: 1,
          severity: "error",
          message: "something broke",
          source: "fake",
          code: "E1",
        },
      ],
      total: 1,
      compared: true,
    });
    // The server asked for its settings, and was told the file was saved.
    const methods = (await logged()).map((entry) => entry.method);
    expect(methods).toContain("textDocument/didSave");
    expect((await logged()).some((entry) => entry.answer === "config-1")).toBe(true);
  });

  test("a file it never saw is asked about as it was first; a new file had nothing", async () => {
    const m = manager();
    const servers = await open(m);
    const file = path.join(project, "b.fake");
    const text = "WARN: was here\nERROR: and this\n";
    await writeFile(file, text);
    const unseen = await servers.afterEdit({
      filePath: file,
      before: "WARN: was here\n",
      after: text,
      signal: signal(),
    });
    expect(unseen).toMatchObject({ compared: true, total: 1, items: [{ message: "and this" }] });
    const fresh = path.join(project, "c.fake");
    const created = await servers.afterEdit({
      filePath: fresh,
      before: null,
      after: "ERROR: new\n",
      signal: signal(),
    });
    expect(created).toMatchObject({ compared: true, total: 1 });
    // Not its type, and outside the project: nothing, at once.
    expect(
      await servers.afterEdit({
        filePath: path.join(project, "x.txt"),
        before: null,
        after: "",
        signal: signal(),
      }),
    ).toBeNull();
  });

  test("a server that answers diagnostic requests is asked rather than waited for", async () => {
    const m = manager({
      known: known(["--pull"]),
      trust: memoryTrust(new Set([fakeId(["--pull"])])),
    });
    const servers = await open(m);
    const file = path.join(project, "p.fake");
    const found = await servers.afterEdit({
      filePath: file,
      before: null,
      after: "ERROR: pulled\n",
      signal: signal(),
    });
    expect(found?.items[0]?.message).toBe("pulled");
    expect((await logged()).map((e) => e.method)).toContain("textDocument/diagnostic");
  });

  test("definition, references, hover and symbols, through the LSP tool", async () => {
    const m = manager();
    const servers = await open(m);
    const file = path.join(project, "d.fake");
    await writeFile(file, "function foo() {}\nfoo();\n  foo();\n");
    const { ctx, cleanup } = await createTestToolContext({ cwd: project });
    const run = (input: Record<string, unknown>) =>
      lspTool.execute({ file_path: file, ...input } as never, { ...ctx, lsp: servers });
    const text = (out: Awaited<ReturnType<typeof run>>) =>
      out.content.map((p) => (p.type === "text" ? p.text : "")).join("");

    const def = await run({ operation: "goToDefinition", line: 3, character: 4 });
    expect(def.isError).toBeUndefined();
    expect(text(def)).toContain("d.fake:1:10  function foo() {}");
    const refs = await run({ operation: "findReferences", line: 1, character: 10 });
    expect(text(refs)).toContain("3 references");
    expect(text(refs)).toContain("d.fake:3:3  foo();");
    expect(refs.display).toMatchObject({ kind: "search", resultCount: 3 });
    expect(text(await run({ operation: "hover", line: 2, character: 1 }))).toContain(
      "**foo**: a fake symbol",
    );
    expect(text(await run({ operation: "documentSymbol" }))).toContain("function foo, line 1");
    expect(text(await run({ operation: "workspaceSymbol", query: "fo" }))).toContain(
      "function foo",
    );
    expect(text(await run({ operation: "incomingCalls", line: 1, character: 10 }))).toContain(
      "Calls to function foo",
    );
    // Asked wrongly: said so, without a request.
    const missing = await run({ operation: "hover" });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("needs line and character");
    const past = await run({ operation: "hover", line: 40, character: 1 });
    expect(text(past)).toContain("past the end");
    await cleanup();
  });

  test("places outside the working folders are named without their code", async () => {
    const outside = path.join(root, "elsewhere.fake");
    await writeFile(outside, "secret line\n");
    const { ctx, cleanup } = await createTestToolContext({ cwd: project });
    const answer = await formatAnswer(
      "findReferences",
      {
        server: "s",
        result: [
          {
            uri: `file://${outside}`,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          },
        ],
      },
      "x",
      ctx,
    );
    expect(answer.text).toContain(`${outside}:1:1`);
    expect(answer.text).not.toContain("secret line");
    await cleanup();
  });

  test("answers are judged as Reads: denied files left out, asked-about ones without code", async () => {
    // Review (round 6): hover, workspaceSymbol and places quoted files a Read deny rule covers.
    const allowed = path.join(project, "ok.fake");
    const asked = path.join(project, "asked.fake");
    const denied = path.join(project, "secrets.fake");
    await writeFile(allowed, "function ok() {}\n");
    await writeFile(asked, "function maybe() {}\n");
    await writeFile(denied, 'const API_KEY = "sk-live-secret"\n');
    const verdicts: Record<string, "allow" | "ask" | "deny"> = {
      [allowed]: "allow",
      [asked]: "ask",
      [denied]: "deny",
    };
    const { ctx, cleanup } = await createTestToolContext({ cwd: project });
    const judged = { ...ctx, readDecision: (file: string) => verdicts[file] ?? "ask" };
    const at = (file: string) => ({
      uri: `file://${file}`,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    });
    const ask = (operation: never, answer: Record<string, unknown>) =>
      formatAnswer(operation, { server: "s", result: null, ...answer }, "x.fake:1:1", judged);

    const refs = await ask("findReferences" as never, {
      result: [at(allowed), at(asked), at(denied)],
    });
    expect(refs.text).toContain("2 references");
    expect(refs.text).toContain("ok.fake:1:1  function ok() {}");
    expect(refs.text).toContain("asked.fake:1:1");
    expect(refs.text).not.toContain("function maybe");
    expect(refs.text).not.toContain("secrets.fake");
    expect(refs.text).not.toContain("sk-live");
    expect(refs.text).toContain("(1 place in files your permission rules keep from being read");
    expect(refs.count).toBe(2);
    const onlyDenied = await ask("goToDefinition" as never, { result: [at(denied)] });
    expect(onlyDenied.text).toContain("in a file your permission rules keep from being read");
    expect(onlyDenied.text).not.toContain("secrets.fake");

    const symbols = await ask("workspaceSymbol" as never, {
      result: [
        { name: "API_KEY", kind: 14, location: at(denied) },
        { name: "ok", kind: 12, location: at(allowed) },
      ],
    });
    expect(symbols.text).toContain("function ok — ok.fake:1:1");
    expect(symbols.text).not.toContain("API_KEY");
    expect(symbols.text).toContain("(1 symbol in files your permission rules keep");
    const calls = await ask("incomingCalls" as never, {
      item: { name: "ok", kind: 12, ...at(allowed) },
      result: [{ from: { name: "leak", kind: 12, ...at(denied) }, fromRanges: [] }],
    });
    expect(calls.text).not.toContain("leak");
    expect(calls.text).toContain("(1 call in files your permission rules keep");

    const hover = { result: { contents: { kind: "markdown", value: '"sk-live-secret"' } } };
    const heldDenied = await ask("hover" as never, { ...hover, definition: [at(denied)] });
    expect(heldDenied.text).toContain("is not shown");
    expect(heldDenied.text).not.toContain("sk-live");
    expect(heldDenied.text).not.toContain("secrets.fake");
    const heldAsked = await ask("hover" as never, { ...hover, definition: [at(asked)] });
    expect(heldAsked.text).toContain("is not shown: the symbol is defined in asked.fake:1");
    expect(heldAsked.text).not.toContain("sk-live");
    const unknown = await ask("hover" as never, { ...hover, definitionError: "timed out" });
    expect(unknown.text).toContain("is not shown");
    expect((await ask("hover" as never, { ...hover, definition: [at(allowed)] })).text).toContain(
      "sk-live-secret",
    );
    // A keyword or builtin: no definition, so nothing to keep back.
    expect((await ask("hover" as never, { ...hover, definition: null })).text).toContain(
      "sk-live-secret",
    );
    await cleanup();
  });

  test("a link inside the project to a file outside is judged where it leads", async () => {
    const outside = path.join(root, "dot-ssh");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "id_ed25519"), "PRIVATE KEY LINE\n");
    await symlink(outside, path.join(project, "keys"));
    const target = path.join(project, "keys", "id_ed25519");
    const { ctx, cleanup } = await createTestToolContext({ cwd: project });
    // Without the session's decision, links are resolved here; with it, its answer counts.
    for (const judged of [
      { ...ctx, readDecision: undefined },
      { ...ctx, readDecision: (file: string) => (file === target ? "ask" : "allow") as "ask" },
    ]) {
      const answer = await formatAnswer(
        "goToDefinition",
        {
          server: "s",
          result: [
            {
              uri: `file://${target}`,
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            },
          ],
        },
        "x",
        judged,
      );
      expect(answer.text).toContain("keys/id_ed25519:1:1");
      expect(answer.text).not.toContain("PRIVATE KEY");
    }
    await cleanup();
  });

  test("the problems after an edit carry nothing from related information", () => {
    const [problem] = readDiagnostics([
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        message: "x is wrong",
        relatedInformation: [
          {
            location: { uri: "file:///p/secrets.ts", range: {} },
            message: "sk-live-secret is here",
          },
        ],
      },
    ]);
    expect(Object.keys(problem ?? {}).sort()).toEqual([
      "code",
      "message",
      "range",
      "severity",
      "source",
    ]);
    expect(JSON.stringify(problem)).not.toContain("sk-live");
  });

  test("a crash: started again after a pause, a few times at most, then failed", async () => {
    const crashFile = path.join(root, "crashes");
    const m = manager({
      known: known([`--crash-file=${crashFile}`, "--crashes=1"]),
      trust: memoryTrust(new Set([fakeId([`--crash-file=${crashFile}`, "--crashes=1"])])),
      diagnosticsWaitMs: 1500,
    });
    const servers = await open(m);
    const file = path.join(project, "e.fake");
    // The first open kills it; the edit gets nothing, quickly.
    const first = await servers.afterEdit({
      filePath: file,
      before: null,
      after: "ERROR: one\n",
      signal: signal(),
    });
    expect(first).toBeNull();
    const server = m.server(project, servers.candidates[0] as never);
    await until(() => server?.state === "crashed");
    expect(server?.failure).toContain("exited with code 3");
    await new Promise((resolve) => setTimeout(resolve, 80));
    const second = await servers.afterEdit({
      filePath: file,
      before: null,
      after: "ERROR: two\n",
      signal: signal(),
    });
    expect(second?.items[0]?.message).toBe("two");

    const always = path.join(root, "always");
    const args = [`--crash-file=${always}`, "--crashes=99"];
    const m2 = manager({
      known: known(args),
      trust: memoryTrust(new Set([fakeId(args)])),
      maxRestarts: 1,
    });
    const s2 = await open(m2, [], "s2");
    const srv = m2.server(project, s2.candidates[0] as never);
    for (let i = 0; i < 3; i += 1) {
      await s2.afterEdit({ filePath: file, before: null, after: "x", signal: signal() });
      await until(() => srv?.state === "crashed" || srv?.state === "failed");
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    expect(srv?.state).toBe("failed");
    expect(m2.states(project).get("fake-ls")?.state).toBe("failed");
    const answer = await s2.query(
      { operation: "hover", filePath: file, line: 1, character: 1, query: "" },
      signal(),
    );
    expect(answer).toMatchObject({ kind: "error" });
  });

  test("a server that never answers: the edit waits only its bound, the tool says why", async () => {
    const m = manager({
      known: known(["--hang"]),
      trust: memoryTrust(new Set([fakeId(["--hang"])])),
      startupTimeoutMs: 400,
      diagnosticsWaitMs: 300,
      maxRestarts: 0,
    });
    const servers = await open(m);
    const file = path.join(project, "h.fake");
    await writeFile(file, "x\n");
    const started = Date.now();
    const found = await servers.afterEdit({
      filePath: file,
      before: null,
      after: "x\n",
      signal: signal(),
    });
    expect(found).toBeNull();
    expect(Date.now() - started).toBeLessThan(1500);
    const answer = await servers.query(
      { operation: "hover", filePath: file, line: 1, character: 1, query: "" },
      signal(),
    );
    expect(answer.kind).toBe("error");
    expect(answer.kind === "error" && answer.message).toMatch(/not running|still starting/);
    await until(() => m.states(project).get("fake-ls")?.state === "failed");
    expect(m.states(project).get("fake-ls")?.failure).toContain("did not answer initialize");
  });

  test("consent: nothing runs until approved, and the approval is remembered", async () => {
    const storeRoot = path.join(home, ".dawg");
    const trust = createTrustStore({ storeRoot, homeDir: home });
    const file = path.join(project, "f.fake");
    await writeFile(file, "ERROR: x\n");
    const m = manager({ trust });
    const waiting = await open(m);
    expect(waiting.offersTool).toBe(false);
    expect(
      await waiting.afterEdit({
        filePath: file,
        before: null,
        after: "ERROR: x\n",
        signal: signal(),
      }),
    ).toBeNull();
    const asked = await waiting.query(
      { operation: "hover", filePath: file, line: 1, character: 1, query: "" },
      signal(),
    );
    expect(asked.kind === "error" && asked.message).toContain("waits for the person's approval");
    expect(existsSync(log)).toBe(false);

    // The definition the trust dialog lists, under the hash the manager checks.
    const defs = await languageServerDefinitions({
      projectDir: project,
      homeDir: home,
      find,
      known: known(),
    });
    expect(defs).toHaveLength(1);
    expect(defs[0]?.hash).toBe(fakeId());
    expect(defs[0]?.item).toMatchObject({
      kind: "other",
      name: "Language server: fake-ls",
      status: "needs-approval",
      source: { path: process.execPath, origin: "dawg", scope: "project" },
    });
    // Approved as the store keeps it; a new store and manager read it back.
    await mkdir(storeRoot, { recursive: true });
    await writeFile(
      path.join(storeRoot, "trust.json"),
      JSON.stringify({
        version: 1,
        user: { approved: [], off: [] },
        projects: { [project]: { approved: [fakeId()], off: [] } },
      }),
    );
    const again = manager({ trust: createTrustStore({ storeRoot, homeDir: home }) });
    const approved = await open(again, [], "s9");
    expect(approved.offersTool).toBe(true);
    const found = await approved.afterEdit({
      filePath: file,
      before: null,
      after: "ERROR: x\n",
      signal: signal(),
    });
    expect(found?.total).toBe(1);
  });

  test("a plugin's server runs under the plugin's approval, with its env and no secrets", async () => {
    const pluginRoot = path.join(root, "plugin");
    const plugin: PluginLspServer = {
      name: "toy",
      plugin: "toys",
      source: {
        path: path.join(pluginRoot, ".lsp.json"),
        origin: "dawg",
        scope: "user",
        plugin: "toys@m",
      },
      config: {
        command: process.execPath,
        args: [FAKE, `--log=${log}`],
        extensionToLanguage: { ".toy": "toy" },
        transport: "stdio",
        env: { CLAUDE_PLUGIN_ROOT: pluginRoot, TOY_MODE: "on" },
        initializationOptions: undefined,
        settings: { fake: { level: 2 } },
        workspaceFolder: null,
        startupTimeout: null,
        shutdownTimeout: null,
        requestTimeout: null,
        restartOnCrash: true,
        maxRestarts: null,
        diagnostics: true,
      },
      written: {},
    };
    // No consent for the well-known servers at all.
    const m = manager({ trust: memoryTrust() });
    const servers = await open(m, [plugin]);
    expect(servers.offersTool).toBe(true);
    expect(servers.candidates.map((c) => c.key)).toEqual(["plugin:toys:toy", "dawg:fake-ls"]);
    const file = path.join(project, "t.toy");
    const found = await servers.afterEdit({
      filePath: file,
      before: null,
      after: "WARN: toy\n",
      signal: signal(),
    });
    expect(found).toMatchObject({ server: "toy", total: 1 });
    const entries = await logged();
    const env = entries.find((e) => Array.isArray(e.env))?.env as string[];
    expect(env).toContain("TOY_MODE");
    expect(env).toContain("CLAUDE_PLUGIN_ROOT");
    expect(env).toContain("GOPATH");
    expect(env).toContain("PATH");
    expect(env).not.toContain("SECRET_TOKEN");
    expect(entries.find((e) => e.cwd !== undefined)?.cwd).toBe(await realpathOf(project));
    expect(entries.find((e) => e.answer === "config-1")?.result).toEqual([{ level: 2 }]);
    // The fake server's files are not offered to the plugin's, nor the other way round.
    expect(
      await servers.afterEdit({
        filePath: path.join(project, "z.fake"),
        before: null,
        after: "ERROR: q\n",
        signal: signal(),
      }),
    ).toBeNull();
  });

  test("the project's last session closing stops its servers; idling stops them too", async () => {
    const m = manager({ idleMs: 1000 });
    const a = await open(m, [], "a");
    const b = await open(m, [], "b");
    const file = path.join(project, "g.fake");
    await a.afterEdit({ filePath: file, before: null, after: "x\n", signal: signal() });
    const server = m.server(project, a.candidates[0] as never);
    expect(server?.state).toBe("running");
    await a.release();
    expect(server?.state).toBe("running");
    await b.release();
    expect(server?.state).toBe("stopped");
    expect((await logged()).map((e) => e.method)).toContain("shutdown");

    const c = await open(m, [], "c");
    await c.afterEdit({ filePath: file, before: null, after: "y\n", signal: signal() });
    const next = m.server(project, c.candidates[0] as never);
    expect(next?.state).toBe("running");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await m.stopIdle();
    expect(next?.state).toBe("idle");
  });
});

describe("consent for a server's program (review, round 6)", () => {
  // The store looks programs up as the engine does: PATH first. Each test sets its own PATH.
  const realPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = realPath;
  });

  async function program(dir: string, body = "#!/bin/sh\n"): Promise<string> {
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "typescript-language-server");
    await writeFile(file, body, { mode: 0o755 });
    return file;
  }

  test("two environments finding two programs do not take turns asking", async () => {
    await writeFile(path.join(project, "package.json"), "{}");
    const cliBin = path.join(root, "cli-bin");
    const appBin = path.join(root, "app-bin");
    await program(cliBin);
    await program(appBin);
    const store = createTrustStore({ storeRoot: path.join(home, ".dawg"), homeDir: home });
    const as = async (bin: string) => {
      process.env.PATH = bin;
      return store.approval(project);
    };
    const cli = await as(cliBin);
    expect(cli?.approved).toBe(false);
    await store.decide(project, cli?.hash ?? "", true);
    const app = await as(appBin);
    expect(app?.approved).toBe(false);
    await store.decide(project, app?.hash ?? "", true);
    // Approving in the app kept the terminal's program approved, and the other way round.
    expect((await as(cliBin))?.approved).toBe(true);
    expect((await as(appBin))?.approved).toBe(true);
    // Turning one down drops only that one.
    const again = await as(appBin);
    await store.decide(project, again?.hash ?? "", false);
    expect((await as(appBin))?.approved).toBe(false);
    expect((await as(cliBin))?.approved).toBe(true);
  });

  test("the note says what a server may do; a program in the project is approved with its content", async () => {
    await writeFile(path.join(project, "package.json"), "{}");
    const inside = await program(path.join(project, "node_modules", ".bin"));
    // Found through a folder outside the project that links into it: judged where it leads.
    await symlink(path.join(project, "node_modules", ".bin"), path.join(root, "linked-bin"));
    const store = createTrustStore({ storeRoot: path.join(home, ".dawg"), homeDir: home });
    for (const bin of [path.join(project, "node_modules", ".bin"), path.join(root, "linked-bin")]) {
      process.env.PATH = bin;
      const first = await store.approval(project);
      const notes = first?.items[0]?.notes.join("\n") ?? "";
      expect(notes).toContain("may run the project's own code and fetch its dependencies");
      expect(notes).toContain("the TypeScript in the project's node_modules");
      expect(notes).toContain(
        "The program is inside the project (node_modules/.bin/typescript-language-server)",
      );
      expect(first?.approved).toBe(false);
      await store.decide(project, first?.hash ?? "", true);
      expect((await store.approval(project))?.approved).toBe(true);
    }
    // The file changes: asked again, under a new id.
    process.env.PATH = path.join(project, "node_modules", ".bin");
    await writeFile(inside, "#!/bin/sh\necho changed\n", { mode: 0o755 });
    const changed = await store.approval(project);
    expect(changed?.approved).toBe(false);
    expect(changed?.items[0]?.status).toBe("needs-approval");
    // Its old id is not kept unseen: only programs outside the project are.
    const saved = JSON.parse(await readFile(path.join(home, ".dawg", "trust.json"), "utf8"));
    expect(saved.projects[project].keepUnseen).toBeUndefined();

    // The manager checks the same id, with the content as it is when a server is routed to.
    const file = path.join(project, "f.fake");
    await writeFile(file, "x\n");
    const script = await program(
      path.join(project, "tools"),
      `#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
    );
    const local = async (name: string) => (name === "fake-ls" ? script : null);
    const m = manager({ trust: memoryTrust(), find: local });
    const [candidate] = (await m.candidates(project, [])).filter((c) => c.name === "fake-ls");
    expect(candidate?.consent?.id).not.toBe(
      languageServerId("fake-ls", script, known()[0]?.args ?? []),
    );
    const approvedNow = memoryTrust(new Set([candidate?.consent?.id ?? ""]));
    const m2 = manager({ trust: approvedNow, find: local });
    expect(await m2.allowed(candidate as never, project)).toBe(true);
    await writeFile(script, `#!/bin/sh\nexec "${process.execPath}" "$@" # changed\n`, {
      mode: 0o755,
    });
    expect(await m2.allowed(candidate as never, project)).toBe(false);
  });
});

describe("the report", () => {
  const item = (state: "ready" | "not-installed", status: CompatItem["status"]): CompatItem => ({
    kind: "other",
    name: "Language server: gopls",
    source: { path: "/bin/gopls", origin: "dawg", scope: "project" },
    status,
    notes: ["Runs gopls."],
    languageServer: { server: "gopls", state, command: "gopls serve", extensions: [".go"] },
  });

  test("waiting, running and failed servers say so", () => {
    const states = new Map([["gopls", { state: "failed" as const, failure: "It stopped." }]]);
    expect(
      withLanguageServers([item("ready", "needs-approval")], states)[0]?.languageServer?.state,
    ).toBe("needs-approval");
    // The approval note says what it runs, so the report's same note is not repeated.
    const waiting = withLanguageServers(
      [
        {
          ...item("ready", "needs-approval"),
          notes: ["Runs gopls, so it waits for your approval.", "Runs gopls.", "Other."],
        },
      ],
      states,
    )[0];
    expect(waiting?.notes).toEqual(["Runs gopls, so it waits for your approval.", "Other."]);
    const failed = withLanguageServers([item("ready", "loaded")], states)[0];
    expect(failed?.languageServer?.state).toBe("failed");
    expect(failed?.notes[0]).toContain("It stopped.");
    expect(
      withLanguageServers([item("not-installed", "not-supported")], states)[0]?.languageServer
        ?.state,
    ).toBe("not-installed");
    const running = new Map([["gopls", { state: "running" as const, failure: null }]]);
    expect(withLanguageServers([item("ready", "loaded")], running)[0]?.languageServer?.state).toBe(
      "running",
    );
  });
});

async function realpathOf(dir: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(dir);
}

describe("in a whole engine", () => {
  let h: Harness | null = null;
  afterEach(async () => {
    await h?.close();
    h = null;
  });

  const script = [
    toolCall("Read", { file_path: "a.fake" }),
    toolCall("Edit", { file_path: "a.fake", old_string: "fine", new_string: "ERROR: broken" }),
    text("Done."),
  ];

  it("offers LSP when a server may run, and adds an edit's problems to its result", async () => {
    h = await startHarness({
      files: { "fake.toml": "", "a.fake": "fine\nWARN: old\n" },
      script,
      engine: {
        trust: memoryTrust(new Set([fakeId()])),
        lsp: { find, known: known(), diagnosticsWaitMs: 4000 },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project, mode: "acceptEdits" });
    expect(session.prefix.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["NotebookEdit", "LSP"]),
    );
    await session.run({ content: [{ type: "text", text: "Break it" }] });
    const results = h.ofType(session.id, "tool.finished");
    const edit = results.find((e) => JSON.stringify(e.payload).includes("ERROR: broken"));
    const payload = JSON.stringify(edit?.payload ?? {});
    expect(payload).toContain("reports 1 new problem");
    expect(payload).toContain('"diagnostics":{"server":"fake-ls"');
    expect(h.problems).toEqual([]);
  });

  it("a file a Read deny rule covers stays out of LSP answers (review, round 6)", async () => {
    // The server indexes the folder, so it knows secret.fake although dawg never opened it.
    const lsp = (input: Record<string, unknown>) =>
      toolCall("LSP", { file_path: "a.fake", line: 1, character: 1, ...input });
    h = await startHarness({
      files: {
        "fake.toml": "",
        "a.fake": "secret();\n",
        "secret.fake": "function secret() { KEY_9F3A }\n",
        ".dawg/settings.local.json": JSON.stringify({
          permissions: { deny: ["Read(./secret.fake)"] },
        }),
      },
      script: [
        lsp({ operation: "hover" }),
        lsp({ operation: "goToDefinition" }),
        lsp({ operation: "findReferences" }),
        lsp({ operation: "workspaceSymbol", query: "secret" }),
        lsp({ operation: "incomingCalls" }),
        lsp({ operation: "outgoingCalls" }),
        text("Done."),
      ],
      engine: {
        trust: memoryTrust(new Set([fakeId(["--index"])])),
        lsp: { find, known: known(["--index"]), diagnosticsWaitMs: 4000 },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    await session.run({ content: [{ type: "text", text: "Look around" }] });
    const results = h
      .ofType(session.id, "tool.finished")
      .map((e) => JSON.stringify(e.payload))
      .filter((p) => p.includes("fake-ls"));
    expect(results).toHaveLength(6);
    const all = results.join("\n");
    expect(all).not.toContain("KEY_9F3A");
    expect(all).not.toContain("secret.fake");
    const [hover, definition, references, symbols, calls, called] = results;
    expect(hover).toContain("is not shown: the symbol is defined in a file your permission rules");
    expect(definition).toContain("Every definition of the symbol");
    expect(references).toContain("a.fake:1:1  secret();");
    expect(references).toContain("1 place in files your permission rules keep from being read");
    expect(symbols).toContain("1 symbol in files your permission rules keep from being read");
    // The callable symbol itself is in the denied file: named only as the place asked about, and
    // what it calls is that file's content.
    expect(calls).toContain("Calls to the symbol at a.fake:1:1");
    expect(calls).toContain("a.fake:1:1  secret();");
    expect(called).toContain("so what it calls is not shown");
    expect(h.problems).toEqual([]);
  });

  it("leaves LSP out while the server waits for approval", async () => {
    h = await startHarness({
      files: { "fake.toml": "" },
      engine: { trust: memoryTrust(), lsp: { find, known: known() } },
    });
    const session = await h.engine.createSession({ cwd: h.project });
    const names = session.prefix.tools.map((t) => t.name);
    expect(names).toContain("NotebookEdit");
    expect(names).not.toContain("LSP");
  });
});
