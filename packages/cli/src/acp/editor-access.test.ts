/**
 * The editor's files and terminals as a session's file access and command terminal (round 8),
 * against a pretend editor connection: what goes to the editor, and how its answers are bounded.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileAccessError } from "@dawg/engine";
import { afterEach, describe, expect, it } from "vitest";
import { editorFiles, MAX_FILE_CHARS } from "./files.ts";
import { editorTerminal, OUTPUT_BYTE_LIMIT } from "./terminals.ts";

type Handler = (params: Record<string, unknown>, signal: AbortSignal | undefined) => unknown;

/** A pretend editor: each method answered by `handlers`, every request kept. */
function pretend(handlers: Record<string, Handler>) {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const acp = {
    async request(
      method: string,
      params: Record<string, unknown>,
      options?: { cancellationSignal?: AbortSignal; stopWaitingOnCancel?: boolean },
    ) {
      requests.push({ method, params });
      const handler = handlers[method];
      if (handler === undefined) throw new Error(`Method not found: ${method}`);
      const signal = options?.cancellationSignal;
      // As the library: a cancelled request is given up on only with `stopWaitingOnCancel`;
      // otherwise the editor's answer is still awaited.
      return await new Promise((resolve, reject) => {
        if (options?.stopWaitingOnCancel === true) {
          signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        }
        Promise.resolve()
          .then(() => handler(params, signal))
          .then(resolve, reject);
      });
    },
    async notify() {},
  };
  return { acp: acp as never, requests };
}

const never = () => new Promise(() => {});

let root = "";
afterEach(async () => {
  if (root !== "") await rm(root, { recursive: true, force: true });
  root = "";
});

async function folder() {
  root = await mkdtemp(path.join(tmpdir(), "dawg-acp-files-"));
  return root;
}

describe("the editor's files", () => {
  it("asks only for text files inside the session's folders, by absolute path", async () => {
    const dir = await folder();
    const { acp, requests } = pretend({ "fs/read_text_file": () => ({ content: "from editor" }) });
    const files = editorFiles({
      acp,
      sessionId: "s1",
      read: true,
      write: true,
      roots: () => [dir],
    });
    await writeFile(path.join(dir, "a.txt"), "disk");
    await writeFile(path.join(dir, "b.ipynb"), "{}");
    await writeFile(path.join(dir, "c.bin"), Buffer.from([1, 0, 2]));
    await writeFile(path.join(dir, "d.txt"), Buffer.from([0xff, 0xfe, 0x41, 0x00]));
    const outside = path.join(tmpdir(), "elsewhere.txt");
    expect(await files.readText(path.join(dir, "a.txt"))).toBe("from editor");
    expect(await files.readText(path.join(dir, "b.ipynb"))).toBeNull();
    expect(await files.readText(path.join(dir, "c.bin"))).toBeNull();
    expect(await files.readText(path.join(dir, "d.txt"))).toBeNull();
    expect(await files.readText(outside)).toBeNull();
    expect(await files.readText(`${dir}/x/../a.txt`)).toBeNull();
    expect(await files.readText("a.txt")).toBeNull();
    // A file only the editor might have is left to the tools, which say it is not there.
    expect(await files.readText(path.join(dir, "missing.txt"))).toBeNull();
    expect(requests).toEqual([
      { method: "fs/read_text_file", params: { sessionId: "s1", path: path.join(dir, "a.txt") } },
    ]);
  });

  it("uses only what the editor advertised", async () => {
    const dir = await folder();
    await writeFile(path.join(dir, "a.txt"), "disk");
    const { acp, requests } = pretend({});
    const readOnly = editorFiles({
      acp,
      sessionId: "s1",
      read: false,
      write: false,
      roots: () => [dir],
    });
    expect(await readOnly.readText(path.join(dir, "a.txt"))).toBeNull();
    expect(await readOnly.writeText(path.join(dir, "a.txt"), "x")).toBe(false);
    expect(requests).toEqual([]);
  });

  it("bounds what comes back, and turns errors and silence into the call's error", async () => {
    const dir = await folder();
    await writeFile(path.join(dir, "a.txt"), "disk");
    const answers: Record<string, unknown> = {
      huge: { content: "x".repeat(MAX_FILE_CHARS + 1) },
      number: { content: 42 },
      empty: null,
    };
    let answer: keyof typeof answers | "error" | "silent" = "huge";
    const { acp } = pretend({
      "fs/read_text_file": () => {
        if (answer === "error") throw new Error("Permission denied\nby the editor");
        if (answer === "silent") return never();
        return answers[answer];
      },
    });
    const files = editorFiles({
      acp,
      sessionId: "s1",
      read: true,
      write: true,
      roots: () => [dir],
      requestMs: 100,
    });
    const file = path.join(dir, "a.txt");
    const failure = async () => {
      try {
        await files.readText(file);
      } catch (error) {
        expect(error).toBeInstanceOf(FileAccessError);
        return (error as Error).message;
      }
      throw new Error("no error");
    };
    expect(await failure()).toContain("text of");
    expect(await failure()).toContain("is too large");
    answer = "number";
    expect(await failure()).toBe(`The editor's answer to reading ${file} was not its text.`);
    answer = "empty";
    expect(await failure()).toContain("was not its text");
    answer = "error";
    expect(await failure()).toBe(
      `The editor could not read ${file}: Permission denied by the editor.`,
    );
    answer = "silent";
    expect(await failure()).toBe(`The editor could not read ${file}: it did not answer in time.`);
  });

  it("stops waiting when the call is interrupted", async () => {
    const dir = await folder();
    await writeFile(path.join(dir, "a.txt"), "disk");
    const { acp } = pretend({ "fs/write_text_file": () => never() });
    const files = editorFiles({
      acp,
      sessionId: "s1",
      read: true,
      write: true,
      roots: () => [dir],
    });
    const stop = new AbortController();
    const writing = files.writeText(path.join(dir, "a.txt"), "new", stop.signal);
    stop.abort(new Error("interrupted"));
    await expect(writing).rejects.toThrow("interrupted");
  });

  it("writes text through the editor, but leaves binary files and folders to the disk", async () => {
    const dir = await folder();
    await writeFile(path.join(dir, "c.bin"), Buffer.from([1, 0, 2]));
    let reply: unknown = {};
    const { acp, requests } = pretend({ "fs/write_text_file": () => reply });
    const files = editorFiles({
      acp,
      sessionId: "s1",
      read: true,
      write: true,
      roots: () => [dir],
    });
    expect(await files.writeText(path.join(dir, "new.txt"), "hello")).toBe(true);
    expect(await files.writeText(path.join(dir, "c.bin"), "text")).toBe(false);
    expect(await files.writeText(dir, "text")).toBe(false);
    expect(requests.map((r) => r.params)).toEqual([
      { sessionId: "s1", path: path.join(dir, "new.txt"), content: "hello" },
    ]);
    reply = "ok";
    await expect(files.writeText(path.join(dir, "new.txt"), "x")).rejects.toThrow("was malformed");
  });
});

describe("what stays on the disk (round 8 review)", () => {
  it("keeps a file that is not UTF-8, and one too large for the editor, on the disk", async () => {
    const dir = await folder();
    const latin = path.join(dir, "menu.txt");
    const large = path.join(dir, "big.log");
    await writeFile(latin, Buffer.from("caf\xe9\n", "latin1"));
    await writeFile(large, Buffer.alloc(MAX_FILE_CHARS + 1, "a"));
    const { acp, requests } = pretend({
      "fs/read_text_file": () => ({ content: "never" }),
      "fs/write_text_file": () => ({}),
    });
    const files = editorFiles({
      acp,
      sessionId: "s1",
      read: true,
      write: true,
      roots: () => [dir],
    });
    expect(await files.readText(latin)).toBeNull();
    expect(await files.writeText(latin, "café\n")).toBe(false);
    // A ranged Read of a large log reads the disk, as without an editor.
    expect(await files.readText(large)).toBeNull();
    expect(await files.writeText(large, "short")).toBe(false);
    expect(requests).toEqual([]);
  });
});

describe("the editor's terminals", () => {
  const command = {
    toolCallId: "call-1",
    file: "/bin/bash",
    args: ["-c", "echo hi"],
    cwd: "/p",
    env: { GIT_PAGER: "cat" },
  };

  it("sends the argv, shows the terminal, and waits, reads and releases it", async () => {
    const shown: string[][] = [];
    const { acp, requests } = pretend({
      "terminal/create": () => ({ terminalId: "t1" }),
      "terminal/wait_for_exit": () => ({ exitCode: 2, signal: null }),
      "terminal/output": () => ({ output: "hi\n", truncated: false }),
      "terminal/release": () => ({}),
    });
    const terminal = editorTerminal({
      acp,
      sessionId: "s1",
      show: (call, id) => shown.push([call, id]),
      log: () => {},
    });
    const run = await terminal.start(command);
    expect(await run.done).toEqual({ code: 2, signal: null, output: "hi\n" });
    expect(shown).toEqual([["call-1", "t1"]]);
    expect(requests.map((r) => r.method)).toEqual([
      "terminal/create",
      "terminal/wait_for_exit",
      "terminal/output",
      "terminal/release",
    ]);
    expect(requests[0]?.params).toEqual({
      sessionId: "s1",
      command: "/bin/bash",
      args: ["-c", "echo hi"],
      env: [{ name: "GIT_PAGER", value: "cat" }],
      cwd: "/p",
      outputByteLimit: OUTPUT_BYTE_LIMIT,
    });
  });

  it("keeps only the last MiB of the output, on a whole character, and says so", async () => {
    const long = `${"é".repeat(OUTPUT_BYTE_LIMIT)}END`;
    const { acp } = pretend({
      "terminal/create": () => ({ terminalId: "t1" }),
      "terminal/wait_for_exit": () => ({ exitCode: 0 }),
      "terminal/output": () => ({ output: long, truncated: false }),
      "terminal/release": () => ({}),
    });
    const terminal = editorTerminal({ acp, sessionId: "s1", show: () => {}, log: () => {} });
    const { output } = await (await terminal.start(command)).done;
    const [note, kept] = [
      output.slice(0, output.indexOf("\n")),
      output.slice(output.indexOf("\n") + 1),
    ];
    expect(note).toContain("kept only the last 1 MiB");
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(OUTPUT_BYTE_LIMIT);
    expect(kept.endsWith("END")).toBe(true);
    expect(kept.includes("�")).toBe(false);
  });

  it("fails the call on a malformed answer, and still releases the terminal", async () => {
    const malformed = pretend({ "terminal/create": () => ({ terminalId: 7 }) });
    const terminal = editorTerminal({
      acp: malformed.acp,
      sessionId: "s1",
      show: () => {},
      log: () => {},
    });
    await expect(terminal.start(command)).rejects.toThrow("malformed");

    const { acp, requests } = pretend({
      "terminal/create": () => ({ terminalId: "t1" }),
      "terminal/wait_for_exit": () => ({ exitCode: "zero" }),
      "terminal/release": () => ({}),
    });
    const other = editorTerminal({ acp, sessionId: "s1", show: () => {}, log: () => {} });
    const end = await (await other.start(command)).done;
    expect(end.error).toBe("The editor's terminal did not say how the command ended.");
    expect(requests.at(-1)?.method).toBe("terminal/release");
  });

  it("stops and releases a terminal the editor makes after dawg stopped waiting", async () => {
    for (const how of ["timeout", "interrupt"] as const) {
      let made = 0;
      const { acp, requests } = pretend({
        "terminal/create": () =>
          new Promise((resolve) =>
            setTimeout(() => {
              made++;
              resolve({ terminalId: `late-${made}` });
            }, 150),
          ),
        "terminal/kill": () => ({}),
        "terminal/release": () => ({}),
      });
      const terminal = editorTerminal({
        acp,
        sessionId: "s1",
        show: () => {},
        log: () => {},
        requestMs: how === "timeout" ? 30 : 10_000,
      });
      const stop = new AbortController();
      const starting = terminal.start(command, stop.signal);
      if (how === "interrupt") setTimeout(() => stop.abort(), 30);
      await expect(starting).rejects.toThrow(
        how === "timeout" ? "did not answer in time" : "the turn was interrupted",
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(requests.map((r) => [r.method, r.params.terminalId ?? null])).toEqual([
        ["terminal/create", null],
        ["terminal/kill", "late-1"],
        ["terminal/release", "late-1"],
      ]);
    }
  });

  it("kills, then stops waiting on a command that never says it ended", async () => {
    const { acp, requests } = pretend({
      "terminal/create": () => ({ terminalId: "t1" }),
      "terminal/wait_for_exit": () => never(),
      "terminal/kill": () => ({}),
      "terminal/release": () => ({}),
    });
    const terminal = editorTerminal({
      acp,
      sessionId: "s1",
      show: () => {},
      log: () => {},
      killWaitMs: 50,
    });
    const run = await terminal.start(command);
    await run.kill();
    expect(await run.done).toEqual({ code: null, signal: null, output: "" });
    expect(requests.map((r) => r.method)).toEqual([
      "terminal/create",
      "terminal/wait_for_exit",
      "terminal/kill",
      "terminal/release",
    ]);
  });
});
