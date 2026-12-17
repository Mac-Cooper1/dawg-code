/**
 * Phase 6, milestone 16: `dawgs/host.lock` is closed to sandboxed commands, as the spec's Security
 * table has it: no command makes its process the dawgs' host, or drops the one that is. A session
 * that works elsewhere has the whole folder closed; one that works in a dawg's home has the lock
 * closed by name, beside the files of every dawg.
 */
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dawgWriteEntries } from "./dawgs.ts";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-sandbox-dawgs-")));
  await mkdir(path.join(root, "dawgs", "d-7k2m9x4q", "home"), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the dawgs' host lock, to a sandboxed command", () => {
  it("is in the folder closed whole to a session working elsewhere", () => {
    expect(dawgWriteEntries(root, [path.join(root, "projects", "tally")])).toEqual([
      { path: path.join(root, "dawgs"), literal: true },
    ]);
  });

  it("is closed by name to a session working in a dawg's home", () => {
    const entries = dawgWriteEntries(root, [path.join(root, "dawgs", "d-7k2m9x4q", "home")]);
    expect(entries).toContainEqual({ path: path.join(root, "dawgs", "host.lock"), literal: true });
  });
});
