/**
 * Phase 6, milestone 3 (review): a dawg's file access against the real sandbox. What its file
 * tools read and write goes through a sandboxed process, so a link the dawg's own commands put
 * on the way leads nowhere it may not go: reads (finding 4), and the protected names and files
 * elsewhere the person said yes to, written with that one path open (finding 2).
 */
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileAccess } from "../contracts/client-access.ts";
import { runInside, steadyPath } from "../sandbox/inside.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import { SANDBOX_STATE_KEY, SessionSandbox } from "../sandbox/session.ts";
import { createTestToolContext } from "../testing/context.ts";
import { globTool } from "../tools/glob/glob.ts";
import { grepTool } from "../tools/grep/grep.ts";
import { confinedFiles } from "./confined-files.ts";
import { Confinement } from "./confinement.ts";
import { DawgRecordSchema } from "./record.ts";

const sandboxRuns = new SandboxHost().availability().available;
/** Made up at run time, never written out whole. */
const SECRET = ["PERSON", "SECRET"].join("-");

let host: SandboxHost;
let root: string;
let person: string;
let home: string;
let files: FileAccess;
let sandbox: SessionSandbox;
let memory: string;
let theirs: string;

beforeAll(async () => {
  host = new SandboxHost();
});
afterAll(async () => {
  await host.close();
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-confined-files-")));
  person = path.join(root, "person");
  const dataRoot = path.join(root, "data");
  await mkdir(person, { recursive: true });
  await writeFile(path.join(person, "secret.txt"), `${SECRET}\n`);
  const record = DawgRecordSchema.parse({
    v: 1,
    id: "d-aaaaaaaa",
    handle: "rex",
    name: "Rex",
    role: "Researcher",
    description: "Finds things.",
    picture: { kind: "drawing", drawing: "mark", color: "blue" },
    createdAt: 1,
    updatedAt: 1,
  });
  // Its memory folder is there, as dawg-code makes it, and another dawg's.
  memory = path.join(dataRoot, "dawgs", "d-aaaaaaaa", "memory");
  theirs = path.join(dataRoot, "dawgs", "d-bbbbbbbb", "memory");
  await mkdir(path.join(memory, "log"), { recursive: true });
  await mkdir(theirs, { recursive: true });
  const confinement = Confinement.of(record, { dataRoot, homeDir: person });
  home = confinement.home;
  await mkdir(path.join(home, "a"), { recursive: true });
  await writeFile(path.join(home, "a", "notes.txt"), "mine\n");
  sandbox = new SessionSandbox({
    host,
    settings: () => undefined,
    rules: () => ({ allow: [], deny: [] }),
    homeDir: person,
    confined: () => confinement.commands(undefined, { output: [], outsideText: false }),
  });
  files = confinedFiles({ sandbox: () => sandbox, writable: () => [home] });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!sandboxRuns)("a dawg's file access", () => {
  it("reads its own files, and nothing a link of its leads to", async () => {
    expect((await files.readBytes?.(path.join(home, "a", "notes.txt")))?.toString()).toBe("mine\n");
    // A folder of its home that is now a link to the person's home, as its command can make it.
    await symlink(person, path.join(home, "b"));
    await expect(files.readBytes?.(path.join(home, "b", "secret.txt"))).rejects.toMatchObject({
      code: "EACCES",
    });
    await expect(files.readText(path.join(home, "b", "secret.txt"))).rejects.toThrow();
    await expect(files.readBytes?.(path.join(home, "missing.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("writes a protected name the person allowed only at its one real path", async () => {
    await files.writeText(path.join(home, "a", ".zshenv"), "export X=1\n");
    expect(await readFile(path.join(home, "a", ".zshenv"), "utf8")).toBe("export X=1\n");
    // Through a link it made: not written, there or anywhere.
    await symlink(person, path.join(home, "b"));
    await expect(files.writeText(path.join(home, "b", ".zshenv"), "x\n")).rejects.toThrow(
      /link in the dawg's own folders/,
    );
    expect(existsSync(path.join(person, ".zshenv"))).toBe(false);
  });

  it("reads a file elsewhere the person allowed, and nothing through a link of its", async () => {
    const outside = path.join(root, "elsewhere");
    await mkdir(outside);
    await writeFile(path.join(outside, "notes.md"), "theirs\n");
    expect((await files.readBytes?.(path.join(outside, "notes.md")))?.toString()).toBe("theirs\n");
    // A folder of its home that leads there: not this way.
    await symlink(outside, path.join(home, "c"));
    await expect(files.readBytes?.(path.join(home, "c", "notes.md"))).rejects.toThrow();
  });

  it("writes a file elsewhere the person allowed, at its one real path and nothing beside", async () => {
    const outside = path.join(root, "elsewhere");
    await mkdir(outside);
    await files.writeText(path.join(outside, "report.md"), "done\n");
    expect(await readFile(path.join(outside, "report.md"), "utf8")).toBe("done\n");
    // Written again, over the file there now.
    await files.writeText(path.join(outside, "report.md"), "done again\n");
    expect(await readFile(path.join(outside, "report.md"), "utf8")).toBe("done again\n");
    await files.makeDirectory?.(path.join(outside, "x", "y"));
    expect(existsSync(path.join(outside, "x", "y"))).toBe(true);
    // Nothing is left beside them.
    expect((await readdir(outside)).sort()).toEqual(["report.md", "x"]);
    // A folder in its place is not written over.
    await mkdir(path.join(outside, "folder"));
    await expect(files.writeText(path.join(outside, "folder"), "x\n")).rejects.toThrow(/folder/);
    expect((await readdir(outside)).sort()).toEqual(["folder", "report.md", "x"]);
  });

  it("looks through and searches its folders in its sandbox: Glob and Grep", async () => {
    // A folder of its home that is a link to the person's home when the tool runs.
    await symlink(person, path.join(home, "b"));
    const { ctx } = await createTestToolContext({ cwd: home });
    ctx.state.get(SANDBOX_STATE_KEY, () => sandbox);
    const own = await globTool.execute({ pattern: "**/*.txt", path: "a" }, ctx);
    expect(JSON.stringify(own.content)).toContain("notes.txt");
    const listed = await globTool.execute({ pattern: "**/*", path: "b" }, ctx);
    expect(JSON.stringify(listed.content)).not.toContain("secret.txt");
    const one = await globTool.execute({ pattern: "secret.txt", path: "b" }, ctx);
    expect(JSON.stringify(one.content)).not.toContain(path.join("b", "secret.txt"));
    const found = await grepTool.execute(
      { pattern: "SECRET", path: "b", output_mode: "content" },
      ctx,
    );
    expect(JSON.stringify(found.content)).not.toContain(SECRET);
    const mine = await grepTool.execute(
      { pattern: "mine", path: "a", output_mode: "content" },
      ctx,
    );
    expect(JSON.stringify(mine.content)).toContain("notes.txt");
  });

  it("lets its commands write its memory, and not its work log or another dawg's memory", async () => {
    const run = (script: string) => runInside(sandbox, script, { what: "(a command)" });
    const own = await run(`printf -- '- Likes tea\\n' >> '${memory}/MEMORY.md'`);
    expect(own.code, own.said).toBe(0);
    expect(await readFile(path.join(memory, "MEMORY.md"), "utf8")).toBe("- Likes tea\n");
    const log = await run(`echo forged > '${memory}/log/x.md'`);
    expect(log.code).not.toBe(0);
    expect(existsSync(path.join(memory, "log", "x.md"))).toBe(false);
    // Nor can the log folder be swapped for another.
    const swap = await run(`mv '${memory}/log' '${memory}/old' && mkdir '${memory}/log'`);
    expect(swap.code).not.toBe(0);
    const other = await run(`echo forged >> '${theirs}/MEMORY.md'`);
    expect(other.code).not.toBe(0);
    expect(existsSync(path.join(theirs, "MEMORY.md"))).toBe(false);
  });

  it("finds where a path leads without following a link in its own folders", async () => {
    await symlink(person, path.join(home, "b"));
    expect(await steadyPath(path.join(home, "b", ".zshenv"), [home])).toBeNull();
    expect(await steadyPath(path.join(home, "a", ".zshenv"), [home])).toBe(
      path.join(home, "a", ".zshenv"),
    );
    // A link elsewhere (the person's own) is followed.
    await symlink(person, path.join(root, "to-person"));
    expect(await steadyPath(path.join(root, "to-person", "notes.md"), [home])).toBe(
      path.join(person, "notes.md"),
    );
  });
});
