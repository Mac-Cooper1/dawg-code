/**
 * Phase 6, milestone 17: a dawg's workspace. The meter is the walk a run's disk limit measures by,
 * and the limit stops a run; its files add up to the meter; and where the sandbox cannot run, no
 * copy is made or read, and nothing of the person's repository is touched.
 */
import { lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { personsRepository, treeHash } from "./__fixtures__/repositories.ts";
import { reportOf, startRuns, stateOf } from "./__fixtures__/runs.ts";
import { CLONES_FILE } from "./clones.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

/** What a folder's entries take on disk, walked here without following a link. */
async function onDisk(folder: string): Promise<number> {
  let bytes = 0;
  for (const name of await readdir(folder)) {
    const info = await lstat(path.join(folder, name));
    bytes += info.blocks * 512;
    if (info.isDirectory()) bytes += await onDisk(path.join(folder, name));
  }
  return bytes;
}

describe("a dawg's workspace", () => {
  it("measures its home as its limit does, and its files add up to the meter", async () => {
    h = await startRuns();
    const rex = await h.make();
    const home = h.of(rex, "home");
    await mkdir(path.join(home, "notes", "old"), { recursive: true });
    await writeFile(path.join(home, "notes", "a.md"), "a".repeat(10_000));
    await writeFile(path.join(home, "notes", "old", "b.md"), "b".repeat(70_000));
    await writeFile(path.join(home, "check-links.py"), "print('hi')\n");
    // A link is measured as a link: what it leads to is not the home's.
    const elsewhere = path.join(h.home, "big.bin");
    await writeFile(elsewhere, Buffer.alloc(512 * 1024, 1));
    await symlink(elsewhere, path.join(home, "link-out"));

    const view = await h.engine.workspace.view(rex);
    expect(view.disk.bytes).toBe(await onDisk(home));
    expect(view.disk.complete).toBe(true);
    expect(view.disk.bytes).toBeLessThan(512 * 1024);
    expect(view.files.reduce((sum, file) => sum + file.bytes, 0)).toBe(view.disk.bytes);
    expect(view.files.map((file) => [file.name, file.kind])).toEqual([
      ["notes", "folder"],
      ["check-links.py", "file"],
      ["link-out", "link"],
    ]);
    const notes = path.join(home, "notes");
    expect(view.files[0]?.bytes).toBe((await onDisk(notes)) + (await lstat(notes)).blocks * 512);
    // The default limit, as a run is measured against it.
    expect(view.disk.limit).toBe(10 * 1024 ** 3);
    expect(view.home).toBe(home);
    expect(view.clones).toEqual([]);
    expect(view.clonesProblem).toBeNull();
  });

  it("shows the home over its limit, and the limit stops a run", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { homeBytes: 4096 } });
    await mkdir(h.of(rex, "home"), { recursive: true });
    await writeFile(h.of(rex, "home", "big.bin"), Buffer.alloc(64 * 1024, 1));
    const view = await h.engine.workspace.view(rex);
    expect(view.disk.limit).toBe(4096);
    expect(view.disk.bytes).toBeGreaterThan(view.disk.limit);

    h.mock.addReplies(text("Done."));
    const sent = await h.engine.runner.send(rex, "Tidy up.");
    await vi.waitFor(async () =>
      expect((await stateOf(h, rex))?.stateDetail).toContain("no room in its home"),
    );
    expect(h.mock.chatRequests).toHaveLength(0);
    expect((await h.engine.runner.runs(rex))[0]).toMatchObject({
      runId: sent.runId,
      status: "queued",
    });
    // Raised above what the meter says, the run goes.
    await h.engine.dawgs.store.update(rex, { budgets: { homeBytes: view.disk.bytes + 4096 } });
    expect((await reportOf(h, rex, sent.runId)).report.answer).toBe("Done.");
  });

  it("names entries that hide or reorder text written out", async () => {
    h = await startRuns();
    const rex = await h.make();
    await mkdir(h.of(rex, "home"), { recursive: true });
    await writeFile(h.of(rex, "home", "invoice‮txt.exe"), "x");
    const view = await h.engine.workspace.view(rex);
    expect(view.files[0]?.name).not.toContain("‮");
    expect(view.files[0]?.name).toContain("invoice");
  });

  it("refuses an unknown dawg", async () => {
    h = await startRuns();
    await expect(h.engine.workspace.view("d-00000000")).rejects.toThrow();
  });
});

describe("where the sandbox cannot run", () => {
  it("makes no copy, reads none, and touches nothing of the person's repository", async () => {
    h = await startRuns({ sandbox: false });
    const rex = await h.make();
    const repo = await personsRepository(h.home, { "README.md": "Tally\n" });
    const before = await treeHash(repo);

    await expect(h.engine.workspace.make(rex, repo)).rejects.toThrow(
      /switched off for this test.*only in its sandbox/,
    );
    expect(await treeHash(repo)).toBe(before);
    expect(await readdir(h.of(rex, "home")).catch(() => [])).toEqual([]);
    expect((await h.engine.chats.grants(rex)).folders).toEqual([]);

    // A copy made before, read now: said, not read outside the sandbox.
    await mkdir(h.of(rex, "home", "tally", ".git"), { recursive: true });
    await writeFile(
      h.of(rex, CLONES_FILE),
      JSON.stringify({
        v: 1,
        clones: [
          {
            name: "tally",
            source: repo,
            sourceBranch: "main",
            base: "a".repeat(40),
            madeAt: 1,
            brought: [],
          },
        ],
      }),
    );
    const view = await h.engine.workspace.view(rex);
    expect(view.clones[0]?.problem).toMatch(/switched off for this test/);
    expect(view.clones[0]?.branches).toEqual([]);
    await expect(h.engine.workspace.branch(rex, "tally", "main")).rejects.toThrow(
      /only in its sandbox/,
    );
    await expect(
      h.engine.workspace.bring(rex, "tally", {
        branch: "main",
        commit: "a".repeat(40),
        as: "dawg/rex/main",
      }),
    ).rejects.toThrow(/only in its sandbox/);
    expect(await treeHash(repo)).toBe(before);
  });
});

describe("the list of copies", () => {
  it("is left alone when it cannot be read, and no copy is made meanwhile", async () => {
    h = await startRuns();
    const rex = await h.make();
    await writeFile(h.of(rex, CLONES_FILE), "{ not json");
    const view = await h.engine.workspace.view(rex);
    expect(view.clonesProblem).toMatch(/cannot be read/);
    const repo = path.join(h.home, "code", "tally");
    await mkdir(path.join(repo, ".git"), { recursive: true });
    await expect(h.engine.workspace.make(rex, repo)).rejects.toThrow(/cannot be read/);
    expect(await readFile(h.of(rex, CLONES_FILE), "utf8")).toBe("{ not json");
  });

  it("from a newer Dawg Code is said to be so", async () => {
    h = await startRuns();
    const rex = await h.make();
    await writeFile(h.of(rex, CLONES_FILE), JSON.stringify({ v: 2, clones: [] }));
    expect((await h.engine.workspace.view(rex)).clonesProblem).toMatch(/newer Dawg Code/);
  });
});
