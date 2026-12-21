/** Phase 6, milestone 18: which watch commands run, written down for a dawg-code that is killed. */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dawgWriteEntries } from "../sandbox/dawgs.ts";
import { sandboxMark } from "../sandbox/marks.ts";
import { RunningCommands, WATCHING_FILE } from "./trigger-running.ts";

const A = { mark: sandboxMark("a"), since: 10 };
const B = { mark: sandboxMark("b"), since: 20 };

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-watching-")));
  file = path.join(dir, WATCHING_FILE);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("the commands that run", () => {
  it("are written down one by one, for the person alone, and the file goes with the last", async () => {
    const running = new RunningCommands(dir);
    expect(await running.read()).toEqual([]);
    await Promise.all([running.add(A), running.add(B)]);
    expect(await new RunningCommands(dir).read()).toEqual([A, B]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await running.remove([A.mark]);
    expect(await running.read()).toEqual([B]);
    await running.remove([B.mark]);
    expect(existsSync(file)).toBe(false);
    // None there to take out is no trouble.
    await running.remove([B.mark]);
  });

  it.each([
    ["no JSON", "{"],
    ["another version", JSON.stringify({ version: 2, commands: [] })],
    ["a mark that is none", JSON.stringify({ version: 1, commands: [{ mark: "x", since: 0 }] })],
    ["something besides", JSON.stringify({ version: 1, commands: [], more: 1 })],
    ["too much", " ".repeat(70_000)],
  ])("are not known from a file with %s, which nothing is written over", async (_what, content) => {
    await writeFile(file, content);
    const running = new RunningCommands(dir);
    expect(await running.read()).toBeNull();
    await expect(running.add(A)).rejects.toThrow("cannot be read");
    expect(await readFile(file, "utf8")).toBe(content);
    // Once nothing of any is left, it goes.
    await running.clear();
    expect(await running.read()).toEqual([]);
    await running.add(A);
    expect(await running.read()).toEqual([A]);
  });

  it("are not read through a link, nor from a folder", async () => {
    const running = new RunningCommands(dir);
    const elsewhere = path.join(dir, "elsewhere.json");
    await writeFile(elsewhere, JSON.stringify({ version: 1, commands: [A] }));
    await symlink(elsewhere, file);
    expect(await running.read()).toBeNull();
    await running.clear();
    expect(existsSync(elsewhere)).toBe(true);
    await mkdir(file);
    expect(await running.read()).toBeNull();
    await running.clear();
    expect(await running.read()).toEqual([]);
  });

  it("are closed to a session's commands, in a dawg's folder too", () => {
    const literal = { path: path.join(dir, "dawgs", WATCHING_FILE), literal: true };
    expect(dawgWriteEntries(dir, [path.join(dir, "dawgs", "d-00000000", "home")])).toContainEqual(
      literal,
    );
  });
});
