/**
 * main's log file: rotated at small limits here, redacted line by line, and the console printing
 * exactly what it did before.
 */
import { chmod, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ConsoleLike, createAppLog, logsDir, MAIN_LOG_NAME, teeConsole } from "./log.ts";
import { REDACTED } from "./redact.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-log-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const NOW = new Date("2026-12-05T10:42:00.000Z");

function fakeConsole() {
  const printed: [string, unknown[]][] = [];
  const target: ConsoleLike = {
    log: (...args) => printed.push(["log", args]),
    info: (...args) => printed.push(["info", args]),
    warn: (...args) => printed.push(["warn", args]),
    error: (...args) => printed.push(["error", args]),
    debug: (...args) => printed.push(["debug", args]),
  };
  return { target, printed };
}

describe("main's log", () => {
  it("lives under the data root's logs folder", () => {
    expect(logsDir("/Users/me/.dawg")).toBe("/Users/me/.dawg/logs");
    expect(createAppLog({ dir: logsDir(root) }).path).toBe(path.join(root, "logs", MAIN_LOG_NAME));
  });

  it("stamps and redacts each line, and skips blank ones", async () => {
    const dir = logsDir(root);
    const log = createAppLog({ dir, now: () => NOW });
    log.write("starting\n\nAuthorization: Bearer abcdefghijklmnop");
    log.write('{"type":"prompt","text":"fix the bug in auth.ts"}');
    log.addSecrets(["my-own-held-key"]);
    log.write("using my-own-held-key now");
    log.close();
    const text = await readFile(path.join(dir, MAIN_LOG_NAME), "utf8");
    expect(text.trimEnd().split("\n")).toEqual([
      "2026-12-05T10:42:00.000Z starting",
      `2026-12-05T10:42:00.000Z Authorization: ${REDACTED}`,
      '2026-12-05T10:42:00.000Z {"type":"prompt","text":"[22 characters]"}',
      `2026-12-05T10:42:00.000Z using ${REDACTED} now`,
    ]);
  });

  it("takes out a private key block printed across lines, body and all", async () => {
    const dir = logsDir(root);
    const log = createAppLog({ dir, now: () => NOW });
    // Joined when the test runs, so secret scanners don't take the source for a leaked key.
    const privateKey = ["PRIVATE", " KEY"].join("");
    log.write(
      `read key:\n-----BEGIN RSA ${privateKey}-----\nMIIEowFAKEFAKE\nAAAA==\n-----END RSA ${privateKey}-----`,
    );
    log.close();
    const text = await readFile(path.join(dir, MAIN_LOG_NAME), "utf8");
    expect(text).not.toContain("MIIEowFAKEFAKE");
    expect(text.trimEnd().split("\n")).toEqual([
      "2026-12-05T10:42:00.000Z read key:",
      `2026-12-05T10:42:00.000Z ${REDACTED}`,
    ]);
  });

  it("keeps each added secret once, for an export to take out too", () => {
    const log = createAppLog({ dir: logsDir(root) });
    log.addSecrets(["server-key-one", "abc", "server-key-one"]);
    log.addSecrets(["server-key-one", "search-key-two"]);
    expect(log.secrets()).toEqual(["server-key-one", "search-key-two"]);
  });

  it("rotates at its size limit and keeps only so many older files", async () => {
    const dir = logsDir(root);
    const log = createAppLog({ dir, maxBytes: 200, files: 2, now: () => NOW });
    for (let n = 0; n < 40; n += 1) log.write(`line ${String(n).padStart(3, "0")} of the test`);
    log.close();
    const names = (await readdir(dir)).sort();
    expect(names[0]).toBe(MAIN_LOG_NAME);
    // The current file and at most two older ones.
    expect(names.length).toBeGreaterThan(1);
    expect(names.length).toBeLessThanOrEqual(3);
    for (const name of names) {
      const text = await readFile(path.join(dir, name), "utf8");
      // A rotated file can run one line past the limit, never more.
      expect(Buffer.byteLength(text)).toBeLessThan(200 + 80);
    }
    const current = await readFile(path.join(dir, MAIN_LOG_NAME), "utf8");
    expect(current).toContain("line 039 of the test");
    const all = (
      await Promise.all(names.map((name) => readFile(path.join(dir, name), "utf8")))
    ).join("");
    // The oldest lines were dropped with the oldest file.
    expect(all).not.toContain("line 000 of the test");
  });

  it("stops trying when the folder cannot be written, without throwing", async () => {
    const locked = path.join(root, "locked");
    await mkdir(locked, { mode: 0o500 });
    const log = createAppLog({ dir: path.join(locked, "logs") });
    expect(() => log.write("one")).not.toThrow();
    expect(() => log.write("two")).not.toThrow();
    await chmod(locked, 0o700);
  });
});

describe("teeConsole", () => {
  it("prints as before and copies every line to the log, marking warnings and errors", () => {
    const { target, printed } = fakeConsole();
    const written: string[] = [];
    const restore = teeConsole(target, { write: (message) => written.push(message) });
    target.log("engine host started, pid %d", 4242);
    target.warn("slow:", { ms: 900 });
    target.error(new Error("boom").message);
    target.info("ready");
    expect(printed).toEqual([
      ["log", ["engine host started, pid %d", 4242]],
      ["warn", ["slow:", { ms: 900 }]],
      ["error", ["boom"]],
      ["info", ["ready"]],
    ]);
    expect(written).toEqual([
      "engine host started, pid 4242",
      "[warn] slow: { ms: 900 }",
      "[error] boom",
      "ready",
    ]);
    restore();
    target.log("after");
    expect(written).toHaveLength(4);
    expect(printed.at(-1)).toEqual(["log", ["after"]]);
  });

  it("redacts what the console prints only in the file", async () => {
    const { target, printed } = fakeConsole();
    const dir = logsDir(root);
    const log = createAppLog({ dir, now: () => NOW });
    teeConsole(target, log);
    target.log("token=abcdef123456");
    log.close();
    expect(printed).toEqual([["log", ["token=abcdef123456"]]]);
    expect(await readFile(path.join(dir, MAIN_LOG_NAME), "utf8")).toBe(
      `2026-12-05T10:42:00.000Z token=${REDACTED}\n`,
    );
  });
});
