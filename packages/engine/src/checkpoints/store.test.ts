import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckpointStore } from "./store.ts";

let root: string;
let project: string;
let history: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-checkpoints-"));
  project = path.join(root, "project");
  history = path.join(root, "session", "file-history");
  await mkdir(project, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const file = (name: string) => path.join(project, name);
const read = (name: string) => readFile(file(name), "utf8");

function open(retention?: number, sessionId = "s1") {
  return CheckpointStore.open({
    dir: history,
    sessionId,
    ...(retention === undefined ? {} : { retention }),
  });
}

/** What a file tool does: the store is told before and after it writes. */
async function edit(store: CheckpointStore, turnId: string, name: string, content: string) {
  await store.beforeChange(turnId, [file(name)]);
  await writeFile(file(name), content);
  await store.afterChange([file(name)]);
}

describe("saving files", () => {
  it("saves a file's content the first time a checkpoint changes it, not again", async () => {
    await writeFile(file("a.txt"), "one\n");
    const store = await open();
    await store.open("turn-2");
    await edit(store, "turn-2", "a.txt", "two\n");
    await edit(store, "turn-2", "a.txt", "three\n");
    expect(store.filesOf("turn-2")).toEqual({
      tracked: true,
      files: [{ path: file("a.txt"), change: "modified", agents: [] }],
    });
    const plan = await store.plan("turn-2");
    expect(plan).toMatchObject([{ path: file("a.txt"), action: "write", changedOutside: false }]);
    const done = await store.restore("turn-2", { overwrite: false });
    expect(done).toMatchObject({ outcome: "done", restored: [file("a.txt")], deleted: [] });
    expect(await read("a.txt")).toBe("one\n");
  });

  it("records a file that did not exist, so restoring deletes it", async () => {
    const store = await open();
    await store.open("turn-2");
    await edit(store, "turn-2", "new.txt", "made\n");
    expect(store.filesOf("turn-2").files).toEqual([
      { path: file("new.txt"), change: "created", agents: [] },
    ]);
    expect(await store.plan("turn-2")).toMatchObject([{ action: "delete" }]);
    const done = await store.restore("turn-2", { overwrite: false });
    expect(done.deleted).toEqual([file("new.txt")]);
    await expect(stat(file("new.txt"))).rejects.toThrow();
  });

  it("restores each file to how it was at the checkpoint, across later checkpoints", async () => {
    await writeFile(file("a.txt"), "a0\n");
    const store = await open();
    await store.open("turn-2");
    await edit(store, "turn-2", "a.txt", "a1\n");
    await store.open("turn-5");
    await edit(store, "turn-5", "a.txt", "a2\n");
    await edit(store, "turn-5", "b.txt", "b1\n");

    // To the second checkpoint: a.txt as after the first turn, b.txt gone.
    let plan = await store.plan("turn-5");
    expect(plan.map((s) => [path.basename(s.path), s.action])).toEqual([
      ["a.txt", "write"],
      ["b.txt", "delete"],
    ]);
    // To the first: a.txt as it started.
    plan = await store.plan("turn-2");
    expect(plan.map((s) => path.basename(s.path))).toEqual(["a.txt", "b.txt"]);
    await store.restore("turn-2", { overwrite: false });
    expect(await read("a.txt")).toBe("a0\n");
    await expect(stat(file("b.txt"))).rejects.toThrow();
    // Nothing left to do afterwards.
    expect(await store.plan("turn-2")).toEqual([]);
  });

  it("keeps the file mode it saved", async () => {
    await writeFile(file("run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    const store = await open();
    await store.open("turn-2");
    await edit(store, "turn-2", "run.sh", "#!/bin/sh\necho hi\n");
    await rm(file("run.sh"));
    await store.restore("turn-2", { overwrite: true });
    expect((await stat(file("run.sh"))).mode & 0o777).toBe(0o755);
  });
});

describe("files changed outside the file tools", () => {
  it("refuses, changing nothing, and restores with overwrite", async () => {
    await writeFile(file("a.txt"), "a0\n");
    await writeFile(file("b.txt"), "b0\n");
    const store = await open();
    await store.open("turn-2");
    await edit(store, "turn-2", "a.txt", "a1\n");
    await edit(store, "turn-2", "b.txt", "b1\n");
    // The person (or a shell command) changes b.txt afterwards.
    await writeFile(file("b.txt"), "b-by-hand\n");

    const plan = await store.plan("turn-2");
    expect(plan.map((s) => [path.basename(s.path), s.changedOutside])).toEqual([
      ["a.txt", false],
      ["b.txt", true],
    ]);
    const refused = await store.restore("turn-2", { overwrite: false });
    expect(refused).toMatchObject({ outcome: "conflicts", conflicts: [file("b.txt")] });
    expect(await read("a.txt")).toBe("a1\n");
    expect(await read("b.txt")).toBe("b-by-hand\n");

    const forced = await store.restore("turn-2", { overwrite: true });
    expect(forced.outcome).toBe("done");
    expect(await read("a.txt")).toBe("a0\n");
    expect(await read("b.txt")).toBe("b0\n");
  });

  it("counts a file deleted outside as changed", async () => {
    const store = await open();
    await store.open("turn-2");
    await writeFile(file("a.txt"), "old\n");
    await edit(store, "turn-2", "a.txt", "new\n");
    await rm(file("a.txt"));
    expect(await store.plan("turn-2")).toMatchObject([{ action: "write", changedOutside: true }]);
  });

  it("does not track a file only a shell command changed", async () => {
    const store = await open();
    await store.open("turn-2");
    await writeFile(file("by-shell.txt"), "x\n");
    expect(store.filesOf("turn-2").files).toEqual([]);
    expect(await store.plan("turn-2")).toEqual([]);
  });
});

describe("retention", () => {
  it("keeps the latest checkpoints and drops contents nothing uses", async () => {
    await writeFile(file("a.txt"), "v0\n");
    const store = await open(2);
    for (const [i, turn] of ["turn-2", "turn-5", "turn-8"].entries()) {
      await store.open(turn);
      await edit(store, turn, "a.txt", `v${i + 1}\n`);
    }
    await store.open("turn-11");
    await store.idle();
    expect(store.entries().map((e) => e.turnId)).toEqual(["turn-8", "turn-11"]);
    expect(store.filesOf("turn-2").tracked).toBe(false);
    // v0, v1 are no longer needed; v2 is turn-8's saved copy.
    const blobs = await readdir(path.join(history, "blobs"));
    expect(blobs).toHaveLength(1);
    await store.restore("turn-8", { overwrite: false });
    expect(await read("a.txt")).toBe("v2\n");
  });
});

describe("on disk", () => {
  it("survives reopening", async () => {
    await writeFile(file("a.txt"), "a0\n");
    const first = await open();
    await first.open("turn-2");
    await edit(first, "turn-2", "a.txt", "a1\n");
    await first.idle();

    const again = await open();
    expect(again.filesOf("turn-2").files).toEqual([
      { path: file("a.txt"), change: "modified", agents: [] },
    ]);
    await again.restore("turn-2", { overwrite: false });
    expect(await read("a.txt")).toBe("a0\n");
  });

  it("skips a torn last line", async () => {
    const store = await open();
    await store.open("turn-2");
    await edit(store, "turn-2", "a.txt", "x\n");
    await store.idle();
    await writeFile(path.join(history, "checkpoints.jsonl"), '{"type":"chec', { flag: "a" });
    const again = await open();
    expect(again.entries()).toHaveLength(1);
  });

  it("copies to a fork, the turns it did not copy hidden but still undone", async () => {
    await writeFile(file("a.txt"), "a0\n");
    const parent = await open();
    await parent.open("turn-2");
    await edit(parent, "turn-2", "a.txt", "a1\n");
    await parent.open("turn-5");
    await edit(parent, "turn-5", "b.txt", "b1\n");
    await parent.idle();

    const forkDir = path.join(root, "fork", "file-history");
    await CheckpointStore.copy(history, forkDir, (turnId) => turnId === "turn-2");
    const fork = await CheckpointStore.open({ dir: forkDir, sessionId: "s2" });
    expect(fork.entries().map((e) => [e.turnId, e.hidden])).toEqual([
      ["turn-2", false],
      ["turn-5", true],
    ]);
    expect(fork.filesOf("turn-5").tracked).toBe(false);
    // The fork's own turn with the same id as a hidden one is a different checkpoint.
    await fork.open("turn-5");
    expect(fork.filesOf("turn-5")).toEqual({ tracked: true, files: [] });
    // Restoring to turn-2 in the fork also removes b.txt, which the parent's hidden turn made.
    await fork.restore("turn-2", { overwrite: false });
    expect(await read("a.txt")).toBe("a0\n");
    await expect(stat(file("b.txt"))).rejects.toThrow();
  });
});

describe("subagents' changes", () => {
  const agent = {
    agentId: "agent-1",
    sessionId: "s1-agent-1",
    agentType: "general-purpose",
    description: "Tidy the notes",
  };

  it("count in the checkpoint of the turn that started the agent, marked with it", async () => {
    await writeFile(file("a.txt"), "a0\n");
    const store = await open();
    await store.open("turn-2");
    await store.beforeChange("turn-2", [file("a.txt")], agent);
    await writeFile(file("a.txt"), "by the agent\n");
    await store.afterChange([file("a.txt")]);
    expect(store.filesOf("turn-2").files).toEqual([
      { path: file("a.txt"), change: "modified", agents: [agent] },
    ]);
    // Its write is the engine's: no conflict.
    expect(await store.plan("turn-2")).toMatchObject([{ changedOutside: false }]);
    await store.idle();
    const again = await open();
    expect(again.filesOf("turn-2").files[0]?.agents).toEqual([agent]);
  });

  it("go by when they happened: a background agent of an earlier turn, after a later turn", async () => {
    await writeFile(file("a.txt"), "a0\n");
    const store = await open();
    await store.open("turn-2");
    // The conversation goes on; the next turn changes a.txt first.
    await store.open("turn-5");
    await edit(store, "turn-5", "a.txt", "a1\n");
    // Then turn-2's background agent changes it.
    await store.beforeChange("turn-2", [file("a.txt")], agent);
    await writeFile(file("a.txt"), "a2\n");
    await store.afterChange([file("a.txt")]);

    // Back to turn-2: as before anything changed it.
    expect(await store.plan("turn-2")).toMatchObject([
      { path: file("a.txt"), changedOutside: false },
    ]);
    await store.restore("turn-2", { overwrite: false });
    expect(await read("a.txt")).toBe("a0\n");
  });

  it("keep that order when the history is written afresh", async () => {
    await writeFile(file("a.txt"), "a0\n");
    const store = await open(3);
    await store.open("turn-1");
    await store.open("turn-2");
    await store.open("turn-5");
    await edit(store, "turn-5", "a.txt", "a1\n");
    await store.beforeChange("turn-2", [file("a.txt")], agent);
    await writeFile(file("a.txt"), "a2\n");
    await store.afterChange([file("a.txt")]);
    // A fourth checkpoint drops turn-1, which writes the history afresh.
    await store.open("turn-9");
    await store.idle();
    expect(store.entries().map((e) => e.turnId)).toEqual(["turn-2", "turn-5", "turn-9"]);
    const again = await open(3);
    expect(again.filesOf("turn-2").files[0]?.agents).toEqual([agent]);
    await again.restore("turn-2", { overwrite: false });
    expect(await read("a.txt")).toBe("a0\n");
  });

  it("go to the latest checkpoint for an agent started outside a turn", async () => {
    const store = await open();
    await store.open("turn-2");
    await store.beforeChange(null, [file("made.txt")], agent);
    await writeFile(file("made.txt"), "x\n");
    await store.afterChange([file("made.txt")]);
    expect(store.filesOf("turn-2").files.map((f) => f.change)).toEqual(["created"]);
  });
});

describe("restoring through symbolic links (round 8 review)", () => {
  it("refuses to write through a link that now leads out of the session's folders, and says why", async () => {
    const { symlink, rm: remove } = await import("node:fs/promises");
    const outside = path.join(root, "outside.txt");
    await writeFile(outside, "outside\n");
    await writeFile(file("config.txt"), "original\n");
    await writeFile(file("other.txt"), "other\n");
    const store = await open();
    store.setRoots(() => [project]);
    await store.open("turn-1");
    await edit(store, "turn-1", "config.txt", "edited\n");
    await edit(store, "turn-1", "other.txt", "edited too\n");
    // Since then: one path became a link out of the project, the other a link inside it.
    await remove(file("config.txt"));
    await symlink(outside, file("config.txt"));
    await writeFile(file("target.txt"), "target\n");
    await remove(file("other.txt"));
    await symlink(file("target.txt"), file("other.txt"));
    const done = await store.restore("turn-1", { overwrite: true });
    expect(done.skipped).toEqual([
      { path: file("config.txt"), reason: expect.stringContaining("symbolic link") },
    ]);
    expect(done.restored).toEqual([file("other.txt")]);
    expect(await readFile(outside, "utf8")).toBe("outside\n");
    expect(await read("target.txt")).toBe("other\n");
  });

  it("refuses a folder link out of them too, and restores a plain file outside them as before", async () => {
    const { symlink } = await import("node:fs/promises");
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    const away = path.join(root, "away.txt");
    await writeFile(away, "away\n");
    await mkdir(file("sub"));
    await writeFile(file("sub/a.txt"), "a\n");
    const store = await open();
    store.setRoots(() => [project]);
    await store.open("turn-1");
    await edit(store, "turn-1", "sub/a.txt", "changed\n");
    await store.beforeChange("turn-1", [away]);
    await writeFile(away, "changed away\n");
    await store.afterChange([away]);
    await rm(file("sub"), { recursive: true });
    await symlink(elsewhere, file("sub"));
    const done = await store.restore("turn-1", { overwrite: true });
    expect(done.skipped.map((s) => s.path)).toEqual([file("sub/a.txt")]);
    expect(await readdir(elsewhere)).toEqual([]);
    expect(done.restored).toEqual([away]);
    expect(await readFile(away, "utf8")).toBe("away\n");
  });
});

describe("restoring through symbolic links (round 8 re-check)", () => {
  it("checks where it writes after waiting on the editor, so a link put in meanwhile is refused", async () => {
    const { symlink } = await import("node:fs/promises");
    const outside = path.join(root, "outside.txt");
    await writeFile(outside, "outside\n");
    await writeFile(file("config.txt"), "before\n");
    let swapOn = 0;
    const store = await open();
    store.setRoots(() => [project]);
    store.setFileAccess({
      readText: async (f) => {
        const text = await readFile(f, "utf8");
        // The read a restore makes just before writing: another program swaps in a link.
        if (swapOn > 0 && --swapOn === 0) {
          await rm(f);
          await symlink(outside, f);
        }
        return text;
      },
      writeText: async () => false,
    });
    await store.open("turn-1");
    await edit(store, "turn-1", "config.txt", "after\n");
    swapOn = 2; // the plan's read, then the restore's own
    const done = await store.restore("turn-1", { overwrite: true });
    expect(done.restored).toEqual([]);
    expect(done.skipped).toEqual([
      { path: file("config.txt"), reason: expect.stringContaining("symbolic link") },
    ]);
    expect(await readFile(outside, "utf8")).toBe("outside\n");
  });

  it("restores into a deleted folder of a project reached through a link", async () => {
    const { symlink } = await import("node:fs/promises");
    const via = path.join(root, "via");
    await symlink(project, via);
    const inside = path.join(via, "sub", "a.txt");
    await mkdir(path.dirname(inside));
    await writeFile(inside, "before\n");
    const store = await open();
    store.setRoots(() => [via]);
    await store.open("turn-1");
    await store.beforeChange("turn-1", [inside]);
    await writeFile(inside, "after\n");
    await store.afterChange([inside]);
    await rm(path.join(via, "sub"), { recursive: true });
    const done = await store.restore("turn-1", { overwrite: true });
    expect(done).toMatchObject({ restored: [inside], skipped: [] });
    expect(await read("sub/a.txt")).toBe("before\n");
  });

  it("does not delete through a folder link out of the session's folders either", async () => {
    const { symlink } = await import("node:fs/promises");
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, "made.txt"), "someone else's\n");
    await mkdir(file("sub"));
    const store = await open();
    store.setRoots(() => [project]);
    await store.open("turn-1");
    await edit(store, "turn-1", "sub/made.txt", "made by the model\n");
    await rm(file("sub"), { recursive: true });
    await symlink(elsewhere, file("sub"));
    const done = await store.restore("turn-1", { overwrite: true });
    expect(done.deleted).toEqual([]);
    expect(done.skipped.map((s) => s.path)).toEqual([file("sub/made.txt")]);
    expect(await readFile(path.join(elsewhere, "made.txt"), "utf8")).toBe("someone else's\n");
  });
});
