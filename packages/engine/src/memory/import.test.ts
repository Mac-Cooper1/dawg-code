/**
 * Importing Claude Code's auto memory for a project (round 4, import.ts): finding its folder from
 * the project's main working tree, the preview, the copy, keeping both when dawg has a different
 * file of a name, the index merge, never writing under `.claude`, and what the compatibility
 * report, `/memory` and the protocol's methods say. Everything in a temporary HOME and data root.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Setup, setup } from "../host/__fixtures__/setup.ts";
import { claudeMemoryOffer, claudeProjectKeys, importMemory, planMemoryImport } from "./import.ts";
import { memoryDirectory } from "./memory.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const NOW = () => new Date(2026, 11, 4, 10, 30);

async function temp(): Promise<{ home: string; storeRoot: string; project: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "dawg-memory-import-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const storeRoot = path.join(root, "data");
  const project = path.join(root, "my_proj.v2");
  await mkdir(path.join(project, ".git"), { recursive: true });
  await mkdir(home, { recursive: true });
  return { home, storeRoot, project };
}

/** Claude Code's memory folder for `project`, under the key `which` names. */
async function claudeMemory(
  home: string,
  project: string,
  files: Record<string, string>,
  which: 0 | 1 = 0,
): Promise<string> {
  const key = claudeProjectKeys(project)[which] as string;
  const folder = path.join(home, ".claude", "projects", key, "memory");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await writeFile(path.join(folder, name), content);
  }
  return folder;
}

/** Every file under a folder with its contents, to see that nothing changed there. */
async function snapshot(folder: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(folder, full)] = await readFile(full, "utf8");
  }
  return out;
}

const CLAUDE_INDEX = [
  "# Memory",
  "",
  "- [Feedback](feedback.md) — run the tests before saying done",
  "- [User](user.md) — a backend engineer",
  "- [Same](same.md) — the same everywhere",
  "",
].join("\n");

describe("importing Claude Code's memory", () => {
  it("offers nothing when Claude Code has no memory for the project", async () => {
    const t = await temp();
    const plan = await planMemoryImport({
      homeDir: t.home,
      storeRoot: t.storeRoot,
      projectDir: t.project,
    });
    expect(plan).toMatchObject({ from: null, hash: null, files: [], indexLines: [] });
    expect(
      await claudeMemoryOffer({ homeDir: t.home, storeRoot: t.storeRoot, projectDir: t.project }),
    ).toBeNull();
  });

  it("shows what it would copy, copies exactly that, keeps both on a conflict and merges the index", async () => {
    const t = await temp();
    const from = await claudeMemory(t.home, t.project, {
      "MEMORY.md": CLAUDE_INDEX,
      "feedback.md": "Run the tests.\n",
      "user.md": "Claude Code's note on the user.\n",
      "same.md": "Same.\n",
      "topics/deep.md": "Deep.\n",
    });
    const before = await snapshot(path.join(t.home, ".claude"));
    const to = await memoryDirectory(t.storeRoot, t.project);
    await mkdir(to, { recursive: true });
    await writeFile(path.join(to, "user.md"), "dawg's own note on the user.\n");
    await writeFile(path.join(to, "same.md"), "Same.\n");
    await writeFile(
      path.join(to, "MEMORY.md"),
      "- [Same](same.md) — the same everywhere\n- [Mine](mine.md)\n",
    );
    const where = { homeDir: t.home, storeRoot: t.storeRoot, projectDir: t.project, now: NOW };

    const plan = await planMemoryImport(where);
    expect(plan.from).toBe(from);
    expect(plan.to).toBe(to);
    expect(plan.heading).toBe("## Imported from Claude Code's memory (2026-12-04)");
    expect(plan.importedAt).toBeNull();
    expect(plan.files).toEqual([
      {
        name: "MEMORY.md",
        bytes: Buffer.byteLength(CLAUDE_INDEX),
        action: "merge",
        target: "MEMORY.md",
        reason: null,
      },
      { name: "feedback.md", bytes: 15, action: "copy", target: "feedback.md", reason: null },
      {
        name: "same.md",
        bytes: 6,
        action: "skip",
        target: null,
        reason: "dawg's memory has the same file already.",
      },
      { name: "topics/deep.md", bytes: 6, action: "copy", target: "topics/deep.md", reason: null },
      {
        name: "user.md",
        bytes: 32,
        action: "keep-both",
        target: "user.claude-code.md",
        reason:
          "dawg's memory has a different user.md, which stays as it is; the copy is named user.claude-code.md.",
      },
    ]);
    // The title and the line dawg has are left out; the renamed file's link points to the copy.
    expect(plan.indexLines).toEqual([
      "- [Feedback](feedback.md) — run the tests before saying done",
      "- [User](user.claude-code.md) — a backend engineer",
    ]);
    expect(plan.hash).toMatch(/^[0-9a-f]{16}$/);

    await expect(importMemory({ ...where, hash: "0000000000000000" })).rejects.toMatchObject({
      code: "InvalidState",
    });
    const result = await importMemory({ ...where, hash: plan.hash as string });
    expect(result).toEqual({ copied: 3, renamed: 1, indexLines: 2, path: to });
    expect(await readFile(path.join(to, "user.md"), "utf8")).toBe("dawg's own note on the user.\n");
    expect(await readFile(path.join(to, "user.claude-code.md"), "utf8")).toBe(
      "Claude Code's note on the user.\n",
    );
    expect(await readFile(path.join(to, "feedback.md"), "utf8")).toBe("Run the tests.\n");
    expect(await readFile(path.join(to, "topics", "deep.md"), "utf8")).toBe("Deep.\n");
    expect(await readFile(path.join(to, "MEMORY.md"), "utf8")).toBe(
      [
        "- [Same](same.md) — the same everywhere",
        "- [Mine](mine.md)",
        "",
        "## Imported from Claude Code's memory (2026-12-04)",
        "",
        "- [Feedback](feedback.md) — run the tests before saying done",
        "- [User](user.claude-code.md) — a backend engineer",
        "",
      ].join("\n"),
    );
    // Claude Code's folder was only read.
    expect(await snapshot(path.join(t.home, ".claude"))).toEqual(before);

    // Imported once, not offered again.
    const again = await planMemoryImport(where);
    expect(again.hash).toBeNull();
    expect(again.importedAt).not.toBeNull();
    expect(again.indexLines).toEqual([]);
    expect(again.files.map((f) => [f.name, f.action, f.reason])).toEqual([
      ["MEMORY.md", "skip", "dawg's index has its lines already."],
      ["feedback.md", "skip", "It was imported before."],
      ["same.md", "skip", "dawg's memory has the same file already."],
      ["topics/deep.md", "skip", "It was imported before."],
      ["user.md", "skip", "It was imported before."],
    ]);
    expect(await claudeMemoryOffer(where)).toMatchObject({ from, pending: 0 });

    // What Claude Code adds later is offered, and only that.
    await writeFile(path.join(from, "new.md"), "New.\n");
    await writeFile(path.join(from, "MEMORY.md"), `${CLAUDE_INDEX}- [New](new.md) — later\n`);
    const later = await planMemoryImport(where);
    expect(later.files.filter((f) => f.action !== "skip").map((f) => f.name)).toEqual([
      "MEMORY.md",
      "new.md",
    ]);
    expect(later.indexLines).toEqual(["- [New](new.md) — later"]);
    expect(await claudeMemoryOffer(where)).toMatchObject({ pending: 2 });
    // A change after the preview: the import refuses, and copies nothing.
    await writeFile(path.join(from, "new.md"), "Newer.\n");
    await expect(importMemory({ ...where, hash: later.hash as string })).rejects.toMatchObject({
      code: "InvalidState",
    });
    await expect(stat(path.join(to, "new.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("finds the folder from the main working tree, under either key", async () => {
    const t = await temp();
    // The key with only "/" turned into "-" (the project's name has "_" and "."), from a subfolder.
    const from = await claudeMemory(
      t.home,
      t.project,
      { "MEMORY.md": "- [A](a.md)\n", "a.md": "A\n" },
      1,
    );
    expect(claudeProjectKeys(t.project)[1]).toContain("my_proj.v2");
    const sub = path.join(t.project, "packages", "app");
    await mkdir(sub, { recursive: true });
    const plan = await planMemoryImport({
      homeDir: t.home,
      storeRoot: t.storeRoot,
      projectDir: sub,
    });
    expect(plan.from).toBe(from);
    expect(plan.to).toBe(await memoryDirectory(t.storeRoot, t.project));
    expect(plan.files.map((f) => [f.name, f.action])).toEqual([
      ["MEMORY.md", "merge"],
      ["a.md", "copy"],
    ]);
  });
});

describe("over the protocol, in /memory and the report", () => {
  async function started(): Promise<Setup> {
    const st = await setup();
    cleanups.push(() => st.close());
    await mkdir(path.join(st.project, ".git"), { recursive: true });
    return st;
  }

  it("previews and imports from Settings → Project setup, and the report follows it", async () => {
    const st = await started();
    const c = await st.connect();
    const inspect = async () =>
      (await c.client.request("project.inspect", { projectDir: st.project })).items.filter(
        (i) => i.name === "Claude Code's auto memory for this project",
      );
    expect(await inspect()).toEqual([]);
    const none = await c.client.request("memory.importPreview", { projectDir: st.project });
    expect(none).toMatchObject({ from: null, hash: null });

    const from = await claudeMemory(st.home, st.project, {
      "MEMORY.md": "- [Tests](tests.md) — run them\n",
      "tests.md": "Run them.\n",
    });
    expect(await inspect()).toEqual([
      expect.objectContaining({
        kind: "other",
        status: "not-supported",
        source: { path: from, origin: "claude", scope: "user" },
        notes: [expect.stringMatching(/^Available to import into dawg's memory/)],
      }),
    ]);
    const plan = await c.client.request("memory.importPreview", { projectDir: st.project });
    expect(plan.files.map((f) => [f.name, f.action])).toEqual([
      ["MEMORY.md", "merge"],
      ["tests.md", "copy"],
    ]);
    await expect(
      c.client.request("memory.import", { projectDir: st.project, hash: "nope" }),
    ).rejects.toMatchObject({ message: expect.stringContaining("changed since it was shown") });
    const done = await c.client.request("memory.import", {
      projectDir: st.project,
      hash: plan.hash as string,
    });
    expect(done).toMatchObject({ copied: 1, renamed: 0, indexLines: 1 });
    expect(await inspect()).toEqual([
      expect.objectContaining({
        status: "loaded",
        notes: [expect.stringMatching(/^Imported into dawg's memory for this project on /)],
      }),
    ]);
    // The data root got the copies; HOME's .claude got nothing new.
    expect(done.path.startsWith(st.storeRoot)).toBe(true);
    expect(await snapshot(path.join(st.home, ".claude"))).toEqual({
      [path.join("projects", claudeProjectKeys(st.project)[0] as string, "memory", "MEMORY.md")]:
        "- [Tests](tests.md) — run them\n",
      [path.join("projects", claudeProjectKeys(st.project)[0] as string, "memory", "tests.md")]:
        "Run them.\n",
    });
  });

  it("is offered in /memory, previewed with /memory import, and done with its code", async () => {
    const st = await started();
    await claudeMemory(st.home, st.project, {
      "MEMORY.md": "- [Tests](tests.md) — run them\n",
      "tests.md": "Run them.\n",
    });
    const c = await st.connect();
    const snap = await c.client.request("session.create", { cwd: st.project });
    const sessionId = snap.session.id;
    const run = async (args: string) =>
      (await c.client.request("session.command", { sessionId, name: "memory", args })).output ?? "";
    expect(await run("")).toContain(
      "Claude Code keeps memory for this project too (~/.claude/projects/",
    );
    const preview = await run("import");
    expect(preview).toContain("- MEMORY.md (33 bytes): 1 line added to dawg's MEMORY.md");
    expect(preview).toContain("- tests.md (10 bytes): copied");
    expect(preview).toContain("```\n- [Tests](tests.md) — run them\n```");
    const code = /`\/memory import ([0-9a-f]{16})`/.exec(preview)?.[1];
    expect(code).toBeDefined();
    expect(await run(`import ${code}`)).toBe(
      "Copied 1 file into dawg's memory and added 1 line to its MEMORY.md. Sessions see them from their next start.",
    );
    expect(await run("")).not.toContain("Claude Code keeps memory");
    expect(await run("import")).toContain("nothing to import");
    await expect(run("nonsense")).rejects.toMatchObject({
      message: expect.stringContaining("/memory takes no arguments, or import."),
    });
  });
});
